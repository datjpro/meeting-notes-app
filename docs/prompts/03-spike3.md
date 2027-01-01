# Prompt — Spike 3: Tauri v2 MVP

Chỉ bắt đầu khi có `docs/results/spike2.md` ghi PASS.
Đọc toàn bộ `AGENTS.md` và `docs/`.

## Trước khi code
Đưa kế hoạch và chờ tôi duyệt. Nêu cách xử lý Pause/Resume với đồng bộ QPC (SPEC chưa định nghĩa), và pipeline Python của Spike 2 sẽ chuyển sang Rust hay chạy sidecar.

## Thứ tự, mỗi bước một PR, xong thì dừng chờ duyệt
1. Khung Tauri v2 + React + TS, 1 cửa sổ, System Tray.
2. Audio Engine: chọn thiết bị, Start/Pause/Stop, VU meter.
3. SQLite (`sessions`, `chunks`, `sessions_fts`) + `normalize_vi` có unit test.
4. AI Pipeline + `keyring` + Retry từng chunk.
5. Xuất `.md`, xem và tìm kiếm.
