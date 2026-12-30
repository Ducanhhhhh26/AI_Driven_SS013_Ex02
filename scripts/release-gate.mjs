import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const realDbPath = join(projectRoot, 'server', 'data.db');

function snapshotFile(filePath) {
  if (!existsSync(filePath)) return {exists: false, size: 0, mtimeMs: 0};
  const st = statSync(filePath);
  return {exists: true, size: st.size, mtimeMs: st.mtimeMs};
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startTempServer({dbPath, extraEnv = {}} = {}) {
  const ownTempDir = dbPath ? null : mkdtempSync(join(tmpdir(), 'release-gate-'));
  const resolvedDbPath = dbPath || join(ownTempDir, 'gate.db');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: projectRoot,
    env: {...process.env, PORT: String(port), DB_PATH: resolvedDbPath, ...extraEnv},
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const api = async (path, options = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: {'content-type': 'application/json', ...options.headers},
      ...options,
    });
    const text = await response.text();
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Keep raw text when response is plain text
    }
    return {status: response.status, body};
  };

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}): ${stderr}`);
    }
    try {
      const health = await api('/api/health');
      if (health.status === 200) break;
    } catch {
      // Still starting
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill();
      });
    }
    if (ownTempDir) {
      rmSync(ownTempDir, {recursive: true, force: true});
    }
  };

  return {api, stop, child, dbPath: resolvedDbPath, baseUrl};
}

async function gate1MalformedData() {
  const srv = await startTempServer();
  try {
    const badPosts = ['{broken', 'null', '[]', '123', '"hello"', '{"roomId":{},"owner":123,"title":null}'];
    for (const payload of badPosts) {
      const res = await srv.api('/api/bookings', {method: 'POST', body: payload});
      assert.equal(res.status, 400, `POST /api/bookings with ${payload} should return 400, got ${res.status}`);
    }

    const badCancel = await srv.api('/api/bookings/1/cancel', {method: 'PATCH', body: '{bad'});
    assert.equal(badCancel.status, 400, `PATCH cancel broken JSON should return 400, got ${badCancel.status}`);

    const badReschedule = await srv.api('/api/bookings/1/reschedule', {method: 'PATCH', body: '{bad'});
    assert.equal(
      badReschedule.status,
      400,
      `PATCH reschedule broken JSON should return 400, got ${badReschedule.status}`,
    );

    const badUrl = await srv.api('/%E0%A4%A', {method: 'GET'});
    assert.equal(badUrl.status, 400, `Malformed URL encoding should return 400, got ${badUrl.status}`);

    const health = await srv.api('/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, {ok: true});
    assert.equal(srv.child.exitCode, null, 'Server process must remain alive');
  } finally {
    await srv.stop();
  }
}

async function gate2OversizedPayload() {
  const srv = await startTempServer();
  try {
    const hugePadding = 'A'.repeat(128 * 1024);
    const oversizedBooking = JSON.stringify({
      roomId: 1,
      owner: 'Nam',
      title: 'Hop lon',
      date: '2030-07-10',
      startTime: '09:00',
      endTime: '10:00',
      extra: hugePadding,
    });

    const postRes = await srv.api('/api/bookings', {method: 'POST', body: oversizedBooking});
    assert.equal(
      postRes.status,
      413,
      `POST /api/bookings with 128KB body must return 413 Payload Too Large, got ${postRes.status}`,
    );

    const cancelRes = await srv.api('/api/bookings/1/cancel', {
      method: 'PATCH',
      body: JSON.stringify({scope: 'single', extra: hugePadding}),
    });
    assert.equal(
      cancelRes.status,
      413,
      `PATCH /api/bookings/1/cancel with 128KB body must return 413, got ${cancelRes.status}`,
    );

    const rescheduleRes = await srv.api('/api/bookings/1/reschedule', {
      method: 'PATCH',
      body: JSON.stringify({startTime: '09:30', endTime: '10:30', extra: hugePadding}),
    });
    assert.equal(
      rescheduleRes.status,
      413,
      `PATCH /api/bookings/1/reschedule with 128KB body must return 413, got ${rescheduleRes.status}`,
    );

    const health = await srv.api('/api/health');
    assert.equal(health.status, 200);
    assert.equal(srv.child.exitCode, null);
  } finally {
    await srv.stop();
  }
}

async function gate3FieldLengthLimits() {
  const srv = await startTempServer();
  try {
    const longTitleRes = await srv.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'T'.repeat(201),
        date: '2030-07-11',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(
      longTitleRes.status,
      400,
      `POST /api/bookings with 201-char title must return 400, got ${longTitleRes.status}`,
    );

    const hugeTitleRes = await srv.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'T'.repeat(5000),
        date: '2030-07-11',
        startTime: '10:00',
        endTime: '11:00',
      }),
    });
    assert.equal(
      hugeTitleRes.status,
      400,
      `POST /api/bookings with 5000-char title must return 400, got ${hugeTitleRes.status}`,
    );

    const longOwnerRes = await srv.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'N'.repeat(101),
        title: 'Họp bình thường',
        date: '2030-07-11',
        startTime: '11:00',
        endTime: '12:00',
      }),
    });
    assert.equal(
      longOwnerRes.status,
      400,
      `POST /api/bookings with 101-char owner must return 400, got ${longOwnerRes.status}`,
    );
  } finally {
    await srv.stop();
  }
}

async function gate4TimezoneIndependence() {
  const zones = ['UTC', 'America/New_York', 'Asia/Ho_Chi_Minh'];
  const helperOutputs = [];
  const apiSnapshots = [];

  for (const tz of zones) {
    const helperRun = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {getCurrentLocalDateTime, addDaysISO, generateWeeklyDates} from './src/date.js';
         const out = {
           vnNow: getCurrentLocalDateTime(new Date('2030-12-11T18:30:00Z')),
           nextDay: addDaysISO('2030-12-31', 1),
           weekly: generateWeeklyDates('2030-12-20', 3),
         };
         console.log(JSON.stringify(out));`,
      ],
      {cwd: projectRoot, env: {...process.env, TZ: tz}, encoding: 'utf8'},
    );
    assert.equal(helperRun.status, 0, `Date helper check failed under TZ=${tz}: ${helperRun.stderr}`);
    const parsed = JSON.parse(helperRun.stdout.trim());
    assert.deepEqual(
      parsed.vnNow,
      {date: '2030-12-12', time: '01:30'},
      `Expected Vietnam time 2030-12-12 01:30 under TZ=${tz}, got ${JSON.stringify(parsed.vnNow)}`,
    );
    helperOutputs.push(parsed);

    const srv = await startTempServer({extraEnv: {TZ: tz}});
    try {
      const rooms = await srv.api('/api/rooms?date=2027-03-15');
      assert.equal(rooms.status, 200);

      // Past booking must be rejected with 409 under every TZ
      await srv.api('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          roomId: 1,
          owner: 'Nam',
          title: 'Lịch quá khứ TZ',
          date: '2020-01-01',
          startTime: '09:00',
          endTime: '10:00',
        }),
      });
      const list = (await srv.api('/api/bookings?owner=Nam')).body;
      const past = list.find((b) => b.title === 'Lịch quá khứ TZ');
      const cancelPast = await srv.api(`/api/bookings/${past.id}/cancel`, {
        method: 'PATCH',
        body: JSON.stringify({scope: 'single'}),
      });
      assert.equal(cancelPast.status, 409, `Past cancel must return 409 under TZ=${tz}`);
      apiSnapshots.push({rooms: rooms.body, pastCancelStatus: cancelPast.status});
    } finally {
      await srv.stop();
    }
  }

  for (let i = 1; i < zones.length; i += 1) {
    assert.deepEqual(
      helperOutputs[i],
      helperOutputs[0],
      `Date helper output differed between ${zones[0]} and ${zones[i]}`,
    );
    assert.deepEqual(
      apiSnapshots[i],
      apiSnapshots[0],
      `API snapshot differed between ${zones[0]} and ${zones[i]}`,
    );
  }
}

async function gate5DataPreservation() {
  const tempDir = mkdtempSync(join(tmpdir(), 'release-gate-persist-'));
  const dbPath = join(tempDir, 'persist.db');
  let srv = await startTempServer({dbPath});
  try {
    // 1. Create booking A and booking B
    const createA = await srv.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Linh',
        title: 'Họp duyệt kế hoạch',
        date: '2030-08-15',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(createA.status, 201);

    const createB = await srv.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'Họp chặn khung 11h',
        date: '2030-08-15',
        startTime: '11:00',
        endTime: '12:00',
      }),
    });
    assert.equal(createB.status, 201);

    const beforeList = (await srv.api('/api/bookings')).body;
    const bookingA = beforeList.find((b) => b.title === 'Họp duyệt kế hoạch');
    assert.ok(bookingA);

    // 2. Failed reschedule (invalid time + conflict) must preserve original record
    const invalidMove = await srv.api(`/api/bookings/${bookingA.id}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify({startTime: '10:00', endTime: '09:00'}),
    });
    assert.equal(invalidMove.status, 400);

    const conflictMove = await srv.api(`/api/bookings/${bookingA.id}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify({startTime: '11:30', endTime: '12:30'}),
    });
    assert.equal(conflictMove.status, 409);

    const afterFailedMoves = (await srv.api('/api/bookings')).body.find((b) => b.id === bookingA.id);
    assert.deepEqual(afterFailedMoves, bookingA, 'Failed reschedules must not modify booking data');

    // 3. Valid reschedule preserves title, owner, roomId, date, status
    const validMove = await srv.api(`/api/bookings/${bookingA.id}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify({startTime: '13:00', endTime: '14:00'}),
    });
    assert.equal(validMove.status, 200);

    const afterValidMove = (await srv.api('/api/bookings')).body.find((b) => b.id === bookingA.id);
    assert.equal(afterValidMove.title, 'Họp duyệt kế hoạch');
    assert.equal(afterValidMove.owner, 'Linh');
    assert.equal(afterValidMove.roomId, 1);
    assert.equal(afterValidMove.date, '2030-08-15');
    assert.equal(afterValidMove.startTime, '13:00');
    assert.equal(afterValidMove.endTime, '14:00');
    assert.equal(afterValidMove.status, 'booked');

    // 4. Cancel changes status only (soft-delete), does not lose row or fields
    const cancelRes = await srv.api(`/api/bookings/${bookingA.id}/cancel`, {
      method: 'PATCH',
      body: JSON.stringify({scope: 'single'}),
    });
    assert.equal(cancelRes.status, 200);

    const afterCancel = (await srv.api('/api/bookings')).body.find((b) => b.id === bookingA.id);
    assert.ok(afterCancel, 'Cancelled booking must remain in database');
    assert.equal(afterCancel.status, 'cancelled');
    assert.equal(afterCancel.title, 'Họp duyệt kế hoạch');
    assert.equal(afterCancel.owner, 'Linh');
    assert.equal(afterCancel.startTime, '13:00');
    assert.equal(afterCancel.endTime, '14:00');

    // 5. Restart server on the same temp DB and verify persistence
    await srv.stop();
    srv = await startTempServer({dbPath});

    const afterRestart = (await srv.api('/api/bookings')).body;
    const persistedA = afterRestart.find((b) => b.id === bookingA.id);
    const persistedB = afterRestart.find((b) => b.title === 'Họp chặn khung 11h');
    assert.ok(persistedA && persistedA.status === 'cancelled', 'Cancelled booking must survive restart');
    assert.ok(persistedB && persistedB.status === 'booked', 'Booked booking must survive restart');
  } finally {
    await srv.stop();
    rmSync(tempDir, {recursive: true, force: true});
  }
}

async function gate6RegressionBuildAndZeroTouch(beforeRealDb) {
  const testRun = spawnSync(process.execPath, ['--test'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(testRun.status, 0, `node --test failed:\n${testRun.stdout}\n${testRun.stderr}`);

  const viteBin = join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const buildRun = spawnSync(process.execPath, [viteBin, 'build'], {
    cwd: projectRoot,
    encoding: 'utf8',
  });
  assert.equal(buildRun.status, 0, `vite build failed:\n${buildRun.stdout}\n${buildRun.stderr}`);

  const afterRealDb = snapshotFile(realDbPath);
  assert.deepEqual(
    afterRealDb,
    beforeRealDb,
    `Real database server/data.db was modified during release gate! Before=${JSON.stringify(beforeRealDb)}, After=${JSON.stringify(afterRealDb)}`,
  );
}

const beforeRealDb = snapshotFile(realDbPath);

const gates = [
  {id: 'G1', name: 'Máy chủ không tắt vì dữ liệu hỏng', fn: gate1MalformedData},
  {id: 'G2', name: 'Dữ liệu quá lớn bị từ chối (HTTP body <= 64KB -> 413)', fn: gate2OversizedPayload},
  {id: 'G3', name: 'Giới hạn độ dài trường (title <= 200, owner <= 100 -> 400)', fn: gate3FieldLengthLimits},
  {id: 'G4', name: 'Kết quả không phụ thuộc múi giờ máy chủ', fn: gate4TimezoneIndependence},
  {id: 'G5', name: 'Dữ liệu người dùng không bị mất khi hủy/sửa/restart', fn: gate5DataPreservation},
  {
    id: 'G6',
    name: 'Test nền tảng + Vite build + không đụng server/data.db',
    fn: () => gate6RegressionBuildAndZeroTouch(beforeRealDb),
  },
];

console.log('=== RELEASE GATE CHECK ===');
let passed = 0;
let failed = 0;

for (const gate of gates) {
  const t0 = Date.now();
  try {
    await gate.fn();
    const ms = Date.now() - t0;
    console.log(`[PASS] ${gate.id} - ${gate.name} (${ms}ms)`);
    passed += 1;
  } catch (err) {
    const ms = Date.now() - t0;
    console.log(`[FAIL] ${gate.id} - ${gate.name} (${ms}ms)`);
    console.log(`       Lý do: ${err.message}`);
    failed += 1;
  }
}

console.log('--------------------------');
console.log(`Tổng kết: ${passed}/${gates.length} đạt, ${failed} trượt.`);
console.log(`Quyết định cổng: ${failed === 0 ? 'GO (ĐẠT CỔNG)' : 'NO-GO (CHƯA CHO LÊN)'}`);
process.exit(failed === 0 ? 0 : 1);
