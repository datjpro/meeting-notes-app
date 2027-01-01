# AGENTS.md — Hướng dẫn vận hành cho AI Coding Agent (agy)

## 1. Mục tiêu dự án
Xây dựng ứng dụng desktop Windows 11 (Tauri v2 + Rust + React/TS) ghi âm cuộc họp/bài giảng (âm thanh hệ thống + micro) **không cần bot vào phòng họp**, xử lý bóc băng và tóm tắt bằng **Gemini API**, xuất ra file **Markdown (`.md`)** lưu trữ cục bộ và tìm kiếm nhanh bằng SQLite FTS5.

> Đọc kỹ `docs/SPEC.md` (thiết kế đã khóa) và `docs/SPIKES.md` (tiêu chí nghiệm thu) trước khi viết bất kỳ dòng code nào.

## 2. Thứ tự thực thi bắt buộc (Spike-First)
KHÔNG khởi tạo UI Tauri v2 cho đến khi hoàn tất và đạt tiêu chí (PASS) theo đúng thứ tự:
1. **Spike 1 (`spikes/spike1-recorder/`):** CLI Rust thu WASAPI Loopback + Mic, kiểm chứng bù clock drift bằng QPC, hot-swap thiết bị và chống mất dữ liệu khi `taskkill`.
2. **Spike 2 (`spikes/spike2-ai-bench/`):** Nâng cấp resampler lên `rubato`, kiểm chứng Silero VAD cắt câu 10–30s kèm ID, nén MP3 và gọi Gemini API trên file tiếng Việt pha thuật ngữ tiếng Anh thật.
3. **Spike 3 (Tauri v2 MVP):** Ráp Core Engine + AI Pipeline + SQLite + `keyring` + UI 1 cửa sổ kèm System Tray theo luồng: `Ghi âm -> Xử lý -> Xuất .md -> Xem/Tìm kiếm -> Retry từng chunk lỗi`.

## 3. Các bất biến kiến trúc (KHÔNG ĐƯỢC VI PHẠM)
Đây là các lỗi thiết kế đã được phát hiện và khóa cách xử lý trong `docs/SPEC.md`. Agent tuyệt đối không tự ý quay lại cách làm cũ:

1. **KHÔNG dùng mẹo Stereo Trái/Phải cho Gemini:** Gemini tự gộp âm thanh đa kênh về Mono. Bắt buộc giữ `mic` và `sys` thành 2 luồng độc lập, bóc băng riêng rồi trộn theo timestamp bằng code.
2. **KHÔNG gọi AI 1 lần cho cuộc họp dài:** Bắt buộc chia batch 10–15 phút ở giai đoạn bóc băng (Stage 1), sau đó mới gửi toàn bộ text đã ghép sang 1 lần gọi riêng để tóm tắt (Stage 2).
3. **KHÔNG để AI tự đoán timestamp:** Dùng VAD cắt thành các đoạn thoại 10–30s gắn ID cố định (`mic_001`, `sys_001`, ...). Ép model trả về JSON `[{ "id": "...", "text": "..." }]`; code tự ghép `start_ms`/`end_ms` đã biết trước.
4. **Nhãn người nói ở MVP cố định 2 nhãn:** Chỉ dùng `Bạn` (luồng `mic`) và `Người khác` (luồng `sys`). Không sinh nhãn `Người nói 1, 2` qua nhiều chunk độc lập.
5. **Chống drift và hỏng file ở Audio Engine:**
   - Ghi raw PCM append-only (`16kHz`, Mono, `i16` LE), KHÔNG ghi trực tiếp WAV khi đang thu.
   - Bù clock drift bằng `pu64QPCPosition` (đơn vị 100ns) từ `GetBuffer`.
   - `Resampler` bắt buộc giữ lại buffer mẫu thừa và `pos` giữa các packet; luôn clamp `rate_adjust` cho cả drift dương và âm.
   - Căn thẳng packet đầu tiên (`aligned = false -> true`) không tính là gap.
   - Gói có cờ `AUDCLNT_BUFFERFLAGS_SILENT` vẫn mang `num_frames`: đẩy đúng `num_frames` mẫu `0.0` qua resampler, KHÔNG bù thêm thời gian wall-clock đè lên.
   - Gặp cờ `AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR`: bỏ qua QPC của packet đó (`rate_adjust = 1.0`).
   - Đặt `flush()` + `sync_data()` mỗi 5 giây ở **đầu vòng lặp trong** (trước nhánh `packet_len == 0`) để không bỏ lỡ lúc im lặng.
   - Khi Stop, chèn số `0` cho đủ đến `now_qpc_100ns()`.
   - Không dùng `std::sync::Barrier` khi khởi tạo 2 luồng thiết bị (dễ deadlock nếu 1 thiết bị lỗi); dùng `Atomic` flags.
   - Hỗ trợ cả mẫu `F32` (32-bit float) và `I16` (16-bit PCM cho Bluetooth HFP).
   - Spike 1 dùng nội suy tuyến tính; **bắt buộc đổi sang `rubato`** trước Spike 2.
6. **Chính sách thiết bị & Dung lượng:**
   - Phân biệt `System Default` (tự reconnect khi đổi default) và `Pinned Device` (không tự nhảy theo `OnDefaultDeviceChanged`).
   - Chỉ xóa `mic.pcm` và `sys.pcm` sau khi **mọi chunk** của session đã `completed`.
7. **Khử lặp do lọt tiếng (Echo Bleed):** Khi merge, chỉ bỏ câu bên `mic` trùng thời gian và tương đồng >= 70% với `sys` đối với các câu có **từ 5 từ trở lên**.
8. **Tìm kiếm tiếng Việt (SQLite FTS5):** Chuẩn hóa giống hệt nhau ở cả tầng ghi index và tầng query (chữ thường, bỏ dấu thanh, đổi `đ`/`Đ` -> `d`).
9. **Định dạng audio & Bảo mật:**
   - Dùng **MP3 Mono (16kHz, 32kbps)** làm định dạng gửi Gemini (không dùng OGG Opus).
   - API Key chỉ lưu qua Windows Credential Manager (`keyring` crate), tuyệt đối không lưu plaintext.
   - Giới hạn tối đa 2–3 request Gemini song song để tránh rate limit.
10. **UI & RAM:** Chỉ dùng **1 cửa sổ WebView2 duy nhất** + System Tray Icon. Không mở 2 cửa sổ WebView2 song song.

## 4. Môi trường & Lệnh kiểm tra (Windows 11 / PowerShell)
- OS mục tiêu: Windows 11 (WASAPI).
- Toolchain: Rust (cargo), Python 3.11+ (`numpy`, `scipy`), FFmpeg trong `PATH` (hoặc sidecar ở Spike 3), Node.js / Bun (Spike 3).
- Kiểm tra Rust nhanh trước khi commit/chạy:
  ```powershell
  cargo check
  cargo clippy -- -D warnings
  cargo run --release
  ```

## 5. Quy tắc làm việc cho Agent
- Mọi thay đổi kiến trúc lệch khỏi `docs/SPEC.md` phải hỏi xác nhận người dùng trước khi sửa.
- Không xóa file audio test hoặc dữ liệu đang ghi dở khi chạy script kiểm thử.
- Không sửa ngoài phạm vi thư mục hiện tại của dự án.
## 6. Git
Trước khi tạo nhánh, commit hoặc mở PR, đọc `docs/CONTRIBUTING.md` và làm đúng theo đó.
