# Prompt — Spike 1: Audio Engine

Đọc `AGENTS.md`, `docs/SPEC.md` (mục 3), `docs/SPIKES.md` (Spike 1), `docs/CONTRIBUTING.md`.

## Nhiệm vụ
Trên nhánh `spike/1-recorder`, tạo `spikes/spike1-recorder/`:
- Crate Rust `spike1-recorder` (`windows` 0.58, `anyhow`, `ctrlc`). Tham số tùy chọn: số giây tự dừng.
- Tách `Resampler` và phép tính `drift`/`rate_adjust` ra `src/lib.rs` (không phụ thuộc Windows); phần WASAPI ở `src/main.rs`.
- `spike1_bench.py` với 2 lệnh `emit` và `measure` (`--count`, `--interval`), dùng `scipy.signal.oaconvolve`.
- `README.md`: cách chạy.

## Bắt buộc
Làm đúng mọi yêu cầu kỹ thuật của Spike 1 trong `SPIKES.md`.
Nếu một thiết bị không mở được, chương trình phải báo lỗi và thoát, không treo.

## Test cần có
- 48kHz -> 16kHz, 6000 packet x 480 frame, `rate_adjust = 1.0` -> 960000 mẫu (±2).
- Như trên với `rate_adjust = 0.998` -> 961924 mẫu (±2).
- `drift` âm lớn vẫn cho `rate_adjust` bị clamp ở 1.002.

## Hoàn thành khi
`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` đều sạch.

## Giới hạn
Không tạo UI, không làm Spike 2. Không tự chạy bài test 3 phút/60 phút (cần người thao tác loa, tai nghe): in ra các lệnh để tôi chạy, rồi dừng.
