# Spike 1 — WASAPI Audio Engine & Clock Drift Benchmark

CLI Rust độc lập thu đồng thời 2 luồng WASAPI (`mic.pcm` và `sys.pcm`, định dạng `16 kHz`, Mono, signed 16-bit LE) với bù clock drift bằng QPC (`pu64QPCPosition`), tự reconnect khi đổi/rút thiết bị mặc định, và `flush()` + `sync_data()` mỗi 5 giây.

## Yêu cầu môi trường (Windows 11)
- Rust toolchain (`cargo`, `rustfmt`, `clippy`)
- Python 3.11+ với `numpy` và `scipy` (`pip install numpy scipy`)
- `ffmpeg` trong `PATH` (cho bài kiểm tra nghe lại sau `taskkill`)

## Build & Kiểm tra mã nguồn

```powershell
cd spikes/spike1-recorder
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release
```

## Cách chạy trực tiếp

```powershell
# Ghi không giới hạn thời gian (nhấn Ctrl+C để dừng sạch)
cargo run --release

# Tự dừng sau N giây (ví dụ 200 giây)
cargo run --release -- 200
```

Đầu ra tạo tại thư mục hiện hành: `mic.pcm` và `sys.pcm` (`16000 Hz`, 1 kênh, `s16le`).

## Kịch bản nghiệm thu (`docs/SPIKES.md`)

### 1. Smoke test 3 phút (loa ngoài)
```powershell
# Terminal 1 (bật trước)
cd spikes/spike1-recorder
cargo run --release -- 200

# Terminal 2 (đợi 2-3 giây rồi bật)
cd spikes/spike1-recorder
python spike1_bench.py emit --count 4 --interval 50

# Sau khi kết thúc
python spike1_bench.py measure --count 4
```
*Qua vòng sơ loại:* Dò đủ `4/4` beep ở cả `sys.pcm` và `mic.pcm`, log `[mic] DONE` báo `gaps=0`.

### 2. Bài test chính — Đo drift 60 phút (loa ngoài, máy im lặng giữa các mốc)
```powershell
# Terminal 1 (chạy 61 phút)
cd spikes/spike1-recorder
cargo run --release -- 3660

# Terminal 2 (đợi 2-3 giây rồi bật — 7 beep mỗi 10 phút)
cd spikes/spike1-recorder
python spike1_bench.py emit --count 7 --interval 600

# Đo drift bằng bộ lọc khớp oaconvolve
python spike1_bench.py measure --count 7
```
*Tiêu chí PASS:* Dò đủ `7/7` beep ở cả 2 file, `Max |drift| < 20.0 ms`, `[mic]` có `gaps=0`.

### 3. Bài test Hot-swap & Ép tắt (`taskkill`)
```powershell
# Terminal 1: đeo tai nghe, bật âm thanh + nói mic
cd spikes/spike1-recorder
cargo run --release
# -> Rút tai nghe -> đợi 20-30s -> cắm lại tai nghe -> xác nhận log Reconnected (#1), (#2)
# -> Ghi tiếp ít nhất 15 giây

# Terminal 2: ép tắt đột ngột
taskkill /F /IM spike1-recorder.exe

# Ghép 2 file PCM để kiểm tra âm thanh phát liền mạch
cd spikes/spike1-recorder
ffmpeg -f s16le -ar 16000 -ac 1 -i sys.pcm -f s16le -ar 16000 -ac 1 -i mic.pcm -filter_complex amix=inputs=2 check.wav
```
*Tiêu chí PASS:* Không crash khi rút/cắm tai nghe; sau `taskkill`, `check.wav` phát được liền mạch tới sát lúc kill (mất tối đa 5 giây cuối).
