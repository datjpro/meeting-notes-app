# SPEC v3 — Ứng dụng Ghi âm Cuộc họp & Xuất Markdown bằng AI

> **Định vị minh bạch:** Lưu trữ cục bộ, xử lý AI trên Cloud.
> Ứng dụng phải hiển thị nhắc nhở người dùng xin phép người tham gia trước khi ghi âm, khuyến nghị dùng tai nghe (giảm lọt tiếng loa ở MVP), và lưu ý dùng **Gemini API Paid Tier** cho cuộc họp công ty để dữ liệu không bị dùng huấn luyện mô hình.

---

## 1. Kiến trúc tổng thể

```text
┌────────────────────────────────────────────────────────────────────┐
│                   UI Layer (React + TS + Tailwind)                 │
│     [1 Cửa sổ chính: Ghi / Xem / Tìm kiếm]  +  [System Tray Icon]  │
└───────────────────────────────┬────────────────────────────────────┘
                                │ Tauri v2 IPC
┌───────────────────────────────▼────────────────────────────────────┐
│                      Core Engine (Rust / Tauri)                    │
│  ┌──────────────────────────┐     ┌─────────────────────────────┐  │
│  │ Audio Capture (WASAPI)   │     │   Post-Processing Pipeline  │  │
│  │ • mic.pcm (eCapture)     │────►│ • Silero VAD (10-30s + ID)  │  │
│  │ • sys.pcm (Loopback)     │     │ • FFmpeg Sidecar -> MP3     │  │
│  │ • QPC Drift + Hot-swap   │     │ • Batch 10-15p (max 2-3req) │  │
│  └──────────────────────────┘     └──────────────┬──────────────┘  │
└──────────────────────────────────────────────────┼─────────────────┘
                                                   │
                 ┌─────────────────────────────────┴────────────────┐
                 ▼                                                  ▼
┌─────────────────────────────────┐              ┌─────────────────────────────┐
│     Cloud AI (Gemini API)       │              │       Local Storage         │
│ • Stage 1: Transcribe by ID     │              │ • SQLite (sessions/chunks)  │
│ • Stage 2: Text-only Summarize  │─────────────►│ • FTS5 (đ -> d normalized)  │
│ • Delete uploaded temp files    │              │ • Vault Folder (.md files)  │
└─────────────────────────────────┘              └─────────────────────────────┘
```

---

## 2. Tech Stack

| Thành phần | Công nghệ | Ghi chú triển khai |
| :--- | :--- | :--- |
| **Desktop Shell** | Tauri v2 (Rust) | 1 cửa sổ WebView2 + System Tray (chấm đỏ khi ghi, chuột phải Pause/Stop). Mức RAM đo thực tế ở Spike 3. |
| **Frontend** | React + TypeScript + Tailwind CSS | Xem trước `.md`, tìm kiếm full-text, chọn thiết bị, theo dõi tiến độ từng chunk & nút Retry. |
| **Thu âm (Windows)** | `windows` crate (`0.58+`) | Gọi trực tiếp WASAPI (`IMMDeviceEnumerator`, `IAudioClient`, `IAudioCaptureClient`) để lấy `pu64QPCPosition`. |
| **Resampling** | `rubato` (Rust) | Chống aliasing khi đổi 48kHz -> 16kHz và hỗ trợ chỉnh tỷ lệ động (`rate_adjust`). *(Spike 1 tạm dùng nội suy tuyến tính).* |
| **VAD & Nén Audio** | Silero VAD (ONNX/Rust) + FFmpeg Sidecar | Cắt khoảng lặng, chia đoạn thoại 10–30s, đóng gói **MP3 Mono 16kHz 32kbps** (~14MB/giờ). |
| **AI Inference** | Gemini API (dòng Flash) | Upload qua Gemini Files API (nếu > 20MB), xóa file trên cloud ngay sau khi nhận kết quả. |
| **Database** | SQLite + FTS5 | Lưu metadata phiên, trạng thái từng chunk để Retry một phần, và chỉ mục tìm kiếm không dấu. |
| **Secrets** | `keyring` crate | Lưu Gemini API Key duy nhất trong **Windows Credential Manager**. |

---

## 3. Thiết kế Audio Engine (WASAPI)

1. **Định dạng ghi thô:**
   - 2 luồng độc lập ghi append-only ra `mic.pcm` và `sys.pcm` (`16kHz`, Mono, signed 16-bit little-endian) + `session.meta.json`.
   - Gọi `flush()` và `sync_data()` mỗi **5 giây** ở đầu vòng lặp trong (kể cả khi `packet_len == 0`).
   - Cam kết: nguyên vẹn khi app crash; mất tối đa 5 giây cuối nếu sập nguồn đột ngột.
2. **Đồng bộ QPC & Bù Clock Drift:**
   - Đồng bộ mốc `t0_100ns` chung bằng `QueryPerformanceCounter` quy đổi về đơn vị 100ns (`u128`), dùng cờ `Atomic` thay vì `Barrier`.
   - Với mỗi packet từ `GetBuffer`:
     - Bỏ qua QPC nếu có cờ `AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR` (`rate_adjust = 1.0`).
     - Packet đầu tiên (`!aligned`): nếu `drift > 0`, chèn số `0` căn thẳng mốc gốc, **không** tăng `gap_count`.
     - Nếu `drift > 800 mẫu` (50ms): chèn số `0` lấp hổng loopback, tăng `gap_count`, reset resampler.
     - Luôn tính `rate_adjust = (1.0 - drift * 0.00001).clamp(0.998, 1.002)` cho cả drift dương và âm.
     - Packet có cờ `AUDCLNT_BUFFERFLAGS_SILENT`: sinh đúng `num_frames` mẫu `0.0` đưa qua resampler (không cộng dồn bù wall-clock).
   - Khi Stop: chèn số `0` cho đủ tới `now_qpc_100ns()` để không cụt đuôi `sys.pcm`.
3. **Quản lý thiết bị & Hot-swap:**
   - Chế độ **`System Default`**: bắt `AUDCLNT_E_DEVICE_INVALIDATED` và theo dõi `GetDefaultAudioEndpoint` để tự reconnect khi rút/cắm tai nghe, giữ nguyên file và `samples_written`.
   - Chế độ **`Pinned Device`**: người dùng chọn cứng thiết bị (ví dụ output riêng của Zoom/Meet) -> KHÔNG tự nhảy khi default hệ thống đổi; chỉ báo cảnh báo nếu thiết bị bị rút.
   - Hỗ trợ đọc cả `WAVE_FORMAT_IEEE_FLOAT` (32-bit) và `WAVE_FORMAT_PCM` (16-bit) kể cả trong `WAVEFORMATEXTENSIBLE`.
4. **Vòng đời dung lượng (~230MB/giờ cho 2 file PCM):**
   - **Chỉ xóa `mic.pcm` và `sys.pcm` sau khi TẤT CẢ các chunk của session đạt `completed`** (giữ bản gốc phòng trường hợp VAD cắt sót lời).
   - Giữ các file đoạn MP3 nén trong 7 ngày (cấu hình được) để phục vụ chạy lại AI.

---

## 4. Thiết kế AI Pipeline (2 Giai đoạn)

1. **VAD & Gán ID đoạn thoại (Không để AI đoán timestamp):**
   - Chạy Silero VAD độc lập trên `mic.pcm` và `sys.pcm`, gom thành các đoạn thoại dài **10–30 giây** (cắt tại khoảng lặng).
   - Mỗi đoạn có metadata cố định: `{ id: "mic_001", start_ms, end_ms, mp3_path }`.
   - Gom các đoạn thành từng **batch 10–15 phút** (lưu vào bảng `chunks`).
2. **Stage 1 — Transcribe song song có kiểm soát:**
   - Giới hạn tối đa **2–3 request song song** tới Gemini API.
   - Gửi từng batch (kèm danh sách segment audio và nhãn ID tương ứng), yêu cầu Structured JSON Output:
     `[{ "id": "mic_001", "text": "..." }]`
   - Validate response: kiểm tra đủ ID, không lặp/lệch ID; nếu hỏng đánh dấu chunk là `failed` để người dùng bấm Retry riêng chunk đó.
3. **Merge & Khử lặp do lọt tiếng (Echo Bleed):**
   - Ánh xạ ngược `start_ms`, `end_ms` từ `segment_map_json`.
   - Gán nhãn cố định: `mic` -> **`Bạn`**, `sys` -> **`Người khác`**.
   - **Luật khử lặp:** Nếu một câu bên `mic` có **từ 5 từ trở lên**, giao thoa thời gian với câu bên `sys` và có tỷ lệ trùng lặp token >= 70% -> loại bỏ câu bên `mic`. (Giữ nguyên các câu ngắn dưới 5 từ như `"ok"`, `"đúng rồi"`, `"ừ"`).
   - Sắp xếp tăng dần theo `start_ms` -> tạo Full Transcript.
4. **Stage 2 — Summarize (Text-only):**
   - Gửi toàn bộ Full Transcript dạng văn bản thuần sang 1 lần gọi Gemini theo Preset người dùng chọn (`Họp kỹ thuật`, `Bài giảng`, `Phỏng vấn`) để tạo TL;DR, Action Items và Mục lục theo chủ đề.

---

## 5. Cơ sở dữ liệu (SQLite + FTS5)

```sql
CREATE TABLE folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT DEFAULT 'meeting', -- 'meeting' | 'lecture' | 'interview'
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    duration_sec INTEGER,
    audio_dir TEXT,
    markdown_path TEXT,
    status TEXT NOT NULL CHECK(status IN ('recording', 'processing', 'completed', 'failed')),
    error_message TEXT,
    folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL
);

CREATE TABLE chunks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source IN ('mic', 'sys')),
    batch_index INTEGER NOT NULL,
    segment_map_json TEXT NOT NULL, -- [{id, start_ms, end_ms, audio_path}]
    result_json TEXT,               -- [{id, text}]
    status TEXT NOT NULL CHECK(status IN ('pending', 'processing', 'completed', 'failed')),
    error_message TEXT
);

CREATE VIRTUAL TABLE sessions_fts USING fts5(
    session_id UNINDEXED,
    title_norm,
    body_norm
);
```

**Quy tắc chuẩn hóa tìm kiếm tiếng Việt (Rust):**
Hàm `normalize_vi(text: &str) -> String` phải áp dụng giống hệt nhau khi **nạp vào `sessions_fts`** và khi **xử lý từ khóa tìm kiếm**:
1. Chuyển về chữ thường (`to_lowercase()`).
2. Thay thế `đ` -> `d`.
3. Tách NFD (Unicode Normalization) và loại bỏ toàn bộ combining marks (dấu thanh/mũ).

---

## 6. Định dạng xuất Markdown

Đặt tên file: `YYYY-MM-DD_HHmm_<slug-tieu-de>.md`.

Hỗ trợ tùy chọn trong Settings giữa 2 chế độ hiển thị phần Transcript (không dùng thẻ `<details>` vì Obsidian không render Markdown bên trong):
- **Standard Markdown (mặc định — đẹp trên VS Code / GitHub):** Mục `## Full Transcript` phẳng ở cuối file.
- **Obsidian Callout:** Dùng cú pháp gập `> [!note]- Full Transcript`.

```markdown
---
title: "Tên cuộc họp hoặc bài giảng"
date: 2027-01-01 14:00
duration: "45m"
type: meeting
tags: [zoom, backend]
---

# Tên cuộc họp hoặc bài giảng

## Tóm tắt nhanh (TL;DR)
- Ý chính 1...

## Action Items
- [ ] Việc 1 (@Người phụ trách)

## Nội dung chi tiết
### [00:00 - 12:30] Chủ đề 1
...

## Full Transcript
- **[00:05] Bạn:** ...
- **[00:18] Người khác:** ...
```

---

## 7. Phạm vi MVP vs Phase 2

| MVP (v0.1) | Phase 2 (Để sau) |
| :--- | :--- |
| Chọn thiết bị Mic & Loa (`System Default` / `Pinned Device`) | Hotkey đánh dấu mốc thời gian (Bookmark) |
| Start / Pause / Stop + đồng hồ + thanh VU meter | Phụ đề chạy real-time (streaming) |
| Preset prompt (`Bài giảng`, `Họp kỹ thuật`, `Phỏng vấn`) | Tự động phát hiện khi mở Zoom/Meet |
| Lưu API Key trong Windows Credential Manager | Chế độ Offline hoàn toàn (`whisper.cpp`) |
| Retry riêng các chunk `failed` | Khử vọng âm thanh (AEC) |
| Xem, tìm kiếm FTS5 tiếng Việt không dấu, mở file `.md` | Đồng bộ tự động Google Drive / Notion |