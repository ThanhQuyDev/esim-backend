# Tài liệu API đối tác esim.vn

Phiên bản 1 · cập nhật 29/11/2026

Tài liệu này dành cho lập trình viên phía đối tác. Đọc xong bạn sẽ làm được: lấy bảng giá đại lý, cho khách đặt eSIM ngay trên website của bạn, trả QR cho khách, nạp thêm data (topup) và nhận thông báo khi trạng thái đơn thay đổi.

Tiền đặt hàng trừ vào **ví ký quỹ** của bạn trên esim.vn, đúng giá đại lý bạn đang thấy trong Cổng đối tác. API và Cổng đối tác dùng chung một ví, một bảng giá, một danh sách đơn. Đơn đặt qua API hiện trong mục "Đơn hàng" của Cổng, và ngược lại.

---

## Mục lục

1. Bắt đầu trong 10 phút
2. Xác thực và môi trường
3. Quy ước chung
4. Luồng bán một eSIM từ đầu đến cuối
5. Tài khoản và ví
6. Bảng giá
7. Đơn hàng
8. eSIM
9. Topup
10. Sự kiện và webhook
11. Sandbox
12. Bảng mã lỗi
13. Câu hỏi thường gặp
14. Danh sách kiểm tra trước khi chạy thật

---

## 1. Bắt đầu trong 10 phút

**Bước 1 — Xin mở API.** API mặc định đang tắt. Nhắn esim.vn qua mục Hỗ trợ trong Cổng đối tác để được bật cho tài khoản của bạn. Chỉ đối tác phân phối (mua eSIM bằng ví ký quỹ) mới dùng được.

**Bước 2 — Tạo key thử nghiệm.** Vào Cổng đối tác → **Kết nối API** → **Tạo key** → chọn **Thử nghiệm (sandbox)**. Key hiện đầy đủ đúng một lần, dạng:

```
esk_test_9fK2mQ1xV7bN3cR8tY5wZ0aL4dH6jP2sE1uG7iO3
```

Lưu key vào biến môi trường trên máy chủ của bạn. Đừng đặt key trong JavaScript chạy trên trình duyệt hay trong app điện thoại, ai có key là tiêu được tiền trong ví.

**Bước 3 — Gọi thử.**

```bash
curl https://api.esim.vn/api/v1/partner-api/ping \
  -H "Authorization: Bearer esk_test_..."
```

```json
{
  "ok": true,
  "mode": "test",
  "partnerId": 3,
  "partnerName": "Công ty ABC",
  "serverTime": "2026-11-29T03:30:55.298Z",
  "rateLimits": { "default": 300, "write": 60, "supplier": 30 }
}
```

**Bước 4 — Đặt một đơn sandbox.**

```bash
curl https://api.esim.vn/api/v1/partner-api/orders \
  -H "Authorization: Bearer esk_test_..." \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 4f1c2a7e-0b9d-4e55-9c1a-2d7f3b8e6a10" \
  -d '{
    "items": [{ "planId": 10242, "quantity": 1 }],
    "recipientEmail": "khach@example.com",
    "externalRef": "WEB-100045"
  }'
```

Đơn sandbox hoàn tất ngay, trả về eSIM giả có đủ mã kích hoạt và LPA để bạn dựng màn hình hiển thị QR. Khi mọi thứ chạy ổn, tạo key thật (`esk_live_...`) và đổi key trong cấu hình. Không phải sửa dòng code nào khác.

---

## 2. Xác thực và môi trường

### Địa chỉ

| Môi trường | Base URL |
|---|---|
| Chính thức | `https://api.esim.vn/api/v1/partner-api` |

Sandbox và chính thức dùng **chung một địa chỉ**. Loại key quyết định bạn đang ở đâu:

| Key | Môi trường | Tiền | Nhà cung cấp |
|---|---|---|---|
| `esk_live_...` | Thật | Trừ ví ký quỹ | Cấp eSIM thật |
| `esk_test_...` | Sandbox | Ví ảo 100.000.000 đ | Không gọi, eSIM giả |

Mỗi response có header `X-Esim-Mode: live` hoặc `X-Esim-Mode: test` để bạn kiểm tra lại.

### Gửi key

Cách khuyên dùng:

```
Authorization: Bearer esk_live_...
```

Hoặc, nếu thư viện HTTP của bạn khó gửi header Authorization:

```
X-API-Key: esk_live_...
```

### Quản lý key

- Mỗi tài khoản có tối đa 5 key thật và 5 key thử nghiệm đang hoạt động.
- Có thể giới hạn mỗi key chỉ gọi được từ một số IP (ví dụ `203.0.113.10` hoặc dải `203.0.113.0/24`). Nên làm việc này với key thật.
- Thu hồi key trong Cổng đối tác có hiệu lực ngay ở lần gọi kế tiếp.
- Tạo key mới cần nhập mật khẩu bán hàng, giống lúc mua hàng trong Cổng. Gọi API bằng key thì không cần mật khẩu bán hàng, key chính là thứ xác nhận.
- esim.vn chỉ lưu mã băm của key, nên không ai (kể cả esim.vn) xem lại được key của bạn. Mất key thì thu hồi và tạo key khác.

---

## 3. Quy ước chung

### Định dạng

- Request và response đều là JSON, UTF-8. Request có body phải gửi `Content-Type: application/json`.
- Tên trường viết kiểu `camelCase`.
- Tiền là số nguyên **đồng Việt Nam** (VND), không có phần thập phân. Trường nào tên kết thúc bằng `Vnd` là đồng, `Usd` là đô la (2 số lẻ, chỉ để tham khảo).
- Thời gian theo ISO 8601, múi giờ UTC: `2026-11-29T03:32:07.577Z`.
- Tham số ngày `from`, `to` nhận `YYYY-MM-DD` (hiểu theo giờ Việt Nam, `to` tính hết ngày đó) hoặc ISO đầy đủ.
- Dung lượng tính bằng MB. Gói không giới hạn có `isUnlimited: true`.

### Phân trang

Danh sách đơn, eSIM, giao dịch ví dùng con trỏ:

```
GET /orders?limit=50
```

```json
{ "data": [ ... ], "hasMore": true, "nextCursor": "YzoxMjM0" }
```

Trang sau: `GET /orders?limit=50&cursor=YzoxMjM0`. Hết dữ liệu khi `hasMore` là `false`. `limit` tối đa 200, mặc định 50. Đừng tự tạo hay giải mã `cursor`, chỉ dùng lại đúng giá trị nhận được.

Riêng `GET /plans` dùng `page` và `limit` (tối đa 500), vì bảng giá được sắp theo giá chứ không theo thời gian:

```json
{ "data": [ ... ], "pagination": { "page": 1, "limit": 100, "total": 329, "hasMore": true } }
```

### Lỗi

Mọi lỗi có cùng một dạng:

```json
{
  "error": {
    "code": "insufficient_balance",
    "message": "Số dư ví không đủ để thanh toán đơn này. Hãy nạp thêm tiền vào ví ký quỹ.",
    "details": { "requiredVnd": 160000, "balanceVnd": 25000 }
  },
  "requestId": "req_354a608df79e4e068ddc045d"
}
```

- Code của bạn nên rẽ nhánh theo `error.code`. Mã này cố định.
- `error.message` viết cho người đọc, có thể đổi câu chữ, đừng so sánh chuỗi này.
- `details` có hay không tuỳ lỗi.
- `requestId` cũng nằm ở header `X-Request-Id`. Khi cần esim.vn kiểm tra, gửi kèm mã này.

Danh sách mã ở mục 12.

### Idempotency-Key — chống mua trùng

Mạng chập chờn là chuyện thường: bạn gửi lệnh đặt đơn, chờ quá lâu, kết nối đứt. Đơn đã tạo hay chưa? Nếu gửi lại thì có mua hai lần không?

Để khỏi phải đoán, gửi kèm header `Idempotency-Key` với `POST /orders` và `POST /esims/{iccid}/topups`:

```
Idempotency-Key: 4f1c2a7e-0b9d-4e55-9c1a-2d7f3b8e6a10
```

- Dùng một chuỗi ngẫu nhiên (UUID là tiện nhất) cho **mỗi đơn mới**, lưu lại cùng đơn bên bạn.
- Gửi lại đúng key đó với đúng body đó: esim.vn trả lại kết quả của lần đầu, không tạo đơn mới. Response có thêm header `Idempotent-Replayed: true`.
- Cùng key mà body khác: lỗi `idempotency_key_reused`.
- Gửi lại khi lần đầu chưa xong: lỗi `request_in_progress` (409). Đợi vài giây rồi gửi lại.
- Lần đầu bị từ chối vì lỗi của request (4xx, ví dụ thiếu tiền) thì key được quên đi. Bạn nạp tiền rồi gửi lại cùng key là được.
- Lần đầu gặp lỗi hệ thống (5xx) giữa chừng thì key trả `outcome_unknown` (409). Lúc đó hãy tra `GET /orders?externalRef=...` xem đơn đã có chưa rồi mới đặt lại bằng key mới.
- Key được giữ 7 ngày.

Ngoài ra, `externalRef` (mã đơn bên bạn) cũng là một lớp chặn: hai đơn không thể dùng chung một `externalRef`.

### Giới hạn tần suất

Tính riêng cho từng key, theo cửa sổ 1 phút:

| Nhóm | Giới hạn | Gồm |
|---|---|---|
| `default` | 300 lần/phút | Mọi lệnh |
| `write` | 60 lần/phút | Đặt đơn, topup, huỷ, gọi lại, gửi lại email, báo lỗi |
| `supplier` | 30 lần/phút | Tra dung lượng, danh sách gói topup (hỏi thẳng nhà mạng) |

Header trả về mỗi lần: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (số giây đến khi cửa sổ mới bắt đầu). Vượt giới hạn nhận `429 rate_limited` kèm `Retry-After`.

Đừng gọi `GET /plans` mỗi lần khách mở trang. Lưu bảng giá ở phía bạn và làm mới vài giờ một lần là đủ.

---

## 4. Luồng bán một eSIM từ đầu đến cuối

Đây là luồng phần lớn đối tác dùng. Đọc phần này trước rồi hãy xem chi tiết từng lệnh.

```
Website của bạn                         esim.vn
──────────────────                      ─────────────────────────────
(1) Đồng bộ bảng giá      ──GET /plans──▶
    (vài giờ một lần)     ◀─ giá đại lý, giá bán lẻ gợi ý

(2) Khách thanh toán cho bạn (cổng thanh toán của bạn)

(3) Đặt đơn               ──POST /orders (Idempotency-Key)──▶  trừ ví
                          ◀─ 201, status "processing" hoặc "completed"

(4) Chờ eSIM              ◀──── webhook esim.ready / order.completed
    (hoặc hỏi lại GET /orders/{orderNumber} vài giây một lần)

(5) Hiện QR cho khách     ──GET /esims/{iccid}/qrcode──▶ ảnh PNG
    gửi email nếu cần     (hoặc để esim.vn gửi: recipientEmail)

(6) Khách kích hoạt       ◀──── webhook esim.activated

(7) Khách mua thêm data   ──GET /esims/{iccid}/topup-packages──▶
                          ──POST /esims/{iccid}/topups──▶  trừ ví
                          ◀──── webhook topup.completed
```

Vài điều nên biết:

- **Phần lớn đơn xong trong vài giây**, nhưng có nhà mạng cấp eSIM chậm hơn (có khi vài phút). Vì vậy response của `POST /orders` có thể vẫn là `processing` với `esims: []`. Đừng coi đó là lỗi. Đợi webhook hoặc hỏi lại.
- **Ví bị trừ ngay khi tạo đơn.** Nếu nhà mạng chưa cấp được, đơn vẫn giữ tiền, hệ thống tự gọi lại. Bạn có thể bấm gọi lại (`POST /orders/{orderNumber}/retry`). Chỉ esim.vn hoàn tiền, khi bạn báo lỗi hoặc yêu cầu.
- **Ai gửi QR cho khách?** Hai cách, chọn một:
  - Truyền `recipientEmail`: esim.vn gửi email QR cho khách, mang thương hiệu bạn đã cấu hình trong "Cấu hình thương hiệu".
  - Bỏ trống `recipientEmail`: không ai nhận email cả, bạn tự lấy QR qua API và hiện trên website / gửi bằng email của bạn.
- **QR là thông tin nhạy cảm**: ai quét được QR là cài được eSIM. Chỉ hiện cho đúng khách đã mua.

---

## 5. Tài khoản và ví

### GET /ping

Kiểm tra key. Trả về `mode`, `partnerId`, giờ máy chủ và giới hạn tần suất. Dùng làm health check.

### GET /account

```json
{
  "partnerId": 3,
  "name": "Công ty ABC",
  "email": "ketoan@abc.vn",
  "status": "active",
  "tier": "gold",
  "mode": "live",
  "apiKeyId": 7,
  "wallet": { "...": "giống GET /balance" }
}
```

### GET /balance

```json
{
  "currency": "VND",
  "balanceVnd": 4850000,
  "availableVnd": 4850000,
  "locked": false,
  "creditLimit": null,
  "mode": "live"
}
```

| Trường | Ý nghĩa |
|---|---|
| `balanceVnd` | Số dư ví ký quỹ |
| `availableVnd` | Phần dùng được ngay (đã trừ tiền đang chờ rút, nếu có) |
| `locked` | `true` khi ví đang bị khoá, mọi lệnh mua sẽ bị từ chối |
| `creditLimit` | Chỉ có với tài khoản dùng hạn mức thay cho ký quỹ: `{ limitVnd, usedVnd, remainingVnd }` |

Nạp tiền vào ví làm trong Cổng đối tác (chuyển khoản), API không có lệnh nạp.

Nên kiểm tra số dư định kỳ và tự cảnh báo khi xuống thấp, để khách không gặp lỗi lúc đặt.

### GET /wallet/transactions

Sổ ví: mỗi lần trừ tiền, hoàn tiền, nạp tiền.

Tham số: `limit`, `cursor`, `from`, `to`, `type`.

```json
{
  "data": [
    {
      "id": 4,
      "type": "order_purchase",
      "amountVnd": -16000,
      "balanceAfterVnd": 984000,
      "description": "Mua 2 eSIM (1 gói) — đơn PTN-261129103748564-XDGDEQ",
      "orderNumber": "PTN-261129103748564-XDGDEQ",
      "createdAt": "2026-11-29T03:37:48.611Z"
    }
  ],
  "hasMore": false,
  "nextCursor": null
}
```

`amountVnd` âm là tiền ra, dương là tiền vào. Các `type` hay gặp:

| type | Nghĩa |
|---|---|
| `deposit` | Nạp tiền |
| `deposit_bonus` | Tiền thưởng khuyến mãi nạp |
| `order_purchase` | Trừ tiền mua eSIM / topup |
| `order_purchase_reversal` | Hoàn tiền cho đơn |
| `manual_credit`, `manual_debit` | esim.vn điều chỉnh tay |
| `credit_limit_reset` | Đặt lại hạn mức đầu tháng |

---

## 6. Bảng giá

### GET /destinations

Danh sách quốc gia và khu vực đang có gói. Dùng `id` để lọc `GET /plans`.

```json
{
  "data": [
    { "id": "r:59", "type": "region", "name": "Châu Á (Asia 14 areas)", "keywords": ["Châu Á", "Asia 14 areas", "Chau A"] },
    { "id": "d:12", "type": "country", "name": "Nhật Bản (Japan)", "keywords": ["Nhật Bản", "Japan", "Nhat Ban"] }
  ]
}
```

### GET /plans

Bảng giá đại lý của bạn, sắp theo giá tăng dần.

| Tham số | Ví dụ | Ghi chú |
|---|---|---|
| `destination` | `d:12`, `r:59` | Lấy từ `GET /destinations` |
| `search` | `japan` | Tìm theo tên gói, tên nước, mã gói |
| `days` | `7` | Đúng số ngày |
| `data` | `5GB` | Dung lượng |
| `planType` | `fixed`, `daily`, `unlimited` | Loại gói |
| `supportsTopup` | `true` | Chỉ gói nạp thêm được |
| `hasCallSms` | `true` | Có nghe gọi / SMS |
| `tiktokAndAi` | `true` | Dùng được TikTok, ChatGPT |
| `page`, `limit` | `1`, `100` | `limit` tối đa 500 |

Một gói trông như sau:

```json
{
  "id": 10242,
  "code": "jp-100mb-7days-fixed-es",
  "name": "Japan (Nhật Bản) - Total 100 MB - 7 days",
  "coverage": "country",
  "destination": {
    "name": "Nhật Bản",
    "countryCode": "JP",
    "flagUrl": "https://esim.vn/flags/JP.svg"
  },
  "region": null,
  "dataMb": 100,
  "isUnlimited": false,
  "planType": "fixed",
  "durationDays": 7,
  "isDayPass": false,
  "supportsTopup": true,
  "topupKind": "topup",
  "hasCallSms": false,
  "sms": null,
  "call": null,
  "kycRequired": false,
  "hotspot": true,
  "hotspotAllowance": "100MB",
  "speed": "3G/4G/5G",
  "throttleSpeed": null,
  "network": "NTT docomo, KDDI/au, SoftBank",
  "apn": "mobile.three.com.hk",
  "validityStart": "installation",
  "dailyReset": { "policy": "rolling_24h", "utcOffset": null },
  "tiktokAndAi": false,
  "appSupport": { "tiktokIos": true, "tiktokAndroid": false, "chatGpt": true },
  "activationDeadline": "2027-06-10",
  "stockAvailable": null,
  "isCheapest": true,
  "refundable": true,
  "price": {
    "agentVnd": 8000,
    "suggestedRetailVnd": 13000,
    "listVnd": 58000,
    "agentUsd": 0.31,
    "suggestedRetailUsd": 0.5
  },
  "purchasable": true
}
```

Các trường cần để ý:

| Trường | Ý nghĩa |
|---|---|
| `id` | Dùng khi đặt đơn (`planId`) |
| `code` | Mã gói ổn định, dễ đọc. `GET /plans/{code}` cũng được |
| `coverage` | `country` (một nước, xem `destination`) hoặc `region` (nhiều nước, xem `region.countries`) |
| `destination.countryCode`, `region.countries[].countryCode` | Mã nước ISO 2 chữ (`JP`, `TH`) để khớp với danh sách nước bên bạn |
| `flagUrl` | Ảnh cờ SVG trên esim.vn, dùng thẳng trong thẻ `<img>` được |
| `price.agentVnd` | **Số tiền bị trừ ví** cho một eSIM |
| `price.suggestedRetailVnd` | Giá bán lẻ gợi ý. Bạn tự quyết giá bán của mình |
| `price.listVnd` | Giá niêm yết trên esim.vn |
| `purchasable` | `false` khi gói tạm chưa có giá, đặt sẽ bị từ chối |
| `isDayPass` | Gói theo ngày: khách chọn 1–365 ngày, truyền `days` khi đặt. Giá trong `price` là giá 1 ngày. Giá cho từng số ngày nằm trong `dayPassPrices` của `GET /plans/{id}` |
| `activationDeadline` | Ngày cuối khách phải kích hoạt eSIM (`yyyy-mm-dd`, giờ Việt Nam), tính từ hôm nay. Quá ngày này eSIM mất hiệu lực. `null` khi nhà mạng không công bố |
| `topupKind` | Mua thêm cho eSIM này thì được gì: `topup` (gia hạn gói), `addon` (thêm data trong cùng thời hạn), `none` (không mua thêm được) |
| `hotspotAllowance` | Mức chia sẻ hotspot nhà mạng cho phép, ví dụ `10GB/ngày`. `null` khi không có giới hạn riêng hoặc chưa rõ |
| `validityStart` | Gói bắt đầu tính từ lúc nào: `installation` (cài eSIM) hay `first_connection` (kết nối mạng lần đầu) |
| `dailyReset` | Với gói theo ngày: data đặt lại theo 24 giờ cuốn chiếu (`rolling_24h`) hay theo giờ cố định |
| `tiktokAndAi` | `true` khi TikTok chạy trên cả iPhone lẫn Android **và** ChatGPT chạy. `null` khi chưa xác định được |
| `appSupport` | Chi tiết của câu trên: `tiktokIos`, `tiktokAndroid`, `chatGpt`. Cả ba là `null` khi chưa xác định. Có gói TikTok chạy trên iPhone mà không chạy trên Android, nên đừng hứa với khách chỉ dựa vào `tiktokAndAi` |
| `stockAvailable` | Số eSIM còn trong kho với gói bán từ kho có sẵn. `null` với gói nhà mạng cấp theo yêu cầu (không bao giờ hết) |
| `isCheapest` | Gói rẻ nhất cùng điểm đến, dung lượng và số ngày. Hợp để gắn nhãn "Rẻ nhất" |
| `kycRequired` | Gói cần khách xác minh danh tính |
| `refundable` | Gói có hỗ trợ hoàn tiền khi eSIM lỗi |

Giá đại lý thay đổi khi esim.vn đổi giá vốn hoặc khi hạng đối tác của bạn đổi. Luôn lấy giá từ API (hoặc `POST /quotes`) trước khi tính tiền cho khách, đừng ghi cứng.

### GET /plans/{idOrCode}

Một gói, theo `id` (`/plans/10242`) hoặc `code` (`/plans/jp-100mb-7days-fixed-es`). Gói đã ngừng bán trả `404 plan_not_found`.

Trả các trường như trong danh sách, thêm `dayPassPrices`. Với gói thường, `dayPassPrices` là `null`. Với gói theo ngày, đây là bảng giá từ 1 đến 365 ngày, đúng số tiền sẽ bị trừ khi đặt với `days` đó:

```json
"dayPassPrices": [
  { "days": 1, "agentVnd": 8000, "listVnd": 58000, "suggestedRetailVnd": 13000 },
  { "days": 2, "agentVnd": 16000, "listVnd": 66000, "suggestedRetailVnd": 27000 },
  { "days": 3, "agentVnd": 23000, "listVnd": 73000, "suggestedRetailVnd": 38000 },
  "... tới 365 ngày"
]
```

Giá đại lý theo ngày không tăng đều (làm tròn tới nghìn, có mức trần theo giá web), nên đọc đúng dòng trong bảng, đừng lấy giá 1 ngày nhân số ngày.

### POST /quotes

Tính tiền trước khi đặt. Không trừ tiền, không tạo đơn.

```json
{
  "items": [
    { "planId": 10242, "quantity": 2 },
    { "planId": 15873, "quantity": 1, "days": 10 }
  ]
}
```

```json
{
  "currency": "VND",
  "items": [
    { "planId": 10242, "planName": "Japan (Nhật Bản) - Total 100 MB - 7 days", "days": null, "quantity": 2, "unitPriceVnd": 8000, "totalVnd": 16000, "error": null },
    { "planId": 15873, "planName": "Korea - Daily 1 GB/day - 10 days", "days": 10, "quantity": 1, "unitPriceVnd": 95000, "totalVnd": 95000, "error": null }
  ],
  "esimCount": 3,
  "totalVnd": 111000,
  "balanceVnd": 4850000,
  "canOrder": true,
  "error": null
}
```

`canOrder: false` thì `error` cho biết lý do (thiếu tiền, gói ngừng bán…). Cùng một gói xuất hiện hai lần sẽ được gộp thành một dòng.

---

## 7. Đơn hàng

### POST /orders

Đặt mua eSIM. **Trừ ví ngay.**

Header: `Idempotency-Key` (rất nên có).

| Trường | Bắt buộc | Ghi chú |
|---|---|---|
| `items[]` | Có | 1–50 dòng |
| `items[].planId` | Có | `id` của gói |
| `items[].quantity` | Có | 1–500 eSIM mỗi dòng |
| `items[].days` | Chỉ gói theo ngày | 1–365 |
| `recipientEmail` | Không | Email khách nhận QR. Bỏ trống thì không gửi email |
| `externalRef` | Không | Mã đơn bên bạn, tối đa 100 ký tự, gồm chữ, số và `. _ : - / #`. Không được trùng |

Một đơn có thể gồm nhiều gói. Một đơn có `recipientEmail` thì mọi eSIM trong đơn gửi về cùng email đó. Bán cho nhiều khách khác nhau thì đặt mỗi khách một đơn.

Response `201`:

```json
{
  "orderNumber": "PTN-261129103748564-XDGDEQ",
  "externalRef": "WEB-100045",
  "type": "esim",
  "status": "completed",
  "source": "api",
  "currency": "VND",
  "totalVnd": 16000,
  "refundedVnd": 0,
  "quantity": 2,
  "esimCount": 2,
  "recipientEmail": "khach@example.com",
  "topup": null,
  "createdAt": "2026-11-29T03:37:48.578Z",
  "updatedAt": "2026-11-29T03:37:50.120Z",
  "items": [
    {
      "itemId": 786,
      "planId": 10242,
      "planCode": "jp-100mb-7days-fixed-es",
      "planName": "Japan (Nhật Bản) - Total 100 MB - 7 days",
      "days": null,
      "quantity": 2,
      "unitPriceVnd": 8000,
      "totalVnd": 16000,
      "suggestedRetailUnitVnd": 13000,
      "suggestedRetailTotalVnd": 26000,
      "esimCount": 2,
      "plan": { "...": "như `plan` của eSIM, xem mục 8" },
      "provisioning": null
    }
  ],
  "suggestedRetailTotalVnd": 26000,
  "refunds": [],
  "provisioning": null,
  "esims": [ { "...": "xem mục 8" } ]
}
```

Lỗi hay gặp: `insufficient_balance` (402), `order_rejected` (400, `details.items` cho biết dòng nào), `duplicate_external_ref` (409), `validation_failed` (422).

### Trạng thái đơn

| status | Nghĩa | Bạn nên làm gì |
|---|---|---|
| `processing` | Đã trừ ví, đang chờ nhà mạng cấp eSIM / nạp topup | Đợi webhook hoặc hỏi lại |
| `completed` | Đã cấp đủ eSIM (`esimCount` = `quantity`), hoặc topup đã nạp | Giao cho khách |
| `failed` | Không cấp được, esim.vn đang xử lý | Thử `retry`; nếu vẫn lỗi, liên hệ esim.vn |
| `cancelled` | Đơn đã huỷ | Tiền đã về ví |
| `refunded` | Đơn đã được hoàn tiền toàn bộ | Thu hồi eSIM bên bạn nếu có |

Một phần đơn có thể được hoàn (ví dụ 1 trong 3 eSIM lỗi): `status` không đổi, `refundedVnd` tăng và bạn nhận sự kiện `order.refunded`.

`source` là `api` nếu đơn tạo qua API, `portal` nếu tạo trong Cổng đối tác.

### GET /orders

Danh sách đơn, mới nhất trước.

| Tham số | Ví dụ |
|---|---|
| `status` | `processing`, `completed`, `failed`, `cancelled`, `refunded` |
| `type` | `esim` hoặc `topup` |
| `externalRef` | `WEB-100045` |
| `iccid` | Đơn chứa eSIM này, hoặc topup cho eSIM này |
| `source` | `api` hoặc `portal` |
| `from`, `to` | `2026-11-01`, `2026-11-30` |
| `limit`, `cursor` | Phân trang |

Danh sách không kèm `items` và `esims`; gọi chi tiết để lấy.

### GET /orders/{orderNumber}

Chi tiết đơn, có `items` và `esims`, thêm các trường sau:

| Trường | Ý nghĩa |
|---|---|
| `suggestedRetailTotalVnd` | Tổng giá bán lẻ gợi ý của cả đơn |
| `refunds[]` | Từng lần tiền được hoàn về ví: `amountVnd`, `reason` (lý do esim.vn ghi), `at` |
| `provisioning` | Với đơn lớn được cấp eSIM dần dần: `{ "pacedRemaining": 40, "pacedEndsAt": "..." }`, tức còn bao nhiêu eSIM chưa cấp và dự kiến xong lúc nào. `null` khi không áp dụng |
| `items[].plan` | Thông tin gói của dòng đó: điểm đến, nhà mạng, dung lượng, KYC… (cùng dạng `plan` của eSIM) |
| `items[].provisioning` | Khi dòng còn thiếu eSIM: `missingEsims` (còn thiếu bao nhiêu), `supplierAccepted` (nhà mạng đã nhận đơn, đang chờ), `canRetry` (gọi `retry` được), `attempts`, `lastAttemptAt`, `nextRetryAt` (lần hệ thống tự gọi lại), `settled` (dòng đã hoàn tiền, không cấp nữa). `null` khi dòng đã đủ eSIM |

### POST /orders/{orderNumber}/retry

Gọi lại nhà mạng cho những eSIM chưa cấp được. Chỉ dùng được khi nhà mạng đã từ chối rõ ràng; trường hợp không chắc (ví dụ quá thời gian chờ) esim.vn cần kiểm tra tay để khỏi cấp trùng.

Body không bắt buộc: `{ "itemIds": [786] }` để chỉ gọi lại vài dòng.

```json
{ "orderNumber": "PTN-...", "retriedItems": 1, "message": "Đã gửi lại yêu cầu cấp eSIM." }
```

### POST /orders/{orderNumber}/cancel

Huỷ đơn và hoàn tiền vào ví. Chỉ huỷ được khi **chưa có eSIM nào được cấp và nhà mạng chưa nhận đơn**. Trong thực tế đơn ví thường được nhà mạng nhận ngay, nên lệnh này hay trả `order_not_cancellable`. Khi đó dùng báo lỗi / yêu cầu hoàn tiền (`POST /esims/{iccid}/reports`).

### POST /orders/{orderNumber}/resend-email

Gửi lại email QR của cả đơn tới `recipientEmail` của đơn (hoặc email tài khoản đối tác nếu đơn không có).

---

## 8. eSIM

### Một eSIM trông như sau

```json
{
  "iccid": "8985200001234567890",
  "status": "sold",
  "orderNumber": "PTN-261129103748564-XDGDEQ",
  "externalRef": "WEB-100045",
  "recipientEmail": "khach@example.com",
  "plan": {
    "id": 10242,
    "code": "jp-100mb-7days-fixed-es",
    "name": "Japan (Nhật Bản) - Total 100 MB - 7 days",
    "coverage": "country",
    "destination": { "name": "Nhật Bản", "countryCode": "JP" },
    "planType": "fixed",
    "dataMb": 100,
    "isUnlimited": false,
    "durationDays": 7,
    "supportsTopup": true,
    "topupKind": "topup",
    "network": "NTT docomo, KDDI/au, SoftBank",
    "speed": "3G/4G/5G",
    "throttleSpeed": null,
    "sms": null,
    "call": null,
    "kycRequired": false,
    "hotspot": true,
    "hotspotAllowance": "100MB",
    "validityStart": "installation",
    "dailyReset": null,
    "refundable": true
  },
  "price": { "agentVnd": 8000, "suggestedRetailVnd": 13000 },
  "install": {
    "smdpAddress": "rsp.example-smdp.com",
    "activationCode": "K2-1ABCD-23EFGH",
    "lpa": "LPA:1$rsp.example-smdp.com$K2-1ABCD-23EFGH",
    "qrCodeUrl": "https://api.esim.vn/api/v1/esims/734/qrcode?token=fab01762-...",
    "appleInstallUrl": "https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA:1$...",
    "androidInstallUrl": "https://esimsetup.android.com/esim_qrcode_provisioning?carddata=LPA:1$...",
    "apn": null
  },
  "usage": { "usedMb": null, "totalMb": 100, "updatedAt": "2026-11-29T03:37:50.002Z" },
  "device": { "eid": null, "model": null },
  "phoneNumber": null,
  "roaming": null,
  "openReport": null,
  "createdAt": "2026-11-29T03:37:50.002Z",
  "activatedAt": null,
  "expiresAt": null
}
```

| Trường | Ý nghĩa |
|---|---|
| `status` | `sold` (đã bán, chưa dùng), `active` (đang dùng), `expired` (hết hạn), `deactivated` (bị khoá), `refunded` (đã hoàn tiền, không dùng nữa) |
| `install.lpa` | Chuỗi nằm trong mã QR. Tự vẽ QR từ chuỗi này cũng được |
| `install.smdpAddress`, `install.activationCode` | Cho khách nhập tay khi không quét được QR |
| `install.qrCodeUrl` | Link ảnh QR công khai (có token), dán thẳng vào email hay trang web được. Ai có link là xem được QR |
| `install.appleInstallUrl` | iPhone iOS 17.4 trở lên: bấm link là cài, không cần quét |
| `install.androidInstallUrl` | Tương tự cho Android hỗ trợ |
| `install.apn` | APN cần cài tay, nếu nhà mạng yêu cầu |
| `usage` | Số đã lưu lần gần nhất (`updatedAt`). `totalMb` gồm cả data các lần topup đã nạp. Muốn số mới nhất thì gọi `/usage` |
| `plan` | Gói đã bán cho eSIM này: điểm đến, nhà mạng, tốc độ, KYC, hotspot… cùng ý nghĩa như ở `GET /plans` |
| `price.agentVnd` | Số tiền bạn đã trả cho eSIM này. `suggestedRetailVnd` là giá bán lẻ gợi ý |
| `device.eid`, `device.model` | Mã EID và dòng máy đã cài eSIM, khi nhà mạng báo về |
| `phoneNumber` | Số điện thoại của eSIM, với gói có số |
| `roaming` | eSIM đang chuyển vùng (`true`) hay dùng mạng trong nước (`false`), khi nhà mạng báo về |
| `openReport` | `fault` khi có báo lỗi đang xử lý, `refund` khi có yêu cầu hoàn tiền đang xử lý, `null` khi không có gì |

### GET /esims

Danh sách eSIM, mới nhất trước. Lọc: `status`, `orderNumber`, `externalRef`, `from`, `to`, `limit`, `cursor`.

### GET /esims/{iccid}

Chi tiết eSIM, thêm:

- `topupOrders`: danh sách mã đơn topup của eSIM này.
- `topups[]`: chi tiết từng lần bạn nạp thêm cho eSIM này: `orderNumber`, `status`, `packageName`, `dataText`, `durationDays`, `isUnlimited`, `totalVnd`, `refundedVnd`, `createdAt`. Không gồm các lần khách tự nạp trên esim.vn.

### GET /esims/{iccid}/qrcode

Ảnh QR dạng PNG. Tham số `size` 128–1024 (mặc định 512). Cần gửi key như mọi lệnh khác, nên chỉ dùng từ máy chủ của bạn rồi chuyển ảnh cho khách. eSIM chưa có mã kích hoạt trả `409 esim_not_ready`.

### GET /esims/{iccid}/usage

Hỏi trực tiếp nhà mạng dung lượng đã dùng. Chậm hơn các lệnh khác (1–3 giây) và tính vào nhóm `supplier` (30 lần/phút).

```json
{
  "iccid": "8985200001234567890",
  "isUnlimited": false,
  "usedMb": 412,
  "remainingMb": 612,
  "totalMb": 1024,
  "voice": null,
  "sms": null,
  "status": "ACTIVE",
  "activatedAt": "2026-11-30T01:12:00.000Z",
  "expiresAt": "2026-12-07T01:12:00.000Z",
  "checkedAt": "2026-12-02T08:00:00.000Z"
}
```

Gói có nghe gọi / SMS thì `voice` là `{ totalMinutes, remainingMinutes }`, `sms` là `{ total, remaining }`. Một số nhà mạng không trả số liệu theo thời gian thực; khi đó bạn nhận số lưu gần nhất.

### POST /esims/{iccid}/resend-email

Gửi lại email QR của riêng eSIM này. eSIM đã hoàn tiền không gửi lại được.

### POST /esims/{iccid}/reports

Báo eSIM lỗi hoặc yêu cầu hoàn tiền. esim.vn xem xét và xử lý trong giờ làm việc; tiền chỉ về ví khi được duyệt.

```json
{ "kind": "fault", "reason": "Khách quét QR báo mã đã được sử dụng" }
```

`kind`: `fault` (báo lỗi) hoặc `refund` (yêu cầu hoàn tiền). `reason` 5–2000 ký tự, càng cụ thể càng xử lý nhanh (máy gì, lỗi hiện chữ gì, đã thử gì).

```json
{ "reportId": 152, "iccid": "8985200001234567890", "kind": "fault", "status": "pending", "createdAt": "..." }
```

---

## 9. Topup

Nạp thêm data cho eSIM đã bán. Chỉ eSIM có `plan.supportsTopup: true` mới có gói topup, và danh sách gói phụ thuộc từng eSIM.

### GET /esims/{iccid}/topup-packages

```json
{
  "data": [
    {
      "packageId": "JP-1GB-7D",
      "name": "Japan 1 GB - 7 ngày",
      "dataText": "1 GB",
      "durationDays": 7,
      "isUnlimited": false,
      "price": { "agentVnd": 52000, "listVnd": 89000 },
      "purchasable": true
    }
  ]
}
```

### POST /esims/{iccid}/topups

Header: `Idempotency-Key` (rất nên có). **Trừ ví ngay.**

```json
{ "packageId": "JP-1GB-7D", "externalRef": "WEB-TOPUP-889" }
```

Trả về một đơn `type: "topup"` (dạng giống mục 7, `items` và `esims` rỗng, thông tin nằm trong `topup`). Topup thường xong trong vài giây; nếu nhà mạng lỗi, đơn ở `failed` và esim.vn sẽ nạp tiếp hoặc hoàn tiền.

---

## 10. Sự kiện và webhook

Mỗi khi đơn hay eSIM của bạn đổi trạng thái, esim.vn ghi một **sự kiện**. Bạn nhận sự kiện bằng một trong hai cách:

- **Webhook** (khuyên dùng): esim.vn gọi `POST` tới địa chỉ của bạn.
- **Hỏi định kỳ**: gọi `GET /events` mỗi 30–60 giây.

Có thể dùng cả hai: webhook để nhanh, `GET /events` mỗi giờ để chắc không sót.

### Các loại sự kiện

| type | Khi nào | `data` chứa |
|---|---|---|
| `order.created` | Vừa đặt đơn hoặc topup, ví đã bị trừ | `order` |
| `order.completed` | Đơn eSIM đã cấp đủ | `order` (có `esims`) |
| `order.failed` | Đơn eSIM không cấp được, chờ esim.vn xử lý | `order` |
| `order.cancelled` | Đơn bị huỷ | `order` |
| `order.refunded` | Có thêm tiền hoàn cho đơn (một phần hoặc toàn bộ) | `order` (xem `refundedVnd`) |
| `esim.ready` | Một eSIM đã có mã kích hoạt, giao được cho khách | `esim` |
| `esim.activated` | Khách đã kích hoạt / bắt đầu dùng eSIM | `esim` |
| `topup.completed` | Topup đã nạp | `order` |
| `topup.failed` | Topup không nạp được | `order` |
| `webhook.test` | Bạn bấm "Gửi thử" | `message` |

Sự kiện chỉ có cho đơn tạo sau thời điểm tài khoản được bật API, và gồm cả đơn đặt trong Cổng đối tác.

Đơn nhiều eSIM sẽ có nhiều `esim.ready` trước rồi mới tới `order.completed`. Nếu bạn chỉ cần biết khi nào giao được cả đơn, nghe `order.completed` là đủ.

### Thiết lập webhook

Trong Cổng đối tác → **Kết nối API** → tab **Webhook** → **Thêm webhook**. Chọn sự kiện sandbox hay sự kiện thật, nhập URL, chọn loại sự kiện (bỏ trống là nhận tất cả). Sau khi lưu bạn nhận **signing secret** dạng `whsec_...`, dùng để kiểm tra chữ ký.

Hoặc qua API (key nào tạo thì webhook thuộc môi trường của key đó):

```bash
curl https://api.esim.vn/api/v1/partner-api/webhooks \
  -H "Authorization: Bearer esk_live_..." \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://shop-cua-ban.vn/webhooks/esim", "events": ["order.completed", "esim.ready"] }'
```

Yêu cầu với URL:

- `https://`, cổng 443, tên miền công khai (không dùng IP, không dùng địa chỉ nội bộ).
- Trả mã `2xx` trong vòng **10 giây**. Nếu xử lý lâu, hãy lưu sự kiện vào hàng đợi rồi trả `200` ngay.
- Chuyển hướng (3xx) không được theo, tính là lỗi.

Mỗi tài khoản có tối đa 5 webhook cho mỗi môi trường.

### Nội dung một webhook

```
POST /webhooks/esim HTTP/1.1
Content-Type: application/json
User-Agent: esim.vn-webhooks/1.0
X-Esim-Event: order.completed
X-Esim-Event-Id: evt_8RkQ2mZ0xVb4N7cT1yW5sA3d
X-Esim-Delivery: 1842
X-Esim-Signature: t=1795923470,v1=5d1f0c8a3e...
```

```json
{
  "id": "evt_8RkQ2mZ0xVb4N7cT1yW5sA3d",
  "type": "order.completed",
  "mode": "live",
  "createdAt": "2026-11-29T03:39:30.114Z",
  "data": {
    "order": { "orderNumber": "PTN-...", "status": "completed", "esims": [ ... ] }
  }
}
```

### Kiểm tra chữ ký

Ai cũng có thể gửi request tới URL webhook của bạn, nên **luôn kiểm tra chữ ký** trước khi tin nội dung.

`X-Esim-Signature` có dạng `t=<unix giây>,v1=<hex>`, trong đó:

```
v1 = HMAC_SHA256(secret, t + "." + body)
```

`body` là **chuỗi thô** nhận được, chưa parse JSON. Parse rồi stringify lại sẽ ra chuỗi khác và chữ ký không khớp. Nên từ chối nếu `t` lệch quá 5 phút so với giờ máy chủ của bạn, để chặn kẻ gửi lại webhook cũ.

**Node.js (Express)**

```js
const crypto = require('crypto');
const express = require('express');
const app = express();

const SECRET = process.env.ESIM_WEBHOOK_SECRET; // whsec_...

app.post('/webhooks/esim', express.raw({ type: 'application/json' }), (req, res) => {
  const raw = req.body.toString('utf8');
  const header = req.get('X-Esim-Signature') || '';
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);

  const expected = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const ok =
    parts.v1 &&
    parts.v1.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected)) &&
    Math.abs(Date.now() / 1000 - t) < 300;
  if (!ok) return res.status(400).send('bad signature');

  const event = JSON.parse(raw);
  // Lưu event.id lại: nếu đã xử lý event này rồi thì bỏ qua.
  queue.push(event);
  res.sendStatus(200);
});
```

**PHP**

```php
<?php
$secret = getenv('ESIM_WEBHOOK_SECRET');
$raw = file_get_contents('php://input');
$header = $_SERVER['HTTP_X_ESIM_SIGNATURE'] ?? '';

$parts = [];
foreach (explode(',', $header) as $p) {
    [$k, $v] = array_pad(explode('=', $p, 2), 2, '');
    $parts[trim($k)] = trim($v);
}
$t = (int)($parts['t'] ?? 0);
$expected = hash_hmac('sha256', $t . '.' . $raw, $secret);

if (!hash_equals($expected, $parts['v1'] ?? '') || abs(time() - $t) > 300) {
    http_response_code(400);
    exit('bad signature');
}

$event = json_decode($raw, true);
// Đưa vào hàng đợi, kiểm tra trùng theo $event['id']
http_response_code(200);
echo 'ok';
```

**Python (Flask)**

```python
import hmac, hashlib, os, time
from flask import Flask, request, abort

app = Flask(__name__)
SECRET = os.environ["ESIM_WEBHOOK_SECRET"].encode()

@app.post("/webhooks/esim")
def esim_webhook():
    raw = request.get_data()  # bytes, chưa parse
    parts = dict(p.split("=", 1) for p in request.headers.get("X-Esim-Signature", "").split(",") if "=" in p)
    t = int(parts.get("t", 0))
    expected = hmac.new(SECRET, f"{t}.".encode() + raw, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, parts.get("v1", "")) or abs(time.time() - t) > 300:
        abort(400)
    event = request.get_json()
    # Xử lý, bỏ qua nếu event["id"] đã gặp
    return "ok", 200
```

### Thử lại và trùng lặp

- Webhook không nhận được `2xx` sẽ được gửi lại sau 1 phút, 5 phút, 30 phút, 2 giờ, 5 giờ, 10 giờ, 24 giờ: tổng 8 lần trong khoảng 42 giờ.
- Cùng một sự kiện có thể tới **hơn một lần** (ví dụ máy chủ của bạn nhận rồi nhưng trả lời chậm quá 10 giây). Dùng `id` của sự kiện để bỏ qua bản trùng.
- Thứ tự tới không được đảm bảo tuyệt đối. Khi cần trạng thái chính xác, gọi `GET /orders/{orderNumber}` thay vì dựa vào thứ tự webhook.
- Webhook lỗi 50 lần liên tiếp sẽ tự tắt (trong Cổng hiện lý do). Sửa máy chủ rồi bật lại; các sự kiện trong lúc tắt vẫn lấy được qua `GET /events`.
- Trong Cổng, tab Webhook → **Lịch sử** cho xem từng lần gửi (mã HTTP, lỗi, nội dung trả về) và **Gửi lại** bằng tay.

### Lệnh quản lý webhook qua API

| Lệnh | Việc |
|---|---|
| `GET /webhooks` | Danh sách |
| `POST /webhooks` | Tạo, response có `secret` |
| `GET /webhooks/{id}` | Một webhook |
| `PATCH /webhooks/{id}` | Sửa `url`, `events`, `description`, `isActive` |
| `DELETE /webhooks/{id}` | Xoá |
| `POST /webhooks/{id}/rotate-secret` | Đổi secret, secret cũ hết hiệu lực ngay |
| `POST /webhooks/{id}/test` | Gửi `webhook.test` ngay và trả kết quả |
| `GET /webhooks/{id}/deliveries` | Lịch sử gửi (`?status=failed` để lọc) |
| `POST /webhooks/{id}/deliveries/{deliveryId}/redeliver` | Gửi lại một lần |
| `GET /event-types` | Danh sách loại sự kiện |

### GET /events — hỏi định kỳ

Trả sự kiện **cũ trước, mới sau**. Lưu `nextCursor` của lần trước và truyền lại ở lần sau, bạn sẽ chỉ nhận cái mới.

```
GET /events?limit=100
GET /events?limit=100&cursor=YzoxNw
```

```json
{
  "data": [
    { "id": "evt_...", "type": "esim.ready", "mode": "live", "createdAt": "...", "data": { "esim": { } } }
  ],
  "hasMore": false,
  "nextCursor": "YzoxNw"
}
```

`nextCursor` vẫn có giá trị khi hết dữ liệu: lần sau gọi lại với nó. Có thể bắt đầu từ một sự kiện cụ thể bằng `after=evt_...`, và lọc `type=order.completed`. `GET /events/{id}` lấy một sự kiện. Sự kiện được giữ ít nhất 90 ngày.

---

## 11. Sandbox

Key `esk_test_...` chạy toàn bộ API trên sandbox:

- Bảng giá, giá đại lý, báo giá: **thật**, giống hệt key live.
- Đặt đơn, topup: **giả**. Không gọi nhà mạng, không trừ ví thật, không gửi email.
- Ví sandbox bắt đầu với 100.000.000 đ, trừ dần theo đơn sandbox.
- Sự kiện và webhook: **thật** (webhook phải tạo ở chế độ sandbox).
- eSIM giả có ICCID bắt đầu bằng `8999`, SM-DP+ `sandbox.esim.vn`. QR quét được nhưng điện thoại sẽ báo không cài được, đó là điều bình thường.

### Chọn kết quả bằng email khách

| `recipientEmail` | Kết quả |
|---|---|
| `fail@<bất kỳ>` | Đơn `failed`, không có eSIM. Thử `retry` sẽ thành công |
| `slow@<bất kỳ>` | Đơn `processing` 30 giây rồi mới `completed`. Dùng để thử luồng chờ webhook |
| Địa chỉ khác hoặc bỏ trống | Đơn `completed` ngay |

### Lệnh riêng của sandbox

| Lệnh | Việc |
|---|---|
| `POST /sandbox/esims/{iccid}/activate` | Giả lập khách kích hoạt: eSIM sang `active`, phát `esim.activated` |
| `POST /sandbox/reset` | Xoá mọi đơn, eSIM, sự kiện sandbox; ví sandbox về 100.000.000 đ |

Gói topup sandbox cố định: `SANDBOX-1GB-7D` (50.000 đ), `SANDBOX-3GB-15D` (120.000 đ), `SANDBOX-UNL-5D` (150.000 đ).

Gọi các lệnh `/sandbox/*` bằng key live sẽ nhận `403 sandbox_only`.

---

## 12. Bảng mã lỗi

| HTTP | code | Nghĩa | Xử lý |
|---|---|---|---|
| 400 | `bad_request` | Request bị từ chối vì lý do nghiệp vụ, đọc `message` | Sửa theo `message` |
| 400 | `order_rejected` | Có dòng không đặt được (gói ngừng bán, chưa có giá…) | Xem `details.items` |
| 400 | `order_not_cancellable` | Đơn đã cấp eSIM hoặc nhà mạng đã nhận | Dùng báo lỗi / yêu cầu hoàn tiền |
| 400 | `retry_not_available` | Đơn không có dòng nào gọi lại được | Liên hệ esim.vn |
| 400 | `topup_package_not_found` | Gói topup không có cho eSIM này | Lấy lại danh sách gói |
| 400 | `invalid_cursor` | `cursor` hoặc `after` không hợp lệ | Dùng đúng `nextCursor` nhận được |
| 400 | `invalid_date` | `from`/`to` sai định dạng | `YYYY-MM-DD` hoặc ISO 8601 |
| 400 | `invalid_idempotency_key` | Key dài quá 255 ký tự | |
| 401 | `missing_api_key` | Không gửi key | |
| 401 | `invalid_api_key` | Key sai hoặc không tồn tại | |
| 401 | `key_revoked` | Key đã bị thu hồi | Tạo key mới |
| 402 | `insufficient_balance` | Ví không đủ tiền | Nạp ví. `details` có `requiredVnd`, `balanceVnd` |
| 403 | `api_not_enabled` | Tài khoản chưa được bật API | Liên hệ esim.vn |
| 403 | `account_inactive` | Tài khoản đối tác đang tạm khoá | Liên hệ esim.vn |
| 403 | `ip_not_allowed` | Gọi từ IP không nằm trong danh sách của key | Sửa danh sách IP trong Cổng |
| 403 | `sandbox_only` | Lệnh chỉ dùng với key thử nghiệm | |
| 404 | `plan_not_found`, `order_not_found`, `esim_not_found`, `event_not_found`, `webhook_not_found`, `delivery_not_found`, `not_found` | Không tìm thấy, hoặc không thuộc tài khoản của bạn | |
| 409 | `duplicate_external_ref` | `externalRef` đã dùng. `details.orderNumber` là đơn cũ | Lấy đơn cũ thay vì đặt mới |
| 409 | `request_in_progress` | Cùng Idempotency-Key đang chạy | Đợi vài giây, gửi lại |
| 409 | `outcome_unknown` | Lần trước lỗi giữa chừng, chưa rõ đã tạo đơn chưa | Tra `GET /orders?externalRef=` |
| 409 | `esim_not_ready` | eSIM chưa có mã kích hoạt | Đợi `esim.ready` |
| 422 | `validation_failed` | Dữ liệu sai, `details` chỉ ra trường nào | |
| 422 | `idempotency_key_reused` | Cùng Idempotency-Key nhưng body khác | Mỗi đơn một key mới |
| 429 | `rate_limited` | Gọi quá nhanh | Đợi `Retry-After` giây |
| 503 | `service_unavailable` | Nhà mạng đang gián đoạn | Thử lại sau ít phút |
| 500 | `internal_error` | Lỗi phía esim.vn | Thử lại; nếu lặp lại, gửi `requestId` cho esim.vn |

Khi gặp `5xx` hoặc mất kết nối giữa chừng lúc đặt đơn: **đừng đặt lại ngay bằng key mới**. Gửi lại cùng `Idempotency-Key`, hoặc tra theo `externalRef` trước.

---

## 13. Câu hỏi thường gặp

**Gọi API từ JavaScript trên trình duyệt được không?**
Không. Trình duyệt sẽ chặn (CORS), và quan trọng hơn là key sẽ lộ cho bất kỳ ai mở mã nguồn trang. Gọi từ máy chủ của bạn.

**Khách trả tiền cho tôi, sao esim.vn lại trừ ví?**
Bạn là người mua sỉ từ esim.vn. Khách thanh toán cho bạn theo giá bạn đặt; esim.vn trừ ví của bạn theo giá đại lý. Chênh lệch là lợi nhuận của bạn.

**Nên lấy giá bán cho khách từ đâu?**
Tự quyết. `price.suggestedRetailVnd` là giá gợi ý, `price.listVnd` là giá esim.vn đang bán lẻ. Đừng bán thấp hơn `price.agentVnd`.

**Đặt đơn xong mà `esims` rỗng?**
Nhà mạng chưa trả eSIM. Đợi webhook `esim.ready` / `order.completed`, hoặc hỏi lại `GET /orders/{orderNumber}` mỗi 5–10 giây trong vài phút đầu.

**Đơn `failed` thì tiền đi đâu?**
Vẫn đang giữ cho đơn. Hệ thống tự gọi lại nhà mạng; bạn cũng có thể gọi `retry`. Nếu không cấp được, esim.vn hoàn tiền vào ví và bạn nhận `order.refunded`.

**Có cần lưu QR bên tôi không?**
Nên lưu `iccid` và `orderNumber`. QR, LPA lấy lại được bất cứ lúc nào qua `GET /esims/{iccid}`.

**Một khách mua 3 eSIM cho 3 người khác nhau?**
Một đơn 3 eSIM gửi chung một email. Nếu mỗi người cần nhận riêng, đặt 3 đơn, hoặc bỏ trống `recipientEmail` và tự gửi.

**Gói theo ngày (`isDayPass`) tính tiền thế nào?**
Truyền `days` khi đặt. Giá không phải lúc nào cũng là giá 1 ngày nhân số ngày, nên luôn hỏi `POST /quotes` trước.

**Tôi đổi hạng đối tác thì giá có đổi không?**
Có. Giá đại lý tính theo hạng hiện tại tại thời điểm đặt. Làm mới bảng giá sau khi đổi hạng.

**Đơn tạo trong Cổng đối tác có hiện trong API không?**
Có, với `source: "portal"`. Và có phát sự kiện như đơn qua API.

**Có thông báo khi ví sắp hết tiền không?**
Chưa có sự kiện riêng. Gọi `GET /balance` định kỳ và tự đặt ngưỡng cảnh báo.

---

## 14. Danh sách kiểm tra trước khi chạy thật

- [ ] Key lưu trong biến môi trường trên máy chủ, không nằm trong mã nguồn hay git.
- [ ] Key thật đã giới hạn IP máy chủ.
- [ ] Mỗi lần đặt đơn / topup có `Idempotency-Key` riêng và `externalRef` là mã đơn của bạn.
- [ ] Xử lý được đơn trả về `processing` (chưa có eSIM).
- [ ] Webhook kiểm tra chữ ký, trả `200` trong dưới 10 giây, bỏ qua sự kiện trùng theo `id`.
- [ ] Có đường dự phòng: gọi `GET /events` định kỳ phòng khi webhook bị lỡ.
- [ ] Bắt được `insufficient_balance` và báo cho người vận hành nạp ví, không hiện lỗi kỹ thuật cho khách.
- [ ] Gặp `5xx` / mất mạng khi đặt đơn thì gửi lại cùng `Idempotency-Key`, không đặt mới.
- [ ] Bảng giá được lưu và làm mới định kỳ, không gọi `/plans` mỗi lượt khách.
- [ ] QR chỉ hiện cho đúng khách đã mua.
- [ ] Đã chạy đủ các tình huống trên sandbox: đơn thường, `fail@`, `slow@`, topup, kích hoạt, webhook test.
- [ ] Đã tạo webhook ở chế độ **thật** (webhook sandbox không nhận sự kiện thật).

---

## Phụ lục A — Danh sách lệnh

| Lệnh | Mục |
|---|---|
| `GET /ping` | 5 |
| `GET /account` | 5 |
| `GET /balance` | 5 |
| `GET /wallet/transactions` | 5 |
| `GET /destinations` | 6 |
| `GET /plans` | 6 |
| `GET /plans/{idOrCode}` | 6 |
| `POST /quotes` | 6 |
| `POST /orders` | 7 |
| `GET /orders` | 7 |
| `GET /orders/{orderNumber}` | 7 |
| `POST /orders/{orderNumber}/retry` | 7 |
| `POST /orders/{orderNumber}/cancel` | 7 |
| `POST /orders/{orderNumber}/resend-email` | 7 |
| `GET /esims` | 8 |
| `GET /esims/{iccid}` | 8 |
| `GET /esims/{iccid}/qrcode` | 8 |
| `GET /esims/{iccid}/usage` | 8 |
| `POST /esims/{iccid}/resend-email` | 8 |
| `POST /esims/{iccid}/reports` | 8 |
| `GET /esims/{iccid}/topup-packages` | 9 |
| `POST /esims/{iccid}/topups` | 9 |
| `GET /events`, `GET /events/{id}`, `GET /event-types` | 10 |
| `GET/POST /webhooks`, `GET/PATCH/DELETE /webhooks/{id}` và các lệnh con | 10 |
| `POST /sandbox/reset`, `POST /sandbox/esims/{iccid}/activate` | 11 |

## Phụ lục B — Ví dụ đầy đủ bằng Node.js

```js
// npm i undici   (hoặc dùng fetch có sẵn từ Node 18)
const crypto = require('crypto');

const BASE = 'https://api.esim.vn/api/v1/partner-api';
const KEY = process.env.ESIM_API_KEY;

async function esim(method, path, body, { idempotencyKey } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.code = data?.error?.code;
    err.status = res.status;
    err.requestId = data?.requestId;
    throw err;
  }
  return data;
}

// Gọi khi khách đã thanh toán đơn webOrder bên bạn
async function fulfil(webOrder) {
  // Tạo idempotencyKey một lần và LƯU cùng đơn, để lần gửi lại dùng đúng key cũ
  webOrder.esimIdempotencyKey ||= crypto.randomUUID();
  try {
    const order = await esim(
      'POST',
      '/orders',
      {
        items: [{ planId: webOrder.planId, quantity: webOrder.quantity }],
        externalRef: webOrder.code,
        recipientEmail: webOrder.customerEmail
      },
      { idempotencyKey: webOrder.esimIdempotencyKey }
    );
    webOrder.esimOrderNumber = order.orderNumber;
    return order; // completed: giao luôn; processing: đợi webhook
  } catch (err) {
    if (err.code === 'insufficient_balance') {
      notifyOps('Ví esim.vn không đủ tiền'); // báo người vận hành nạp ví
    }
    if (err.code === 'duplicate_external_ref') {
      // Đơn đã có từ lần trước: lấy lại
      const { data } = await esim('GET', `/orders?externalRef=${encodeURIComponent(webOrder.code)}`);
      return data[0];
    }
    throw err;
  }
}
```

## Phụ lục C — Lịch sử thay đổi

| Ngày | Thay đổi |
|---|---|
| 29/11/2026 | Phiên bản 1 |
| 12/12/2026 | Thêm trường, không đổi trường cũ. **Gói**: `activationDeadline`, `appSupport` (TikTok iPhone/Android, ChatGPT), `topupKind`, `hotspotAllowance`, `stockAvailable`, `isCheapest`, mã nước `countryCode`, link cờ `flagUrl` đầy đủ; `GET /plans/{id}` có `dayPassPrices`. **eSIM**: `plan` đầy đủ (điểm đến, nhà mạng, tốc độ, KYC, hotspot…), `price`, `recipientEmail`, `device`, `phoneNumber`, `roaming`, `openReport`, `usage.updatedAt`; `GET /esims/{iccid}` có `topups[]`. **Đơn**: `refunds[]`, `provisioning`, `suggestedRetailTotalVnd`, `items[].plan`, `items[].provisioning` |

Thay đổi không làm hỏng tích hợp cũ (thêm trường, thêm loại sự kiện, thêm mã lỗi) có thể diễn ra bất cứ lúc nào, nên code của bạn hãy bỏ qua trường lạ thay vì báo lỗi. Thay đổi phá vỡ tương thích sẽ ra phiên bản mới (`/api/v2/...`) và được báo trước.
