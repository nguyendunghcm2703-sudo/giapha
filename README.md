# Gia phả (PWA riêng tư trên Cloudflare)

App xem và sửa gia phả dòng họ. Mật khẩu được lưu dưới dạng **Cloudflare Secrets**, không nằm trong code hay repo.

- `VIEW_PASSWORD`: mật khẩu để xem
- `EDIT_PASSWORD`: mật khẩu để bật chế độ sửa (cũng xem được)

## Kiến trúc lưu trữ và đồng bộ

- `GP_KV` là nguồn dữ liệu cũ và chỉ được đọc một lần khi Durable Object khởi tạo lần đầu.
- `GiaPhaStorage` (Durable Object, ID cố định) là nguồn dữ liệu chuẩn sau migration.
- Mọi lần đọc/ghi gia phả đi qua cùng một Durable Object. Ghi dữ liệu dùng transaction và so sánh `base` trong transaction, tránh hai thiết bị cùng ghi đè nhau.
- Nếu dữ liệu KV cũ bị lỗi JSON hoặc không qua kiểm tra toàn vẹn, migration dừng với lỗi máy chủ; **không tự tạo gia phả rỗng và không ghi đè dữ liệu cũ**.
- Giới hạn body được kiểm tra theo số byte thực đọc, không phụ thuộc riêng header `Content-Length`.
- Backend kiểm tra ID duy nhất, liên kết cha/con và vợ/chồng, nhánh gốc, ngày tháng và vòng lặp phả hệ.

## Triển khai

1. Giữ nguyên KV namespace hiện tại (`GP_KV`) và hai Cloudflare Secrets `VIEW_PASSWORD`, `EDIT_PASSWORD`.
2. Deploy phiên bản mới. Wrangler sẽ áp dụng migration `v1` để tạo SQLite-backed Durable Object class `GiaPhaStorage`.
3. Lần gọi API đầu tiên khởi tạo DO và migrate bản ghi `tree` từ KV. Theo dõi log Worker; nếu migration báo lỗi dữ liệu, dừng lại và khôi phục/kiểm tra backup trước khi thử lại.
4. Sau khi xác nhận app đọc/ghi bình thường, **không xoá KV cũ ngay**. Giữ nó như bản lưu dự phòng read-only trong giai đoạn kiểm chứng.
5. Trước khi migration, dùng endpoint chỉ đọc GET /api/diagnostics/tree với header X-Password là mật khẩu sửa để kiểm tra dữ liệu KV. Endpoint chỉ trả về metadata và kết quả validator, không trả dữ liệu cá nhân; endpoint không gọi Durable Object và không ghi KV. Kết quả kiểm tra không thay thế bản sao lưu độc lập — nên vẫn duy trì một phương án backup riêng trước khi chuyển dữ liệu production.

## Bảo vệ dữ liệu trên thiết bị

- Mật khẩu xem không còn được lưu trong localStorage.
- Bản cache offline được mã hoá bằng AES-GCM; khoá được dẫn xuất từ mật khẩu người dùng qua PBKDF2-SHA-256. Khi mở app, người dùng phải nhập mật khẩu; nếu không có mạng, app thử giải mã cache cục bộ.
- Cache phiên bản cũ chưa mã hoá sẽ bị loại bỏ khi nâng cấp. Sau lần đăng nhập online thành công, cache mới được tạo ở dạng mã hoá.
- Xoá dữ liệu trình duyệt hoặc dùng Cài đặt → Khoá và xoá dữ liệu trên máy này để xoá cache.
- Mã hoá cache giúp giảm rủi ro khi dữ liệu localStorage bị đọc trực tiếp, nhưng không thay thế bảo mật thiết bị, khoá màn hình hay bảo vệ trình duyệt đang mở.

## Rate limit

Số lần nhập sai được lưu trong Durable Object và cập nhật bằng transaction, tránh race do nhiều request cùng lúc. Ngưỡng hiện tại: 8 lần trong 10 phút theo IP.

## Phát triển và kiểm thử

```sh
npm install
npm test
npm run build
npx wrangler dev
```

Local development cần `.dev.vars` với hai secret. File này không được commit.

## Chuyển dữ liệu từ Lịch Việt cũ

Trong Lịch Việt bản cũ: Cài đặt → Sao lưu → Xuất file JSON. Trong app Gia phả: bật chế độ sửa → Cài đặt → Sao lưu → Nhập từ file. Ngày mất nhập theo dương lịch sẽ được đổi sang âm lịch.


## Kiểm tra tương thích dữ liệu trước migration

- Endpoint GET /api/diagnostics/tree yêu cầu mật khẩu sửa qua header X-Password.
- Endpoint chỉ đọc khóa tree trong GP_KV, không gọi Durable Object, không ghi KV và không trả về tên/ngày sinh/nội dung cây.
- Báo cáo gồm trạng thái JSON, metadata record, số người, số nhánh và kết quả validTree.
- Chỉ chạy endpoint sau khi phiên bản chứa endpoint đã được triển khai. Không dùng kết quả này làm bằng chứng backup; đây chỉ là bước kiểm tra tương thích.
