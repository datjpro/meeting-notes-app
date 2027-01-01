# Sổ Họp AI (`meeting-notes-app`)

Ứng dụng desktop **Windows 11** (Tauri v2 + Rust + React/TypeScript/Tailwind) giúp ghi âm cuộc họp hoặc bài giảng **không cần bot vào phòng họp** (thu độc lập Micro và WASAPI Loopback), tự động bóc băng và tóm tắt qua **Gemini API**, xuất file **Markdown (`.md`)** cục bộ và tìm kiếm tiếng Việt không dấu bằng **SQLite FTS5**.

> **Định vị minh bạch:** Lưu trữ cục bộ, xử lý AI trên Cloud. Hãy xin phép người tham gia trước khi ghi âm, ưu tiên dùng tai nghe để hạn chế lọt tiếng loa, và dùng **Gemini API Paid Tier** cho cuộc họp công ty.

## Cấu trúc dự án

- `src-tauri/` — Core Engine Rust (Tauri v2):
  - `src/audio/`: WASAPI dual-stream (`mic.pcm` + `sys.pcm`, 16kHz Mono `i16` LE), bù clock drift bằng QPC (`pu64QPCPosition`), resampler chống aliasing `rubato`, hỗ trợ `System Default` & `Pinned Device`, Pause/Resume, VU meter và `flush`/`sync_data` mỗi 5 giây.
  - `src/pipeline/`: VAD cắt đoạn 10–30s gắn ID cố định, nén MP3 16kHz 32kbps bằng FFmpeg, Stage 1 bóc băng song song (tối đa 2 request) kèm ID Validator, khử lặp Echo Bleed (`>= 5 từ` và `>= 70%` trùng token), Stage 2 tóm tắt theo preset (`Họp kỹ thuật`, `Bài giảng`, `Phỏng vấn`), xuất Markdown (`Standard` hoặc `Obsidian Callout`) và xóa PCM gốc chỉ khi 100% chunk `completed`.
  - `src/db.rs`: SQLite + FTS5 (`sessions`, `chunks`, `sessions_fts`) với hàm `normalize_vi` thống nhất (`đ/Đ -> d`, bỏ dấu thanh).
  - `src/secrets.rs`: Lưu Gemini API Key duy nhất trong **Windows Credential Manager** (`keyring`).
- `src/` — Giao diện React + TypeScript + Tailwind CSS (1 cửa sổ WebView2 + System Tray).
- `spikes/spike1-recorder/` — CLI Rust độc lập kiểm chứng WASAPI & benchmark đo drift (`spike1_bench.py`).
- `spikes/spike2-ai-bench/` — Script Python benchmark pipeline AI, token/giờ và kiểm thử Echo Bleed / ID Validator.
- `docs/` — Tài liệu thiết kế đã khóa ([SPEC.md](docs/SPEC.md), [SPIKES.md](docs/SPIKES.md), [CONTRIBUTING.md](docs/CONTRIBUTING.md)).

## Yêu cầu môi trường (Windows 11)

- Rust toolchain (`cargo`, `rustfmt`, `clippy`)
- Node.js 20+ (`npm`)
- `ffmpeg` trong `PATH` (hoặc đặt `ffmpeg.exe` sidecar cạnh file thực thi)
- Python 3.11+ (`numpy`, `scipy`, `keyring`) nếu chạy benchmark Spike 1 / Spike 2

## Chạy ứng dụng

```powershell
# Cài dependencies frontend (chỉ cần chạy lần đầu)
npm install

# Khởi chạy ứng dụng desktop ở chế độ phát triển
npm run tauri dev

# Build bộ cài production
npm run tauri build
```

Sau khi mở app, vào mục **Cài đặt & API** để nhập **Gemini API Key** (lưu trong Windows Credential Manager), chọn thư mục Vault lưu `.md` và kiểm tra trạng thái FFmpeg.

## Kiểm tra nhanh (Lint & Test)

```powershell
# Frontend TypeScript + Vite build
npm run build

# Rust backend (Tauri v2)
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml

# Spike 1 recorder
cargo fmt --manifest-path spikes/spike1-recorder/Cargo.toml --check
cargo clippy --manifest-path spikes/spike1-recorder/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path spikes/spike1-recorder/Cargo.toml

# Spike 2 AI pipeline unit tests
python -m unittest discover -s spikes/spike2-ai-bench -v
```
