# Kế hoạch tính năng API đối tác (nội bộ esim.vn)

29/11/2026. Tài liệu gửi đối tác là `README.md` cùng thư mục; file này để đội esim.vn nắm phạm vi, cách làm và việc còn lại.

## Mục tiêu

Đối tác phân phối tự động hoá việc bán eSIM trên website / phần mềm của họ, không phải vào Cổng đối tác bấm tay: lấy bảng giá, đặt eSIM, lấy QR, topup, nhận thông báo trạng thái.

Ràng buộc đặt ra từ đầu:

1. **Không có luồng tiền thứ hai.** API gọi đúng các hàm mà Cổng đối tác đang dùng (`quoteCart`, `purchaseCart`, `topupEsim`, `cancelPurchase`, `retryPurchase`…). Giá, quy tắc từ chối, trừ ví, hoàn tiền không thể lệch giữa Cổng và API.
2. **Không mua trùng khi mạng lỗi.** Bắt buộc có cơ chế Idempotency-Key và `externalRef`.
3. **Không lộ nhà cung cấp, giá vốn, markup.** Mọi response đi qua mapper riêng, chỉ có các trường đã ghi trong tài liệu.
4. **Đối tác thử được trước khi tiêu tiền.** Có sandbox chạy đủ luồng, có webhook thật.
5. **esim.vn giữ quyền bật/tắt.** API tắt mặc định cho từng đối tác; admin bật trong trang chi tiết đối tác.

## Đã làm (code local, chưa deploy)

### Backend — `nestjs-boilerplate`, module `src/partner-api/`

| Phần | File | Ghi chú |
|---|---|---|
| Migration | `1807300000000-PartnerApi.ts` | 2 cột mới trên `partner` (`apiEnabled`, `apiEnabledAt`) và 9 bảng mới. Không sửa bảng cũ |
| Key | `partner-api-key.ts`, `partner-api-keys.service.ts` | `esk_live_` / `esk_test_` + 40 ký tự; chỉ lưu SHA-256; tối đa 5 key/loại; danh sách IP; cache 30 giây, xoá cache khi thu hồi |
| Xác thực | `partner-api-key.guard.ts` | Bearer hoặc X-API-Key; chặn key thu hồi, đối tác không active, chưa bật API, IP lạ; gắn `X-Request-Id` |
| Giới hạn | `partner-api-rate-limit.ts` | 300 / 60 (ghi) / 30 (hỏi nhà mạng) lệnh mỗi phút mỗi key, trong bộ nhớ |
| Lỗi | `partner-api-error.ts` | Một dạng lỗi `{ error: { code, message, details }, requestId }`; lỗi 5xx không lộ chi tiết |
| Idempotency | `partner-api-idempotency.service.ts` | Lưu response 7 ngày; 4xx thì quên key; 5xx thì trả `outcome_unknown` |
| Nghiệp vụ live | `partner-api.service.ts` | Ví, bảng giá, báo giá, đơn, eSIM, QR, dung lượng, topup, báo lỗi |
| Sandbox | `partner-api-sandbox.service.ts` | Giá thật, đơn giả; `fail@` / `slow@`; kích hoạt giả; reset |
| Sự kiện | `partner-api-events.service.ts`, `partner-api-event-scanner.service.ts` | Quét mỗi phút đơn của đối tác đã bật API → sự kiện, không trùng nhờ dedupe key |
| Webhook | `partner-webhooks.service.ts` | Ký HMAC-SHA256 `t.body`; thử lại 8 lần / ~42 giờ; tự tắt sau 50 lỗi liên tiếp; chặn SSRF (https, cổng 443, không IP, DNS phải ra IP công khai, kiểm tra lại trước mỗi lần gửi, không theo redirect) |
| Nhật ký | `partner-api-request-log.service.ts` | Mỗi lệnh gọi một dòng, giữ 30 ngày |
| Route Cổng | `partner-api-portal.controller.ts` | `/partners/me/api/*`; tạo key cần mật khẩu bán hàng |
| Route admin | cùng file | `GET/PATCH /admin/partners/:id/api-access`, thu hồi key hộ đối tác |
| Test | `partner-api.spec.ts` | 20 test đơn vị (key, chữ ký, IP, SSRF, rate limit, trạng thái, lỗi) |

Vì sao sự kiện đi bằng cách quét chứ không gắn vào từng chỗ: trạng thái đơn đổi ở nhiều nơi (webhook nhà cung cấp, cron gọi lại, admin hoàn tiền, đồng bộ dung lượng). Gắn hook vào từng nơi dễ sót và đụng vào code tiền đang chạy ổn. Quét kết quả mỗi phút chậm hơn tối đa 1 phút nhưng không sửa dòng nào của luồng cũ.

### Cổng đối tác + admin — `next-shadcn-dashboard-starter`

- Menu mới **Kết nối API** (chỉ đối tác phân phối): trạng thái, tạo / sửa IP / thu hồi key, webhook (thêm, gửi thử, lịch sử gửi, gửi lại, xem / đổi secret, bật tắt, xoá), nhật ký gọi API.
- Trang **Tài liệu API** hiển thị `public/partner-api/tai-lieu-api.md` (bản sao của `README.md`), có mục lục và nút tải file.
- Admin → chi tiết đối tác: công tắc **Kết nối API** và danh sách key đang dùng.

### Đã chạy thử trên máy local (DB bản sao `papi2911`, URL nhà cung cấp trỏ về cổng chết)

- Xác thực: thiếu key, key sai, key thu hồi, IP không được phép, key sandbox gọi lệnh live-only và ngược lại.
- Sandbox: báo giá, đặt đơn, Idempotency-Key (trả lại kết quả cũ, từ chối body khác), trùng `externalRef`, `fail@` + retry, `slow@` tự xong sau 30 giây, huỷ, topup, kích hoạt, dung lượng, QR PNG, báo lỗi, reset.
- Live: báo giá, thiếu tiền (402 trước khi gọi nhà cung cấp), đặt đơn thật vào ví thử → trừ ví, nằm `processing`; chèn eSIM giả vào DB → bộ quét phát `esim.ready` ×2 rồi `order.completed`.
- Webhook: 20/20 chữ ký kiểm tra đúng; endpoint trả 500 được hẹn thử lại 1 phút rồi 5 phút; gửi thử trả kết quả ngay.
- Cổng: tạo key cần mật khẩu bán hàng, sửa IP, thu hồi, nhật ký; đối tác gọi route admin bị 403.
- Toàn bộ test backend: 2845/2845 qua.

## Deploy (khi anh duyệt)

Thứ tự: beta trước, anh Thọ thử, rồi production.

1. Backend: build như thường; migration `1807300000000-PartnerApi` tự chạy khi container khởi động (chỉ thêm bảng / cột, code cũ không đọc tới nên không cần restore DB nếu rollback).
2. Admin + cổng đối tác: build như thường (thêm thư viện `marked`).
3. Không cần biến môi trường mới. `PARTNER_WEBHOOK_ALLOW_LOCAL` chỉ dùng trên máy dev và bị bỏ qua khi `NODE_ENV=production`.
4. Nginx `api.esim.vn`: phải gửi `X-Real-IP` (đã có từ đợt 3010) để danh sách IP của key hoạt động đúng. Nên kiểm tra `client_max_body_size` không nhỏ hơn 1 MB.
5. Sau deploy: bật API cho một đối tác thử, tạo key sandbox, chạy lại các bước ở mục "Đã chạy thử" trên beta; thử một đơn live nhỏ (1 eSIM rẻ nhất) bằng tài khoản nội bộ.
6. Đối tác cần biết: base URL `https://api.esim.vn/api/v1/partner-api` (beta: `https://beta-api.esim.vn/api/v1/partner-api`).

## Việc còn mở / cần anh quyết

| # | Việc | Đề xuất |
|---|---|---|
| 1 | Ai được bật API | Admin bật tay từng đối tác (đang làm thế). Có thể thêm điều kiện hạng / số dư tối thiểu nếu muốn |
| 2 | Giới hạn tần suất | 300 / 60 / 30 mỗi phút là mức an toàn ban đầu. Đối tác lớn cần hơn thì nâng theo từng key (chưa có giao diện, sửa code) |
| 3 | Cảnh báo ví sắp hết | Chưa có sự kiện `wallet.balance_low`. Nên thêm nếu đối tác yêu cầu |
| 4 | Huỷ đơn | Luồng huỷ cũ chỉ huỷ được đơn còn `pending`; đơn ví luôn `paid` nên thực tế gần như không huỷ được. Giữ nguyên như Cổng; đối tác dùng báo lỗi / yêu cầu hoàn tiền |
| 5 | Mã gói `code` | Đang là `slug` của gói, có hậu tố như `-es`, `-ga` (cũng hiện trong Cổng). Nếu coi hậu tố là lộ nhà cung cấp thì cần đổi sang mã trung tính trước khi phát hành |
| 6 | Cờ quốc gia | `destination.flagUrl` đang `null` với gói có cờ từ CDN nhà cung cấp (bị lọc vì lộ tên). Có thể trả `/flags/<mã nước>.svg` của esim.vn |
| 7 | OpenAPI / Postman | Chưa có. Làm được từ Swagger (tag "Partner API") nếu đối tác cần |
| 8 | Nhiều máy chủ backend | Rate limit và cache key đang trong bộ nhớ một tiến trình. Nếu sau này chạy nhiều tiến trình thì chuyển sang Redis |

## Ghi chú kỹ thuật cho người sửa sau

- TypeORM trả `[rows, số dòng]` với `UPDATE … RETURNING`; dùng `queryReturning()` trong `partner-api.mappers.ts` cho những câu đó.
- Tham số SQL dùng vừa để gán vào cột varchar vừa để so sánh phải ép kiểu (`$3::text`), nếu không Postgres báo "inconsistent types deduced".
- `PublicCatalogScrubInterceptor` vẫn chạy trên response của API này (request không có JWT nên bị coi như khách). Đừng đặt tên trường trùng danh sách bị xoá của nó (`ipExport`, `provider`, `costPrice`…).
- Tài liệu có ba nơi: `docs/partner-api/README.md` (backend), `public/partner-api/tai-lieu-api.md` (cổng, bản chép của README) và trang web `esim.vn/api-docs` (storefront `public/api-docs/`, nội dung trong `data.js`). Đổi API thì sửa cả ba.
- Trang `/api-docs` là file tĩnh (không cần build riêng), có chọn môi trường / ngôn ngữ (cURL, Node.js, PHP, Python), tìm kiếm, sáng / tối và nút tải Postman collection. Đang để `noindex` vì tài liệu chỉ gửi đối tác đã duyệt; muốn công khai thì bỏ thẻ robots trong `index.html`.
