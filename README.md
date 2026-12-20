# Trap Door Chess trên web (hướng dẫn cho người không rành kỹ thuật)

Thư mục này chứa mọi thứ để có một trang web public chơi và phân tích Trap Door Chess.
Bạn **không cần cài gì lên máy**. GitHub sẽ tự build và đăng trang web miễn phí.

## Cách đưa lên mạng (khoảng 10 phút)

1. Vào https://github.com và đăng ký/đăng nhập.
2. Bấm **New repository**, đặt tên (ví dụ `trapdoor-chess`), chọn **Public**, bấm **Create repository**.
3. Bấm **uploading an existing file**, kéo thả **toàn bộ nội dung của thư mục này**
   (nhớ cả thư mục ẩn `.github`; nếu máy không cho kéo thư mục ẩn, xem mục "Nếu không tải được `.github`" bên dưới),
   rồi bấm **Commit changes**.
4. Vào **Settings → Pages**, ở mục **Source** chọn **GitHub Actions**.
5. Vào tab **Actions**, chờ workflow "Build and publish Trap Door Chess" chạy xong (dấu tích xanh, khoảng 5-10 phút).
6. Link trang web hiện ở bước Deploy, thường là `https://<tên-bạn>.github.io/trapdoor-chess/`.

Lần đầu mở trang, trình duyệt tải khoảng 40 MB (mạng đánh giá NNUE) nên sẽ chờ một lúc. Lần sau nhanh hơn.

## Nếu không tải được `.github`
Trong repo trên GitHub bấm **Add file → Create new file**, gõ tên `.github/workflows/pages.yml`,
rồi dán nội dung file `pages.yml` trong thư mục này vào và commit.

## Nếu bước build báo đỏ
Mình chưa chạy được bản WebAssembly thật (môi trường của mình không cài được công cụ Emscripten),
nên bước build có thể cần chỉnh. Hãy mở bước bị đỏ trong tab Actions, sao chép đoạn lỗi và gửi lại cho mình.
Phần engine native và giao diện đã được kiểm thử đầy đủ (xem bên dưới).

## Giấy phép (quan trọng khi public)
Stockfish theo GPLv3. Trang web đã tự kèm mã nguồn đã sửa (`source/trapdoor.patch`) và file giấy phép
ở chân trang. Đừng gỡ chúng. Nếu bạn đổi mã, hãy cập nhật patch tương ứng.

## Cấu trúc
- `trapdoor.patch`: các thay đổi vào Stockfish 16 để chơi Trap Door Chess.
- `tools/build_wasm.sh`: biên dịch engine sang WebAssembly.
- `site/`: trang web (`index.html`, `app.js`, `coi-serviceworker.js`).
- `.github/workflows/pages.yml`: để GitHub tự build và đăng.

## Đã kiểm thử
- Patch áp được vào Stockfish 16 sạch và biên dịch bản native.
- Giao diện chạy trên trình duyệt headless với engine native qua cầu nối thử nghiệm: chơi với máy,
  phân tích nhiều nước, tải FEN, vòng ngoài rơi, kết thúc ván, màn hình điện thoại.
- Chưa kiểm thử: bản WebAssembly thật (đa luồng, tải mạng 40 MB trong wasm).
