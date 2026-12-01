# BuffView Shop

Web bán dịch vụ tăng tương tác Facebook / TikTok — bản thật có máy chủ công khai.

- Khách mở link web, xem bảng giá, đặt hàng → đơn **tự động đẩy sang SMMwiz** (reseller API).
- Đơn, bảng giá và cài đặt lưu trên MantleDB (máy chủ gọi, không lộ ra trình duyệt khách).
- Admin đăng nhập bằng mật khẩu tự tạo ở lần mở đầu tiên; đổi giá, nối dịch vụ, xem đơn, dán API key SMMwiz trong khu vực Admin.

## Chạy local

```bash
npm install
node server.js   # http://localhost:3000
```

## Deploy Render (Free)

- New → Web Service → nối repo này
- Runtime: Node — Build command: `npm install` — Start command: `node server.js`
- Không cần biến môi trường. Dịch vụ Free sẽ ngủ khi không có lượt truy cập, lần mở đầu sau khi ngủ hơi chậm (~30–60 giây).

## API chính

- `GET /api/services` — bảng giá công khai
- `POST /api/orders` — đặt đơn (tự đẩy SMMwiz khi đã cấu hình key)
- `GET /api/orders/:code` — tra cứu đơn
- `POST /api/admin/setup` / `POST /api/admin/login` — Admin
