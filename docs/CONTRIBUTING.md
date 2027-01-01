# CONTRIBUTING.md — Quy trình Git & chuẩn code

Áp dụng cho cả người và AI agent.

## 1. Chia nhánh (trunk-based)
- `main`: luôn build được. Không commit trực tiếp (trừ commit khởi tạo repo).
- Nhánh ngắn hạn tách từ `main`, đặt tên `<loại>/<mô-tả-kebab-case>`:
  - `spike/1-recorder`, `feat/vad-segmenting`, `fix/reconnect-crash`, `docs/spec-pause`, `chore/ci`
- Mỗi nhánh một việc. Xong thì xóa nhánh.
- Không dùng nhánh `develop`.

## 2. Commit (Conventional Commits)
Cú pháp: `<type>(<scope>): <mô tả>`
- `type`: `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`
- `scope`: `audio`, `vad`, `ai`, `db`, `ui`, `spec`
- Mô tả tiếng Việt hoặc Anh, tối đa 72 ký tự, không chấm cuối câu.
- Một commit một thay đổi logic. Thân commit giải thích **vì sao**.
- Thay đổi phá tương thích: thêm `!` (ví dụ `feat(db)!: đổi schema chunks`).

Ví dụ: `fix(audio): giữ phần dư resampler giữa các packet`

## 3. Pull Request & merge
- Mọi thay đổi vào `main` đi qua PR, dùng mẫu trong `.github/`.
- Merge khi CI xanh và đã tự review diff. Dùng **Squash merge**, tiêu đề PR theo cú pháp commit.
- Nhánh `spike/*` chỉ merge khi đạt tiêu chí trong `SPIKES.md`; ghi số đo vào `docs/results/spike<N>.md`.
- Xong mỗi Spike thì gắn tag: `spike1-pass`, `spike2-pass`. Bản MVP: `v0.1.0`.

## 4. Chuẩn code
- Rust: `cargo fmt`, `cargo clippy -- -D warnings`. Không `unwrap()` trong đường ghi âm (trừ test/spike có chú thích).
- Khối `unsafe` càng nhỏ càng tốt, kèm chú thích `// SAFETY:`.
- TypeScript (Spike 3): bật `strict`, không dùng `any`.
- Logic thuần (resampler, khử lặp, `normalize_vi`) phải có unit test.

## 5. Quyền của AI agent
- Được: tạo nhánh, commit, chạy build/test.
- Phải hỏi trước: push, merge, tag, rebase/force-push, xóa nhánh, thêm dependency, sửa `SPEC.md`.
- Không bao giờ commit API key, file ghi âm hay transcript thật.
