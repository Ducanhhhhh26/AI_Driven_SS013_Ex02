# Bài 15: Cổng kiểm trước khi đưa web lên mạng (Release Gate)

## 1. Trả lời chị Linh: "Dựa vào đâu mà bảo là ổn?"

Để không trả lời cảm tính, dự án thiết lập **cổng kiểm tự động một lệnh** (`npm run release-gate`, chạy `scripts/release-gate.mjs`) đối chiếu với tài liệu tiêu chuẩn [docs/release-gate.md](docs/release-gate.md).

- Toàn bộ 6 phép kiểm (`G1`–`G6`) đều chạy trên CSDL SQLite tạm trong `os.tmpdir()` (qua `DB_PATH`) và tự kiểm tra snapshot tệp `server/data.db` trước/sau khi chạy để đảm bảo **tuyệt đối không đụng dữ liệu thật**.
- Chỉ khi **6/6 phép kiểm đều đạt** (exit code `0`) thì cổng mới kết luận **`GO (ĐẠT CỔNG)`**. Chỉ cần 1 phép kiểm trượt, cổng trả về **`NO-GO (CHƯA CHO LÊN)`** (exit code `1`).

---

## 2. Kết quả chạy cổng kiểm qua từng vòng & sửa từng lỗi (mỗi lỗi một commit)

| Lần chạy | Commit / Nhánh | G1 (Dữ liệu hỏng) | G2 (Body ≤ 64KB) | G3 (Độ dài trường) | G4 (Múi giờ) | G5 (Không mất dữ liệu) | G6 (Test + Build + DB thật) | Kết quả cổng | Bằng chứng |
|---|---|---|---|---|---|---|---|---|---|
| 1 (Ban đầu trên `starter-booking-app`) | `11b33f4` (`master`) | PASS | **FAIL** (trả `201` thay vì `413`) | **FAIL** (trả `201` thay vì `400`) | PASS | PASS | PASS | **NO-GO (4/6)** | `evidence/02-initial-release-gate-run.txt` |
| 2 (Sau commit sửa G2) | `394b208` (`master`) | PASS | **PASS** | **FAIL** (trả `201` thay vì `400`) | PASS | PASS | PASS | **NO-GO (5/6)** | `evidence/03-after-g2-fix-gate-run.txt` |
| 3 (Sau commit sửa G3) | `8753704` (`master`) | PASS | **PASS** | **PASS** | PASS | PASS | PASS | **GO (6/6)** | `evidence/04-all-gates-pass.txt` |
| 4 (Nhánh nháp cố tình làm hỏng) | `6378479` (`draft/sabotage-cancel-deletes-row`) | PASS | PASS | PASS | PASS | **FAIL** (mất dòng khi hủy) | **FAIL** (3 test hồi quy trượt) | **NO-GO (4/6)** | `evidence/05-sabotage-draft-branch-proof.txt` |

### Chi tiết các commit sửa lỗi (mỗi lỗi trượt một commit riêng)

1. **Commit `394b208`** — `fix(gate-g2): reject oversized HTTP request bodies over 64KB with 413`
   - Bổ sung hàm `readRequestBody(request, 64 * 1024)` và `PayloadTooLargeError` trong `server/index.js` cho cả 3 endpoint nhận body (`POST /api/bookings`, `PATCH /api/bookings/:id/cancel`, `PATCH /api/bookings/:id/reschedule`), trả về `413 Payload Too Large` kèm thông báo tiếng Việt khi vượt 64 KB.
   - Bổ sung test tự động trong `tests/safety.api.test.js`.
2. **Commit `8753704`** — `fix(gate-g3): reject overly long title and owner fields with 400`
   - Bổ sung kiểm tra `MAX_TITLE_LENGTH = 200` và `MAX_OWNER_LENGTH = 100` trong `server/index.js`, trả về `400 Bad Request` kèm thông báo tiếng Việt khi vượt ngưỡng.
   - Bổ sung test tự động trong `tests/safety.api.test.js`.

---

## 3. Chứng minh cổng kiểm bắt được lỗi (trên nhánh nháp)

- **Nhánh nháp**: `draft/sabotage-cancel-deletes-row` (commit `6378479`: `chore(draft): intentionally break soft-cancel to prove release gate`).
- **Hành động phá thử**: Sửa 1 dòng trong `server/index.js` ở endpoint hủy lịch đơn từ `UPDATE bookings SET status = 'cancelled' WHERE id = ?` thành `DELETE FROM bookings WHERE id = ?` (gây mất dữ liệu lịch sử khi người dùng hủy lịch).
- **Kết quả chạy `npm run release-gate`** (`evidence/05-sabotage-draft-branch-proof.txt`):
  - **G5 trượt ngay lập tức**: `Cancelled booking must remain in database`.
  - **G6 trượt**: 3 test hồi quy liên quan đến hủy lịch trong `tests/booking.api.test.js` đều thất bại.
  - Cổng trả về **`NO-GO (CHƯA CHO LÊN)`** với `EXIT_CODE=1`, chứng minh cổng phát hiện và chặn được lỗi làm mất dữ liệu trước khi đưa lên mạng.
- Sau khi lưu bằng chứng, đã chuyển về nhánh `master` sạch (giữ nhánh nháp để đối chiếu).

---

## 4. Các rủi ro còn lại (cổng kiểm chưa hoặc chưa thể giải quyết ở phạm vi hiện tại)

| # | Rủi ro còn lại | Mức độ | Tác động thực tế nếu đưa cho cả công ty dùng | Hướng giảm thiểu cần làm tiếp |
|---|---|---|---|---|
| 1 | **Không có đăng nhập & phân quyền (Authentication / Authorization)** | **Cao** | Bất kỳ ai truy cập được web đều có thể giả danh `owner` khác để đặt, đổi giờ hoặc hủy lịch họp của đồng nghiệp (`AGENTS.md` quy tắc 6 hiện không có màn đăng nhập). | Trước mắt chỉ triển khai trong mạng nội bộ tin cậy (LAN/VPN công ty); giai đoạn tiếp theo tích hợp SSO công ty (Google Workspace / Microsoft Entra ID) và kiểm tra quyền sở hữu trước khi sửa/hủy. |
| 2 | **Chưa có giới hạn tần suất request (Rate Limiting)** | **Trung bình** | Dù mỗi request bị chặn ở 64 KB, một script lỗi hoặc người dùng spam hàng nghìn request hợp lệ/phút vẫn có thể gây chậm server hoặc làm đầy lịch phòng. | Đặt reverse proxy (Nginx / Caddy / Cloudflare Tunnel) phía trước để giới hạn số request/phút theo IP. |
| 3 | **Chưa có HTTPS tích hợp sẵn** | **Trung bình** | Server Node hiện chạy HTTP thuần trên cổng `5191`; nếu chạy qua Wi-Fi không mã hóa có nguy cơ nghe lén dữ liệu nội bộ. | Bắt buộc chạy sau reverse proxy có TLS/HTTPS trước khi gửi link cho nhân viên. |
| 4 | **CSDL SQLite một tệp (`server/data.db`) chưa có sao lưu tự động** | **Trung bình** | Nếu ổ đĩa máy chủ gặp sự cố hoặc ai đó xóa nhầm tệp `server/data.db`, toàn bộ lịch họp sẽ mất. | Thiết lập cron sao lưu định kỳ `server/data.db` (ví dụ mỗi ngày sang ổ đĩa khác / Google Drive nội bộ) trước khi vận hành chính thức. |
| 5 | **Chưa có kiểm thử giao diện E2E trình duyệt và chịu tải đồng thời cao** | **Thấp–Trung bình** | Cổng đã kiểm tra API, build Vite và 29 unit/API test, nhưng chưa kiểm tra tương tác chuột/bàn phím trên trình duyệt thật (Playwright) hay 100 người đặt cùng giây. | Kiểm tra thủ công nhanh 3 màn hình theo `AGENTS.md` trước ngày mở dùng thử và theo dõi log trong tuần đầu. |

---

## 5. Quyết định của tôi

**Quyết định: CHO LÊN NỘI BỘ CÓ ĐIỀU KIỆN (Conditional GO — Internal Pilot Only); CHƯA CHO LÊN INTERNET CÔNG KHAI.**

**Lý do:**
1. **Đủ điều kiện chạy thử nội bộ**: Ứng dụng đã vượt **6/6 phép kiểm của cổng** (`G1`–`G6`), chứng minh máy chủ không tắt vì dữ liệu hỏng, từ chối dữ liệu quá lớn (`413` và `400`), chạy đúng giờ Việt Nam bất kể múi giờ máy chủ, bảo toàn dữ liệu khi hủy/sửa/restart và không làm hỏng bộ test/build hiện có.
2. **Không được mở công khai ra Internet ngay** vì rủi ro #1 (chưa có đăng nhập/phân quyền — ai có link cũng hủy được lịch của người khác) và #3 (chưa có HTTPS).
3. **Điều kiện bắt buộc trước khi gửi link cho toàn công ty**:
   - Chỉ mở trong mạng nội bộ công ty / VPN và đi qua reverse proxy có **HTTPS + rate limit**.
   - Bật **sao lưu tự động hằng ngày** cho `server/data.db`.
   - Lên kế hoạch bổ sung đăng nhập (SSO nội bộ) ở phiên bản kế tiếp nếu muốn dùng lâu dài cho toàn công ty.
