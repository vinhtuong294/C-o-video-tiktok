# TikTok Scraper API

Microservice Node.js/Express dùng Puppeteer để lấy thông tin video TikTok và ảnh sản phẩm TikTok Shop.

## Chạy local

```powershell
npm ci
$env:PORT = "3000"
$env:API_KEY = "<long-random-value>"
$env:ALLOW_PRIVATE_NETWORK_WITHOUT_API_KEY = "false"
$env:TIKTOK_PROXY_HOST = "<proxy-host>"
$env:TIKTOK_PROXY_PORT = "<proxy-port>"
$env:TIKTOK_PROXY_USERNAME = "<proxy-username>"
$env:TIKTOK_PROXY_PASSWORD = "<proxy-password>"
npm start
```

Khi chạy local, ứng dụng vẫn đọc `cookies.json` nếu file tồn tại. File này đã được loại khỏi Git và Docker image.

## Deploy Render bằng Docker

1. Tạo GitHub repository ở chế độ **Private** rồi push mã nguồn. Không commit `cookies.json`, `.env`, proxy credential, hoặc secret nào khác.
2. Trong Render, tạo **New → Web Service**, kết nối private repository và chọn runtime **Docker**.
3. Thêm environment variable `PORT=3000` để service bind đúng internal port 3000; ứng dụng đã bind trên `0.0.0.0`.
4. Dùng gói có ít nhất 512 MB RAM; 1 GB sẽ ổn định hơn cho Chromium.
5. Thêm secret environment variables:
   - `PORT=3000`
   - `API_KEY`
   - `TIKTOK_PROXY_HOST`
   - `TIKTOK_PROXY_PORT`
   - `TIKTOK_PROXY_USERNAME`
   - `TIKTOK_PROXY_PASSWORD`
   - `TIKTOK_COOKIES_B64`: nội dung base64 của `cookies.json`
6. Start command để mặc định; Dockerfile đã chạy `npm start`.
7. Health check path: `/healthz`.

Tạo giá trị cookie base64 trên PowerShell:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes(".\cookies.json"))
```

## API

```text
GET /api/video?username=<username>&videoId=<video-id>
GET /api/shop?productId=<product-id>
GET /api/channel?username=<username>
GET /api/channel/history?username=<username>&videoId=<video-id>
POST /api/captcha/abandon
```

Mỗi lần gọi `/api/channel`, view/like/comment/share count của từng video được lưu tự động
vào một snapshot có timestamp (`TIKTOK_CHANNEL_HISTORY_DIR`, mặc định cạnh `cookies.json`).
Response trả kèm `viewCountDelta`, `likeCountDelta`... so với lần cào gần nhất; gọi
`/api/channel/history` để lấy toàn bộ dãy snapshot đã lưu của một video (tối đa
`TIKTOK_CHANNEL_HISTORY_MAX_ENTRIES` bản ghi, mặc định 500) và tự vẽ biểu đồ tăng trưởng.

### Lưu lịch sử vào Postgres (tùy chọn)

Mặc định history nằm ở file JSON, mỗi kênh một file, ghi lại toàn bộ file mỗi
lần cào. Đủ dùng cho một container có volume, nhưng không chia sẻ được giữa hai
container và ORCAS không query thẳng được.

Đặt `TIKTOK_HISTORY_DATABASE_URL` trỏ tới một Postgres có quyền ghi để đổi sang
bảng `tiktok_channel_snapshots`. Schema ở [db/channel-history.sql](db/channel-history.sql),
service tự apply lúc dùng lần đầu; nếu role không có quyền tạo bảng thì apply
tay bằng `psql "$TIKTOK_HISTORY_DATABASE_URL" -f db/channel-history.sql` — DDL
idempotent nên chạy lại vô hại. Không set biến này thì mọi thứ y như cũ.

Lưu ý đây là kết nối **khác** với `TIKTOK_CHANNEL_SOURCE_DATABASE_URL` (chỉ đọc
danh sách kênh của ORCAS). Ghi history cần bảng mới và quyền ghi, phải thống
nhất với bên ORCAS trước khi bật.

### Tự cào định kỳ (tùy chọn)

Đặt `TIKTOK_CHANNEL_SCHEDULER_ENABLED=true` và `TIKTOK_CHANNEL_SOURCE_DATABASE_URL` (kết
nối read-only tới Postgres của ORCAS VIDEO) để service tự lặp qua toàn bộ kênh
`active=true` trong bảng `trending_channels` và tự gọi `/api/channel` cho từng kênh theo
chu kỳ (`TIKTOK_CHANNEL_SCHEDULER_INTERVAL_MS`, mặc định 15 phút), có delay ngẫu nhiên
giữa các kênh để tránh dồn tải lên proxy/TikTok. Xem trạng thái tại
`GET /api/channel-scheduler/status`, kích hoạt chạy ngay bằng `POST /api/channel-scheduler/run`.

Scheduler bỏ qua kênh nào vừa được cào trong vòng
`TIKTOK_CHANNEL_MIN_RESCRAPE_MS` (mặc định 80% của chu kỳ chạy), dựa trên mốc
thời gian cào gần nhất lưu trong `channel-history`. Nhờ vậy bật đồng thời hai
scheduler không còn làm tần suất cào gấp đôi — và cơ chế này chặn được trùng lặp
từ **mọi** nguồn gọi, không riêng ORCAS. Đặt `0` để tắt. Số kênh bị bỏ qua vì
lý do này hiển thị ở `lastSkippedRecent` trong
`GET /api/channel-scheduler/status`.

**Lưu ý quan trọng:** ORCAS VIDEO đã có sẵn một scheduler nội bộ riêng
(`TRENDING_BOT_ENABLED`, mặc định bật khi chạy qua Docker Compose) tự gọi vào
`/api/channel` của chính service này mỗi `TRENDING_BOT_INTERVAL_SECONDS` (mặc định 900s).
Bật đồng thời cả hai scheduler nghĩa là mỗi kênh sẽ bị cào **gấp đôi tần suất**, tốn gấp
đôi lưu lượng proxy và tăng rủi ro bị TikTok chặn/captcha. Nếu không có nhu cầu chạy dự
phòng độc lập với ORCAS, chỉ nên bật một trong hai.

Ví dụ:

```powershell
$headers = @{ "X-API-Key" = "<api-key>" }
Invoke-RestMethod "https://<service>.onrender.com/api/video?username=jennifer.lynn.sal&videoId=7659674886201281805" -Headers $headers
Invoke-RestMethod "https://<service>.onrender.com/api/shop?productId=1732479416426860940" -Headers $headers
```

Khi xử lý nhiều mục, backend có thể gọi đồng thời với `Promise.all`, nhưng nên giới hạn concurrency để tránh quá tải Chromium hoặc bị TikTok rate-limit:

```js
const results = await Promise.all(
  items.map((item) => fetch(item.url).then((response) => response.json())),
);
```

## Tự phục hồi khi service down

Service tự đứng dậy ở hai tầng. Tầng trong process xử lý trường hợp hay gặp
nhất — Chromium chết nhưng Node vẫn sống:

- `browser-supervisor.js` giữ instance Chromium duy nhất. Nó lắng nghe sự kiện
  `disconnected` **và** kiểm tra `isConnected()` ở mỗi lần đọc, nên một handle
  đã chết không bao giờ bị coi là sẵn sàng. Request kế tiếp launch lại; nếu
  launch fail thì lùi theo cấp số nhân giữa `TIKTOK_BROWSER_RETRY_MIN_MS` và
  `TIKTOK_BROWSER_RETRY_MAX_MS`. Crash không bị tính là launch fail nên không
  phải chờ cooldown. Cookie được nạp lại sau mỗi lần launch.
- Heartbeat mỗi `TIKTOK_BROWSER_HEARTBEAT_MS` chạy việc phục hồi đó kể cả khi
  không có traffic, và giải phóng CAPTCHA hold đã quá hạn.
- `TIKTOK_MAX_CONCURRENT_PAGES` chặn số tab Chromium mở cùng lúc. Request xếp
  hàng chờ slot và bỏ cuộc với `PAGE_LIMIT_TIMEOUT` thay vì mở tab tới khi
  Chromium bị OOM-kill. Trang CAPTCHA đang giữ có thể chiếm thêm một tab.
- `/healthz` trả 503 khi Chromium không kết nối. Trước đây nó chỉ kiểm tra biến
  handle còn khác null, nên báo 200 xuyên suốt một sự cố toàn phần.
- `SIGTERM`/`SIGINT` dừng scheduler, đóng server, đóng browser rồi thoát;
  `uncaughtException`/`unhandledRejection` thoát với mã 1 để supervisor khởi
  động lại thay vì chạy tiếp trong trạng thái không xác định.

Tầng ngoài process lo phần restart thật sự: `Dockerfile` exec thẳng `node`
(npm không forward SIGTERM) và khai báo `HEALTHCHECK`; `docker-compose.yml` đặt
`restart: unless-stopped`; `render.yaml` khai báo `healthCheckPath: /healthz`.

### CAPTCHA không còn khoá cứng service

Khi trang CAPTCHA đang giữ bị đóng hoặc Chromium crash, session trước đây rơi
vào trạng thái `error` mà **không endpoint nào xoá được** —
`POST /api/captcha/complete` trả 409 và không bao giờ chạy tới bước clear — nên
`captchaDetected` kẹt `true` và mọi route TikTok fail closed cho tới khi
redeploy. Giờ hold được giải phóng và lần scrape sau sẽ phát hiện lại challenge
mới. Ngoài ra:

- `POST /api/captcha/abandon` cho operator bỏ hold thủ công bất cứ lúc nào.
- `TIKTOK_CAPTCHA_MAX_HOLD_MS` (mặc định 0 = tắt) tự giải phóng hold không ai
  giải sau khoảng thời gian đặt ra.

### Auth fail-closed

Service **từ chối khởi động** nếu thiếu `API_KEY`: nó log lý do rồi thoát với
exit code 1. Trước đây middleware mở đầu bằng `if (!API_KEY) return next()`,
nghĩa là quên set biến này là mở toàn bộ `/api` ra Internet mà không có tín
hiệu nào. Muốn chạy local không key thì đặt `ALLOW_UNAUTHENTICATED=true` một
cách có chủ đích.

Ngay cả khi bước kiểm tra lúc boot bị bỏ qua, middleware vẫn trả
`503 API_KEY_NOT_CONFIGURED` cho mọi route `/api` thay vì cho đi. `/healthz`
không cần key nên health check của PaaS vẫn hoạt động bình thường.

## Bảo mật và bảo trì

Cookie TikTok và proxy credential là thông tin phiên đăng nhập/định danh nhạy cảm. Nếu đã từng chia sẻ hoặc commit các giá trị hiện tại, hãy thu hồi/đổi chúng trước khi deploy. Khi cookie hết hạn, tạo lại `cookies.json`, cập nhật secret `TIKTOK_COOKIES_B64` trên PaaS và redeploy; không cần commit cookie vào GitHub.

## Xác minh CAPTCHA ngay trong ORCAS

Scraper không tự giải CAPTCHA. Khi TikTok yêu cầu xác minh, scraper giữ nguyên
trang Puppeteer đang dùng proxy/cookie hiện tại và trả `CAPTCHA_DETECTED`. ORCAS
hiện ảnh chụp của chính trang đó cho tài khoản admin; đường kéo của người vận
hành được chuyển vào cùng phiên trình duyệt. Sau khi TikTok chấp nhận, cookie
được ghi vào `TIKTOK_COOKIES_PATH`, mạch ngắt CAPTCHA được xóa và hàng đợi ảnh
tiếp tục theo batch.

Thư mục chứa `TIKTOK_COOKIES_PATH` phải được mount read/write vào container.
Các endpoint `/api/captcha/*` chỉ nên được gọi qua backend ORCAS nội bộ và phải
được bảo vệ bằng `API_KEY` khi scraper có thể truy cập từ mạng khác.
