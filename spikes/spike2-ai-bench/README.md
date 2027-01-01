# Spike 2 — AI Pipeline Benchmark (`spikes/spike2-ai-bench`)

Script Python độc lập để kiểm chứng kiến trúc AI Pipeline 2 giai đoạn trên file ghi âm thật (`mic.pcm` và `sys.pcm`, 16kHz Mono `s16le`) trước khi chốt cấu hình cho app Tauri v2:

1. **VAD cắt câu 10–30s gắn ID cố định (`mic_001`, `sys_001`, ...):** dùng `silero-vad` (tự fallback sang adaptive-energy RMS nếu máy chưa cài `torch`/`silero-vad`).
2. **Nén FFmpeg:** xuất **MP3 Mono 16kHz 32kbps** (`libmp3lame`).
3. **Stage 1 — Batching 10–15 phút (mặc định 12 phút):** gửi song song tối đa 2–3 batch tới Gemini Flash (`gemini-2.5-flash`) với Structured JSON Output `[{ "id": "...", "text": "..." }]`, kiểm tra nghiêm ngặt bằng **ID Validator**, và ghi nhận **token vào/ra, độ trễ, số lỗi ID** cho từng batch.
4. **Merge & Khử lặp Echo Bleed:** gán nhãn cố định `Bạn` (`mic`) / `Người khác` (`sys`); chỉ loại bỏ câu bên `mic` có **>= 5 từ**, trùng thời gian (±500ms) và tỷ lệ trùng token **>= 70%** với `sys`.
5. **Stage 2 — Summarize (Text-only):** gọi 1 lần duy nhất theo preset (`meeting`, `lecture`, `interview`) và xuất file `.md` (hỗ trợ `standard` và `obsidian_callout`).

---

## 1. Yêu cầu môi trường

- Python 3.11+
- `ffmpeg` có sẵn trong `PATH`
- Thư viện `keyring` (đọc API Key từ Windows Credential Manager — **không dùng file `.env`**):

```powershell
pip install keyring
```

*(Tùy chọn khuyến nghị để chạy đúng Silero VAD neural model thay vì energy fallback)*:

```powershell
pip install torch silero-vad
```

---

## 2. Lưu Gemini API Key vào Windows Credential Manager

Không bao giờ lưu API Key trong file `.env` hay truyền trực tiếp trên dòng lệnh. Lưu 1 lần vào Windows Credential Manager (`service = "meeting-notes-app"`, `username = "gemini_api_key"`):

```powershell
cd D:\Demo\meeting-notes-app\spikes\spike2-ai-bench
python pipeline.py --save-key
```

Hoặc lưu nhanh bằng one-liner PowerShell:

```powershell
python -c "import keyring, getpass; keyring.set_password('meeting-notes-app', 'gemini_api_key', getpass.getpass('Gemini API Key: '))"
```

---

## 3. Chạy Unit Test (Echo Bleed 4 từ / 5 từ & ID Validator)

Không cần API Key hay `torch`:

```powershell
cd D:\Demo\meeting-notes-app\spikes\spike2-ai-bench
python -m unittest -v test_echo_bleed.py
```

---

## 4. Chạy Benchmark trên bản ghi thật (15–30 phút)

```powershell
python pipeline.py `
  --mic "D:\path\to\mic.pcm" `
  --sys "D:\path\to\sys.pcm" `
  --title "Họp kỹ thuật Sprint 12" `
  --category meeting `
  --model gemini-2.5-flash `
  --batch-minutes 12 `
  --style standard `
  --out-dir .\out
```

Các tùy chọn khác:
- `--category`: `meeting` | `lecture` | `interview`
- `--style`: `standard` (`## Full Transcript`) | `obsidian_callout` (`> [!note]- Full Transcript`)
- `--concurrency`: số request Stage 1 song song (`1`–`3`, mặc định `2`)

Sau khi chạy xong, kiểm tra:
- File `.md` xuất ra trong `out/`
- Báo cáo số liệu chi tiết từng batch (input/output tokens, latency, ID errors, ước tính token/giờ họp) trong `out/benchmark_metrics.json`.

> **Lưu ý bảo mật:** Không commit file audio `.pcm`/`.mp3`, file `.md` transcript thật hoặc `benchmark_metrics.json` chứa nội dung nội bộ lên Git.
