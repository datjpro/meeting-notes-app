# Prompt — Spike 2: rubato & AI Pipeline

Chỉ bắt đầu khi có `docs/results/spike1.md` ghi PASS. Nếu chưa có, dừng và báo.
Đọc `AGENTS.md`, `docs/SPEC.md` (mục 4), `docs/SPIKES.md` (Spike 2).

## Nhiệm vụ (nhánh `spike/2-ai-bench`)
1. Thay resampler của Spike 1 bằng `rubato` (tỷ lệ chỉnh động). Giữ test số mẫu, có tính độ trễ của bộ lọc. Nhắc tôi chạy lại smoke test.
2. Trong `spikes/spike2-ai-bench/`, viết pipeline Python: Silero VAD -> đoạn 10–30s có ID -> MP3 -> batch 10–15 phút -> Gemini (JSON `[{id, text}]`) -> validator -> merge + khử lặp -> tóm tắt -> `.md`.
3. Khử lặp: "tỷ lệ trùng" = số token câu `mic` có trong câu `sys` / tổng token câu `mic`. Viết unit test cho câu 4 từ và 5 từ.
4. Ghi số token vào/ra, thời gian, số lỗi ID cho mỗi batch.

## Lưu ý
- Tra tài liệu Gemini API hiện hành trước khi viết code; đề xuất tên model Flash và hỏi tôi xác nhận.
- API key đọc từ Windows Credential Manager (thư viện `keyring`). Không dùng `.env`.
- Hỏi tôi đường dẫn file ghi âm thật. Không commit audio hay transcript.
