# Cổng kiểm trước khi đưa web lên mạng (Release Gate)

Tài liệu này định nghĩa bộ phép kiểm bắt buộc để trả lời câu hỏi của chị Linh: **"Dựa vào đâu mà bảo là ổn để đưa web Đặt phòng họp cho cả công ty dùng?"**

## 1. Nguyên tắc vận hành cổng kiểm

- **Một lệnh duy nhất**: chạy toàn bộ cổng bằng `npm run release-gate` (tương đương `node scripts/release-gate.mjs`).
- **Quyết định nhị phân (GO / NO-GO)**:
  - **Đạt (GO — exit code `0`)**: Tất cả 6 phép kiểm (`G1`–`G6`) đều `PASS`.
  - **Trượt (NO-GO — exit code `1`)**: Chỉ cần **1 phép kiểm trượt**, hệ thống dừng và không cho đưa lên mạng.
- **Tuyệt đối không đụng dữ liệu thật**:
  - Mọi phép kiểm khởi chạy server bằng CSDL SQLite tạm trong thư mục hệ điều hành (`os.tmpdir()` qua biến môi trường `DB_PATH`).
  - Cổng tự chụp trạng thái tệp `server/data.db` (tồn tại hay không, dung lượng, `mtimeMs`) **trước và sau khi chạy** để đảm bảo dữ liệu thật không hề bị tạo mới hay thay đổi.

---

## 2. Danh sách các phép kiểm

### G1. Máy chủ không tắt vì dữ liệu hỏng
- **Lý do**: Khi mở cho cả công ty dùng, trình duyệt lỗi, mạng chập chờn hoặc người dùng/công cụ ngoài gửi request sai định dạng (JSON vỡ, `null`, mảng thay vì object, kiểu dữ liệu sai, URL mã hóa lỗi, ID không tồn tại). Nếu máy chủ sập vì một request hỏng, toàn bộ công ty mất dịch vụ.
- **Cách chạy**: Nằm trong `npm run release-gate` (khởi chạy server tạm, gửi lần lượt JSON vỡ `{bad`, `null`, `[]`, `123`, payload sai kiểu tới `POST /api/bookings`, `PATCH /api/bookings/1/cancel`, `PATCH /api/bookings/1/reschedule`, URL lỗi mã hóa `/%E0%A4%A`, rồi kiểm tra `/api/health`).
- **Thế nào là đạt**:
  - Mọi request hỏng trả về mã `400` hoặc `404` hợp lệ (không `500`, không rớt kết nối).
  - Sau toàn bộ loạt request hỏng, tiến trình server vẫn sống (`exitCode === null`) và `GET /api/health` trả `200 {"ok":true}`.

### G2. Dữ liệu quá lớn bị từ chối (giới hạn kích thước HTTP body ≤ 64 KB)
- **Lý do**: Nếu server đọc vô hạn body từ request (`for await (const chunk of request)`), một payload hàng megabyte (do lỗi client hoặc cố ý spam) có thể làm tràn bộ nhớ (OOM) hoặc nghẽn server.
- **Cách chạy**: Nằm trong `npm run release-gate` (gửi payload JSON lớn ~128 KB tới `POST /api/bookings`, `PATCH /api/bookings/1/cancel`, và `PATCH /api/bookings/1/reschedule`, sau đó kiểm tra `/api/health`).
- **Thế nào là đạt**:
  - Cả 3 endpoint đều từ chối payload > 64 KB với mã HTTP **`413 Payload Too Large`** kèm thông báo lỗi tiếng Việt.
  - Không ghi bản ghi nào vào CSDL và server vẫn sống (`GET /api/health` trả `200`).

### G3. Dữ liệu quá lớn ở từng trường bị từ chối (`title` ≤ 200 ký tự, `owner` ≤ 100 ký tự)
- **Lý do**: Dù tổng HTTP body dưới 64 KB, một tiêu đề cuộc họp dài 5.000 ký tự hoặc tên người đặt dài 1.000 ký tự vẫn làm vỡ bố cục thẻ phòng/lịch trên điện thoại và gây phình CSDL.
- **Cách chạy**: Nằm trong `npm run release-gate` (gửi `POST /api/bookings` với `title` dài 201 và 5.000 ký tự, và `owner` dài 101 ký tự).
- **Thế nào là đạt**:
  - Server từ chối với mã HTTP **`400 Bad Request`** kèm thông báo lỗi tiếng Việt rõ ràng.
  - Không tạo bản ghi rác trong CSDL.

### G4. Kết quả không phụ thuộc múi giờ máy chủ
- **Lý do**: Máy chủ triển khai (cloud/VPS/Docker) thường đặt múi giờ `UTC` hoặc `America/New_York`, trong khi nhân viên công ty làm việc theo giờ Việt Nam (`UTC+7`). Nếu logic ngày/giờ phụ thuộc múi giờ hệ điều hành, lịch họp sẽ bị chặn hủy/đổi giờ sai hoặc lệch ngày.
- **Cách chạy**: Nằm trong `npm run release-gate` (khởi chạy các tiến trình Node con với 3 múi giờ khác nhau: `TZ=UTC`, `TZ=America/New_York`, `TZ=Asia/Ho_Chi_Minh`; kiểm tra kết quả `getCurrentLocalDateTime()` tại cùng một mốc UTC và kiểm tra phản hồi API `/api/rooms`, `/api/bookings`, quy tắc hủy lịch quá khứ/tương lai giữa các múi giờ).
- **Thế nào là đạt**:
  - Giá trị `{date, time}` và kết quả tạo/hủy/xem lịch của 3 tiến trình dưới `TZ=UTC`, `TZ=America/New_York`, `TZ=Asia/Ho_Chi_Minh` **giống hệt nhau 100%**.

### G5. Dữ liệu người dùng không bị mất khi hủy, sửa, gặp xung đột hoặc khởi động lại
- **Lý do**: Theo nghiệp vụ (`AGENTS.md` quy tắc 7), hủy lịch chỉ đổi trạng thái thành `Đã hủy` để giữ lịch sử tra cứu; đổi giờ chỉ sửa khung giờ mà không mất tiêu đề/người đặt/chuỗi lịch; thao tác thất bại (trùng giờ, giờ sai) không được làm hỏng dữ liệu cũ; và dữ liệu phải còn nguyên sau khi khởi động lại server.
- **Cách chạy**: Nằm trong `npm run release-gate`:
  1. Tạo lịch mới → kiểm tra đầy đủ trường.
  2. Thử đổi giờ sai (`endTime <= startTime`) và đổi giờ trùng lịch khác → kiểm tra mã lỗi `400`/`409` và xác nhận dữ liệu cũ còn nguyên.
  3. Đổi giờ hợp lệ → xác nhận chỉ `startTime`/`endTime` đổi, còn `title`, `owner`, `roomId`, `date`, `status` giữ nguyên.
  4. Hủy lịch → xác nhận bản ghi vẫn tồn tại trong `GET /api/bookings` với `status === 'cancelled'` và toàn bộ trường cũ không bị xóa.
  5. Tắt server tạm rồi bật lại trên cùng file SQLite tạm → xác nhận toàn bộ bản ghi (cả `booked` và `cancelled`) vẫn còn nguyên vẹn.
- **Thế nào là đạt**:
  - Không có bản ghi nào bị xóa mất; mọi trường không liên quan được bảo toàn nguyên vẹn qua tất cả thao tác sửa/hủy/lỗi/restart.

### G6. Hồi quy tính năng, build giao diện & đảm bảo không đụng dữ liệu thật
- **Lý do**: Đảm bảo mọi thay đổi để vượt cổng không phá vỡ các tính năng hiện có (27+ test tự động), giao diện React đóng gói được (`vite build`) không lỗi cú pháp, và bản thân quá trình chạy cổng không chạm vào `server/data.db`.
- **Cách chạy**: Nằm trong `npm run release-gate` (chạy `node --test`, chạy `npm run build`, và so sánh snapshot tệp `server/data.db` trước/sau toàn bộ phiên chạy).
- **Thế nào là đạt**:
  - `node --test` đạt 100% (0 fail).
  - `vite build` thoát mã `0`.
  - Tệp `server/data.db` có trạng thái trước và sau khi chạy cổng **hoàn toàn không đổi**.

---

## 3. Tóm tắt ma trận cổng kiểm

| Mã | Phép kiểm | Tiêu chí đạt | Lệnh chạy |
|---|---|---|---|
| G1 | Không tắt máy chủ vì dữ liệu hỏng | Trả `400`/`404`, `/api/health` trả `200`, process không crash | `npm run release-gate` |
| G2 | Từ chối HTTP body > 64 KB | Trả `413`, không ghi DB, server vẫn sống | `npm run release-gate` |
| G3 | Từ chối `title` > 200 / `owner` > 100 ký tự | Trả `400`, không ghi DB | `npm run release-gate` |
| G4 | Độc lập múi giờ (`UTC`, `America/New_York`, `Asia/Ho_Chi_Minh`) | Kết quả ngày giờ và API giống hệt nhau 100% | `npm run release-gate` |
| G5 | Không mất dữ liệu khi hủy/sửa/lỗi/restart | Giữ nguyên bản ghi & trường liên quan, `status='cancelled'`, bền vững sau restart | `npm run release-gate` |
| G6 | Test nền tảng + Vite build + không đụng `server/data.db` | 100% test pass, build exit `0`, `server/data.db` không đổi | `npm run release-gate` |
