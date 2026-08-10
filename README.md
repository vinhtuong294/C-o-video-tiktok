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
```

Mỗi lần gọi `/api/channel`, view/like/comment/share count của từng video được lưu tự động
vào một snapshot có timestamp (`TIKTOK_CHANNEL_HISTORY_DIR`, mặc định cạnh `cookies.json`).
Response trả kèm `viewCountDelta`, `likeCountDelta`... so với lần cào gần nhất; gọi
`/api/channel/history` để lấy toàn bộ dãy snapshot đã lưu của một video (tối đa
`TIKTOK_CHANNEL_HISTORY_MAX_ENTRIES` bản ghi, mặc định 500) và tự vẽ biểu đồ tăng trưởng.

### Tự cào định kỳ (tùy chọn)

Đặt `TIKTOK_CHANNEL_SCHEDULER_ENABLED=true` và `TIKTOK_CHANNEL_SOURCE_DATABASE_URL` (kết
nối read-only tới Postgres của ORCAS VIDEO) để service tự lặp qua toàn bộ kênh
`active=true` trong bảng `trending_channels` và tự gọi `/api/channel` cho từng kênh theo
chu kỳ (`TIKTOK_CHANNEL_SCHEDULER_INTERVAL_MS`, mặc định 15 phút), có delay ngẫu nhiên
giữa các kênh để tránh dồn tải lên proxy/TikTok. Xem trạng thái tại
`GET /api/channel-scheduler/status`, kích hoạt chạy ngay bằng `POST /api/channel-scheduler/run`.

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
const results = await Promise.all(items.map(item => fetch(item.url).then(response => response.json())));
```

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
