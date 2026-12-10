# 🎮 BotTrau - MC Bot Control

## ⬇️ Tải toàn bộ về (1 Click)

[![Tải BotTrau Full ZIP](https://img.shields.io/badge/DOWNLOAD-bottrau.zip_(Full)-22c55e?style=for-the-badge&logo=github)](https://github.com/hanhdevsgu/bottrau/releases/latest/download/bottrau.zip)

- **Tải trọn bộ (ZIP gồm `BotLauncher.exe` + full code):** https://github.com/hanhdevsgu/bottrau/releases/latest/download/bottrau.zip
- **Tải riêng `BotLauncher.exe` (chạy không cần cài Python):** https://github.com/hanhdevsgu/bottrau/releases/latest/download/BotLauncher.exe
- **Trang Release:** https://github.com/hanhdevsgu/bottrau/releases/latest

---

## 🚀 Cách chạy nhanh

1. Giải nén `bottrau.zip`.
2. Mở Terminal / CMD trong thư mục vừa giải nén và cài package Node (chỉ cần chạy lần đầu nếu chưa có `node_modules`):
   ```bash
   npm install
   ```
3. Bấm đúp **`BotLauncher.exe`** để chạy (đã tích hợp sẵn Python 3.12 + Tkinter + `requests` + `websocket-client`, không cần cài Python hay cấu hình `PATH` trên VPS).

---

## ✨ Tính năng chính

- **⚡ Auto Command (lặp vô hạn + persist khi Reconnect):** Nhập lệnh kèm chu kỳ giây ngay trên UI (vd: `/home 1 8` → cứ mỗi 8s tự gửi `/home 1` lặp vô hạn), tick bật để tự chạy lại sau mỗi lần Disconnect/Reconnect.
- **💀 Death 100% hồi sinh bằng tay:** Chặn hoàn toàn gói tin tự hồi sinh ở tầng protocol; bot chết sẽ dừng mọi thao tác tự động và chờ bấm nút `🔄 RESPAWN` thủ công trên UI.
- **🩸 Ngưỡng chết:** Khi máu tụt xuống `≤` ngưỡng đã đặt trong server, bot lập tức ngắt kết nối, dừng bot, kill đúng tiến trình `node.exe` của session đó và không tự vào lại server.
- **🥩 Auto Ăn thịt (quét đủ 36 ô — giữ đầy thanh thịt `20/20`):** Ăn ngay khi thanh thịt tụt dưới `20`, quét cả hotbar (`36..44`) và balo (`9..35`), tự kéo từ balo xuống ăn tiếp (ưu tiên thịt chín, loại trừ cá nóc / thịt thối, và tự bảo vệ thịt không bị vứt nhầm).
- **🚶 Auto Đi hướng trống thoáng (mượt như người, không tụt thanh thịt):** Tự quét 4 hướng để tìm hành lang thoáng dài nhất (vd: ngay sau khi `/home` quay mặt vào rương sẽ xoay mượt 1 lần sang hành lang thoáng rồi đi thẳng êm, không lắc đầu qua lại, không sprint/jump nên không hao thanh đói, và tự bật lại sau reconnect).
