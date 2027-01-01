# SPIKES.md — Kế hoạch kiểm chứng & Tiêu chí nghiệm thu (Pass/Fail)

Dự án chạy theo 3 Spike tuần tự. Chỉ chuyển sang Spike tiếp theo khi toàn bộ tiêu chí PASS của Spike trước đã đạt.

---

## Spike 1: Kiểm chứng Audio Engine & Đo Clock Drift
**Thư mục:** `spikes/spike1-recorder/` (Rust CLI độc lập + `spike1_bench.py`)

### Yêu cầu kỹ thuật bắt buộc trong code
- Ghi đồng thời `mic.pcm` và `sys.pcm` (`16kHz`, Mono, `i16` LE).
- Đồng bộ QPC (`pu64QPCPosition`, 100ns) với `Resampler` giữ buffer mẫu thừa và `pos`.
- Căn thẳng packet đầu (`aligned = false -> true`) không tính là gap.
- Luôn clamp `rate_adjust` cho cả drift dương và âm.
- `flush()` + `sync_data()` mỗi 5s nằm ở **đầu vòng lặp trong** (trước `packet_len == 0`).
- Bỏ qua QPC khi gặp `TIMESTAMP_ERROR`; đẩy `num_frames` mẫu `0.0` qua resampler khi gặp `SILENT`.
- Log chẩn đoán mỗi 60 giây: `t_sec`, `drift` (mẫu & ms), `rate_adjust`, `gaps`.
- Chèn số `0` đủ tới `now_qpc_100ns()` khi Stop.
- Reconnect ở vòng lặp ngoài khi thiết bị bị rút/đổi default; dùng `Atomic` thay cho `Barrier`.

### Kịch bản chạy test (Windows 11)

**1. Smoke test 3 phút (chạy trước để kiểm tra pipeline):**
```powershell
# Terminal 1 (bật trước)
cargo run --release -- 200

# Terminal 2 (đợi 2-3 giây rồi bật)
python spike1_bench.py emit --count 4 --interval 50

# Sau khi kết thúc
python spike1_bench.py measure --count 4
```
*Điều kiện qua vòng sơ loại:* Dò đủ 4 beep trên cả `sys.pcm` & `mic.pcm`, log `[mic] DONE` báo `gaps=0`.

**2. Bài test chính — Đo drift 60 phút (loa ngoài, máy im lặng giữa các mốc):**
```powershell
# Terminal 1 (chạy 61 phút)
cargo run --release -- 3660

# Terminal 2 (đợi 2-3 giây rồi bật — 7 beep mỗi 10 phút)
python spike1_bench.py emit --count 7 --interval 600

# Đo bằng bộ lọc khớp oaconvolve (độ chính xác < 0.2ms)
python spike1_bench.py measure --count 7
```
*Tiêu chí PASS:*
- Dò đủ `7` beep ở cả 2 file.
- `Max |drift|` nhỏ hơn **20.0 ms** xuyên suốt 60 phút.
- Luồng `[mic]` có **`gaps=0`**.

**3. Bài test Hot-swap & Ép tắt (`taskkill`):**
```powershell
# Terminal 1: chạy ghi không giới hạn thời gian (đeo tai nghe, mở âm thanh + nói mic)
cargo run --release
# -> Rút tai nghe -> đợi 20-30s -> cắm lại tai nghe -> xác nhận log Reconnected (#1), (#2)
# -> Ghi tiếp thêm ít nhất 15 giây

# Terminal 2: ép tắt đột ngột
taskkill /F /IM spike1-recorder.exe

# Kiểm tra dữ liệu đã flush xuống đĩa còn đọc/nghe được
ffmpeg -f s16le -ar 16000 -ac 1 -i sys.pcm -f s16le -ar 16000 -ac 1 -i mic.pcm -filter_complex amix=inputs=2 check.wav
```
*Tiêu chí PASS:* Không crash khi rút/cắm tai nghe; sau `taskkill`, `check.wav` phát được liền mạch tới sát thời điểm kill (mất tối đa 5 giây cuối).

---

## Spike 2: Nâng cấp `rubato` & Benchmark AI Pipeline
**Thư mục:** `spikes/spike2-ai-bench/`

### Đầu việc
1. Thay `Resampler` nội suy tuyến tính ở Spike 1 bằng crate **`rubato`** hỗ trợ thay đổi tỷ lệ resample động (chống aliasing cho giọng nói thật). Chạy lại Smoke test 3 phút xác nhận không phá hỏng đồng bộ drift.
2. Thu 1 bản ghi thật dài **15–30 phút** (tiếng Việt pha thuật ngữ kỹ thuật tiếng Anh, có các đoạn im lặng và vài câu ngắn như "ok", "đúng rồi").
3. Viết script chạy pipeline:
   - Silero VAD cắt đoạn thoại 10–30s gắn ID (`mic_001`, `sys_001`, ...).
   - FFmpeg nén sang MP3 Mono 16kHz 32kbps.
   - Gửi batch 10–15 phút tới Gemini API (Flash) với Structured JSON Output `[{ id, text }]`.
   - Kiểm tra thuật toán khử lặp Echo Bleed (>= 70% overlap, chỉ áp dụng cho câu >= 5 từ).
   - Chạy Stage 2 (Text-only) tóm tắt và xuất `.md`.

### Tiêu chí PASS
- Tỷ lệ model ghép nhầm/thiếu/lệch ID = **0%** (hoặc phát hiện & retry sạch qua validator).
- Thuật ngữ tiếng Anh trong câu tiếng Việt nhận diện chính xác.
- Không xóa nhầm các câu phản hồi ngắn dưới 5 từ.
- Ghi nhận được **chi phí token thực tế / 1 giờ họp** để chốt cấu hình batch size.

---

## Spike 3: Đóng gói Tauri v2 MVP
**Thư mục:** gốc dự án (`src-tauri/`, `src/`)

### Đầu việc
1. Khởi tạo Tauri v2 (React + TS + Tailwind), 1 cửa sổ chính + System Tray Icon.
2. Tích hợp Audio Engine (có chọn `System Default` vs `Pinned Device`, Pause/Resume, VU meter).
3. Tích hợp SQLite (`sessions`, `chunks`, `sessions_fts` + hàm `normalize_vi` cho cả index và query).
4. Tích hợp `keyring` lưu Gemini API Key trong Windows Credential Manager.
5. Hoàn thiện luồng end-to-end: `Ghi âm -> Xử lý -> Xuất .md -> Xem/Tìm kiếm -> Retry riêng chunk lỗi -> Xóa PCM khi 100% chunk completed`.

### Tiêu chí PASS
- Chạy hết 1 phiên họp thật và xuất được file `.md` (cả chế độ Standard và Obsidian Callout).
- Ngắt mạng giả lập giữa chừng -> chunk lỗi chuyển `failed` -> bật mạng bấm Retry chỉ gọi lại đúng chunk hỏng -> hoàn tất và tự xóa PCM.
- Tìm kiếm từ khóa không dấu có chữ `d` khớp đúng các bản ghi chứa chữ `đ` (ví dụ tìm `"du an"` ra `"Dự án"`).
- Đo và ghi lại mức RAM WebView2 thực tế khi chạy nền.