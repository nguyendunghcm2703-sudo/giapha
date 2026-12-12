# Gia phả (PWA riêng tư trên Cloudflare)

App xem và sửa gia phả dòng họ. Mật khẩu được lưu dưới dạng **Cloudflare Secrets**, không nằm trong code hay repo.

- `VIEW_PASSWORD`: mật khẩu để xem
- `EDIT_PASSWORD`: mật khẩu để bật chế độ sửa (cũng xem được)

## Kiến trúc lưu trữ và đồng bộ

- `GP_KV` là nguồn dữ liệu cũ và chỉ được đọc một lần khi Durable Object khởi tạo lần đầu.
- `GiaPhaStorage` (Durable Object, ID cố định) là nguồn dữ liệu chuẩn sau migration.
- Mọi lần đọc/ghi gia phả đi qua cùng một Durable Object. Ghi dữ liệu dùng transaction và so sánh `base` trong transaction, tránh hai thiết bị cùng ghi đè nhau.
- Nếu khóa `tree` không tồn tại, migration khởi tạo gia phả rỗng (chỉ phù hợp với lần cài mới có chủ đích). Nếu khóa tồn tại nhưng rỗng, JSON lỗi hoặc không qua kiểm tra toàn vẹn, migration dừng với lỗi máy chủ; **không tự tạo gia phả rỗng và không ghi đè dữ liệu cũ**.
- Giới hạn body được kiểm tra theo số byte thực đọc, không phụ thuộc riêng header `Content-Length`.
- Backend kiểm tra ID duy nhất, liên kết cha/con và vợ/chồng, nhánh gốc, ngày tháng và vòng lặp phả hệ.

## Triển khai

1. Giữ nguyên KV namespace hiện tại (`GP_KV`) và ba Cloudflare Secrets `VIEW_PASSWORD`, `EDIT_PASSWORD`, `DIAGNOSTICS_TOKEN`.
2. Deploy phiên bản mới. Wrangler sẽ áp dụng migration `v1` để tạo SQLite-backed Durable Object class `GiaPhaStorage` và `v2` để tạo class `GiaPhaRateLimiter` tách biệt.
3. Lần gọi API đầu tiên khởi tạo DO và migrate bản ghi `tree` từ KV. Theo dõi log Worker; nếu migration báo lỗi dữ liệu, dừng lại và khôi phục/kiểm tra backup trước khi thử lại.
4. Sau khi xác nhận app đọc/ghi bình thường, **không xoá KV namespace cũ** vì nó là đích rollback. Tuy nhiên, KV sẽ trở nên cũ ngay khi có lần ghi đầu tiên vào Durable Object; không coi KV là bản backup hiện hành trừ khi vừa chạy thành công thao tác snapshot rollback ở phần dưới.
5. Trước khi migration, dùng endpoint chỉ đọc GET /api/diagnostics/tree với header X-Diagnostics-Token là token diagnostics để kiểm tra dữ liệu KV. Endpoint chỉ trả về metadata và kết quả validator, không trả dữ liệu cá nhân; endpoint không gọi Durable Object và không ghi KV. Kết quả kiểm tra không thay thế bản sao lưu độc lập — nên vẫn duy trì một phương án backup riêng trước khi chuyển dữ liệu production.

## Bảo vệ dữ liệu trên thiết bị

- Mật khẩu xem không còn được lưu trong localStorage.
- Bản cache offline được mã hoá bằng AES-GCM; khoá được dẫn xuất từ mật khẩu người dùng qua PBKDF2-SHA-256. Khi mở app, người dùng phải nhập mật khẩu; nếu không có mạng, app thử giải mã cache cục bộ.
- Cache phiên bản cũ chưa mã hoá sẽ bị loại bỏ khi nâng cấp. Sau lần đăng nhập online thành công, cache mới được tạo ở dạng mã hoá.
- Cache offline chỉ chứa phiên bản đã được máy chủ xác nhận lưu thành công. Các chỉnh sửa đang chờ đồng bộ không được ghi đè lên cache này; nếu đóng tab trước khi lưu xong, thay đổi chưa xác nhận có thể mất và cần thực hiện lại.
- Xoá dữ liệu trình duyệt hoặc dùng Cài đặt → Khoá và xoá dữ liệu trên máy này để xoá cache.
- Mã hoá cache giúp giảm rủi ro khi dữ liệu localStorage bị đọc trực tiếp, nhưng không thay thế bảo mật thiết bị, khoá màn hình hay bảo vệ trình duyệt đang mở.

## Rate limit

Số lần nhập sai được lưu trong Durable Object riêng GiaPhaRateLimiter và cập nhật bằng transaction. Class này không có quyền truy cập KV gia phả. Chỉ sau khi mật khẩu hợp lệ, Worker mới lấy GP_DO — class có thể khởi tạo migration KV → DO.

## Phát triển và kiểm thử

```sh
npm install
npm test
npm run build
npx wrangler dev
```

Local development cần `.dev.vars` với `VIEW_PASSWORD`, `EDIT_PASSWORD` và `DIAGNOSTICS_TOKEN`. File này không được commit.

## Chuyển dữ liệu từ Lịch Việt cũ

Trong Lịch Việt bản cũ: Cài đặt → Sao lưu → Xuất file JSON. Trong app Gia phả: bật chế độ sửa → Cài đặt → Sao lưu → Nhập từ file. Ngày mất nhập theo dương lịch sẽ được đổi sang âm lịch.


## Kiểm tra tương thích dữ liệu trước migration

- Endpoint GET /api/diagnostics/tree yêu cầu secret DIAGNOSTICS_TOKEN qua header X-Diagnostics-Token.
- Endpoint chỉ đọc khóa tree trong GP_KV, không gọi Durable Object, không ghi KV và không trả về tên/ngày sinh/nội dung cây.
- Báo cáo gồm trạng thái JSON, metadata record, số người, số nhánh và kết quả validTree. Nếu khóa `tree` bị thiếu, diagnostics trả `migrationReady: false` với `reason: missing_record`; nếu khóa tồn tại nhưng rỗng, trả `invalid_json`.
- Chỉ chạy endpoint sau khi phiên bản chứa endpoint đã được triển khai. Không dùng kết quả này làm bằng chứng backup; đây chỉ là bước kiểm tra tương thích.


## Rollback và khôi phục sau migration

KV chỉ là nguồn dữ liệu legacy; sau khi GiaPhaStorage được khởi tạo, mọi chỉnh sửa mới nằm trong Durable Object. Vì vậy, không được rollback đơn giản bằng cách deploy lại Worker cũ: KV có thể đã cũ và làm mất các thay đổi sau migration.

Trước khi migration production cần có bản backup độc lập, được lưu an toàn ngoài Worker/KV. Nếu cần quay lại phiên bản KV:
1. Tạm dừng thao tác sửa dữ liệu trong app.
2. Xuất bản ghi mới nhất từ nguồn Durable Object bằng quy trình backup đã được kiểm thử và bảo vệ bằng quyền quản trị.
3. Khôi phục bản ghi đó vào KV, rồi xác minh version, số lượng bản ghi và tính hợp lệ.
4. Chỉ sau khi xác minh mới deploy Worker KV cũ; giữ nguyên bản backup DO để có thể phục hồi lại.

PR này chưa cung cấp một luồng export/restore Durable Object đã được kiểm thử đầu-cuối. Do đó, không xem rollback về Worker KV cũ là an toàn cho đến khi có quy trình backup/restore được triển khai và kiểm chứng riêng.


## Tạo snapshot rollback an toàn sau migration

Khi Durable Object đã là nguồn dữ liệu chuẩn, người có quyền sửa có thể mở Cài đặt → Sao lưu → **Cập nhật bản sao lưu rollback**. Worker sẽ:
1. xác thực bằng quyền sửa;
2. đặt khóa ghi ngắn hạn trong Durable Object;
3. lấy snapshot record mới nhất trong khi mọi lần ghi bị từ chối tạm thời;
4. ghi nguyên record (gồm version, updatedAt và tree) vào khóa KV `tree`;
5. gỡ khóa ghi trong khối `finally`.

Endpoint `POST /api/admin/backup-to-kv` không trả nội dung gia phả, chỉ trả metadata snapshot. Nếu tiến trình bị gián đoạn trước khi gỡ khóa, khóa có thời hạn 5 phút và được gia hạn ngay trước khi ghi snapshot; nếu tiến trình bị gián đoạn, khóa tự hết hạn sau tối đa 5 phút. KV có tính nhất quán lan truyền, vì vậy hãy chờ ít nhất vài phút sau khi snapshot thành công trước khi chuyển traffic về Worker KV cũ. Duy trì bản backup độc lập; snapshot KV không thay thế backup ngoài hệ thống.

Trước khi rollback, tạm dừng người dùng chỉnh sửa, tạo snapshot mới nhất, chờ KV lan truyền, rồi mới chuyển Worker về phiên bản KV. Sau khi rollback, xác minh phiên bản và số lượng người/nhánh qua diagnostics. Không xoá Durable Object hoặc bản backup độc lập trong quá trình này.
