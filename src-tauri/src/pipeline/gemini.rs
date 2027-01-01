//! Gemini REST API v1beta client for Stage 1 (per-segment audio transcription
//! with strict ID validation) and Stage 2 (text-only structured summarization).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use base64::Engine;
use reqwest::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::models::{SegmentMeta, SessionCategory, TranscribedSegment};

const GEMINI_API_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_UPLOAD_BASE: &str = "https://generativelanguage.googleapis.com/upload/v1beta";
/// Inline base64 threshold: batches <= 15 MB use `inline_data`, larger use Files API.
const INLINE_MAX_BYTES: u64 = 15 * 1024 * 1024;

/// Structured Stage 2 summarization payload returned by Gemini.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SummaryOutput {
    pub tldr: Vec<String>,
    pub action_items: Vec<String>,
    pub detailed_markdown: String,
    pub tags: Vec<String>,
}

/// Build an HTTP client configured with rustls-tls and sensible timeouts for batch audio calls.
pub fn build_gemini_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(240))
        .build()
        .context("Failed to initialize HTTP client for Gemini API")
}

/// Normalize a model name such as `"models/gemini-2.5-flash"` -> `"gemini-2.5-flash"`.
fn clean_model_name(model: &str) -> &str {
    let trimmed = model.trim();
    trimmed.strip_prefix("models/").unwrap_or(trimmed)
}

/// Lightweight validation of Gemini API key & model access via `GET /v1beta/models/{model}`.
pub async fn test_api_key(api_key: &str, model: &str) -> Result<String> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(anyhow!("Gemini API key is empty"));
    }
    let clean_model = clean_model_name(model);
    if clean_model.is_empty() {
        return Err(anyhow!("Gemini model name is empty"));
    }

    let client = build_gemini_client()?;
    let url = format!("{GEMINI_API_BASE}/models/{clean_model}");

    let resp = client
        .get(&url)
        .header("x-goog-api-key", key)
        .send()
        .await
        .context("Network error while verifying Gemini API key")?;

    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "Gemini API key verification failed (HTTP {}): {}",
            status.as_u16(),
            extract_api_error_message(&body_text)
        ));
    }

    let parsed: Value = serde_json::from_str(&body_text)
        .context("Invalid JSON returned by Gemini model metadata endpoint")?;
    let display = parsed
        .get("displayName")
        .and_then(Value::as_str)
        .or_else(|| parsed.get("name").and_then(Value::as_str))
        .unwrap_or(clean_model);

    Ok(display.to_string())
}

/// Stage 1: Transcribe a batch of MP3 segments belonging to one source (`mic` or `sys`).
///
/// Uses `inline_data` when total batch MP3 size <= 15 MB; otherwise uploads each file
/// via Gemini Files API and guarantees deletion of every uploaded cloud file in cleanup.
pub async fn transcribe_batch(
    client: &reqwest::Client,
    api_key: &str,
    model: &str,
    source: &str,
    segments: &[SegmentMeta],
) -> Result<Vec<TranscribedSegment>> {
    if segments.is_empty() {
        return Ok(Vec::new());
    }
    let key = api_key.trim();
    if key.is_empty() {
        return Err(anyhow!("Gemini API key is missing"));
    }
    let clean_model = clean_model_name(model);

    // Measure total MP3 payload size to pick inline vs Files API.
    let mut total_bytes: u64 = 0;
    for seg in segments {
        let meta = tokio::fs::metadata(&seg.audio_path)
            .await
            .with_context(|| format!("Missing segment MP3 file: {}", seg.audio_path))?;
        total_bytes = total_bytes.saturating_add(meta.len());
    }

    let use_files_api = total_bytes > INLINE_MAX_BYTES;
    let mut uploaded_file_names: Vec<String> = Vec::new();

    let result = async {
        let mut parts: Vec<Value> = Vec::with_capacity(segments.len() * 2 + 1);
        parts.push(json!({
            "text": build_transcription_user_header(source, segments)
        }));

        for seg in segments {
            let bytes = tokio::fs::read(&seg.audio_path)
                .await
                .with_context(|| format!("Failed reading MP3 segment: {}", seg.audio_path))?;

            parts.push(json!({
                "text": format!("Segment ID: {}", seg.id)
            }));

            if use_files_api {
                let uploaded = upload_mp3_to_files_api(client, key, &seg.id, &bytes).await?;
                let file_name = uploaded.name.clone();
                uploaded_file_names.push(file_name);
                wait_until_file_active(client, key, &uploaded.name, &uploaded.state).await?;
                parts.push(json!({
                    "file_data": {
                        "mime_type": "audio/mp3",
                        "file_uri": uploaded.uri
                    }
                }));
            } else {
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                parts.push(json!({
                    "inline_data": {
                        "mime_type": "audio/mp3",
                        "data": b64
                    }
                }));
            }
        }

        let payload = json!({
            "systemInstruction": {
                "parts": [{ "text": TRANSCRIPTION_SYSTEM_INSTRUCTION }]
            },
            "contents": [{
                "role": "user",
                "parts": parts
            }],
            "generationConfig": {
                "temperature": 0.1,
                "responseMimeType": "application/json",
                "responseSchema": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "id": { "type": "STRING" },
                            "text": { "type": "STRING" }
                        },
                        "required": ["id", "text"]
                    }
                }
            }
        });

        let raw_json_text = call_generate_content(client, key, clean_model, &payload).await?;
        let cleaned = strip_markdown_json_fence(&raw_json_text);
        let parsed: Vec<TranscribedSegment> = serde_json::from_str(cleaned).with_context(|| {
            format!(
                "Failed to parse Gemini Stage 1 JSON array (snippet: {})",
                truncate_for_error(cleaned, 240)
            )
        })?;

        let validated = validate_transcription_response(segments, &parsed)?;
        Ok(validated
            .into_iter()
            .map(|seg| TranscribedSegment {
                id: seg.id,
                text: repair_latex_json_escapes(&seg.text),
            })
            .collect())
    }
    .await;

    // Guaranteed cloud cleanup: delete EVERY uploaded file even on error.
    for file_name in &uploaded_file_names {
        let _ = delete_uploaded_file(client, key, file_name).await;
    }

    result
}

/// Strictly validate that Gemini returned every expected segment ID once with zero
/// missing, duplicate, or unknown IDs, and return items ordered to match `expected`.
pub fn validate_transcription_response(
    expected: &[SegmentMeta],
    got: &[TranscribedSegment],
) -> Result<Vec<TranscribedSegment>> {
    let expected_ids: HashSet<&str> = expected.iter().map(|s| s.id.as_str()).collect();
    let mut seen: HashMap<&str, String> = HashMap::with_capacity(expected.len());

    for item in got {
        let id = item.id.trim();
        if !expected_ids.contains(id) {
            return Err(anyhow!("Unexpected segment ID returned by Gemini: '{id}'"));
        }
        if seen.contains_key(id) {
            return Err(anyhow!("Duplicate segment ID returned by Gemini: '{id}'"));
        }
        seen.insert(id, item.text.trim().to_string());
    }

    let missing: Vec<&str> = expected
        .iter()
        .map(|s| s.id.as_str())
        .filter(|id| !seen.contains_key(id))
        .collect();
    if !missing.is_empty() {
        return Err(anyhow!(
            "Missing {} segment ID(s) in Gemini response: {}",
            missing.len(),
            missing.join(", ")
        ));
    }

    let mut ordered = Vec::with_capacity(expected.len());
    for seg in expected {
        let text = seen.remove(seg.id.as_str()).unwrap_or_default();
        ordered.push(TranscribedSegment {
            id: seg.id.clone(),
            text,
        });
    }

    Ok(ordered)
}

/// Stage 2: Text-only summarization of the merged Full Transcript according to the
/// chosen session preset (`Meeting`, `Lecture`, or `Interview`).
pub async fn summarize_transcript(
    client: &reqwest::Client,
    api_key: &str,
    model: &str,
    title: &str,
    category: SessionCategory,
    full_transcript: &str,
) -> Result<SummaryOutput> {
    if full_transcript.trim().is_empty() {
        return Ok(SummaryOutput {
            tldr: vec!["Không phát hiện nội dung thoại trong bản ghi.".to_string()],
            action_items: Vec::new(),
            detailed_markdown: String::new(),
            tags: vec![category.as_str().to_string()],
        });
    }

    let key = api_key.trim();
    if key.is_empty() {
        return Err(anyhow!("Gemini API key is missing"));
    }
    let clean_model = clean_model_name(model);

    let (system_prompt, user_prompt) = build_summary_prompts(title, category, full_transcript);

    let payload = json!({
        "systemInstruction": {
            "parts": [{ "text": system_prompt }]
        },
        "contents": [{
            "role": "user",
            "parts": [{ "text": user_prompt }]
        }],
        "generationConfig": {
            "temperature": 0.2,
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "tldr": {
                        "type": "ARRAY",
                        "items": { "type": "STRING" }
                    },
                    "action_items": {
                        "type": "ARRAY",
                        "items": { "type": "STRING" }
                    },
                    "detailed_markdown": {
                        "type": "STRING"
                    },
                    "tags": {
                        "type": "ARRAY",
                        "items": { "type": "STRING" }
                    }
                },
                "required": ["tldr", "action_items", "detailed_markdown", "tags"]
            }
        }
    });

    let raw_json_text = call_generate_content(client, key, clean_model, &payload).await?;
    let cleaned = strip_markdown_json_fence(&raw_json_text);
    let mut summary: SummaryOutput = serde_json::from_str(cleaned).with_context(|| {
        format!(
            "Failed to parse Gemini Stage 2 summary JSON (snippet: {})",
            truncate_for_error(cleaned, 240)
        )
    })?;
    sanitize_summary_output(&mut summary);

    Ok(summary)
}

/// Repairs accidental JSON single-backslash control characters inside LaTeX math
/// expressions (e.g., `\bar` decoded as `\u{0008}ar`, `\text` as `\t` + `ext`,
/// `\frac` as `\u{000c}rac`, `\right` as `\r` + `ight`).
#[must_use]
pub fn repair_latex_json_escapes(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        let next_is_ascii_alpha = chars.get(i + 1).is_some_and(char::is_ascii_alphabetic);

        if ch == '\u{0008}' && next_is_ascii_alpha {
            out.push_str("\\b");
            i += 1;
            continue;
        }
        if ch == '\u{000c}' && next_is_ascii_alpha {
            out.push_str("\\f");
            i += 1;
            continue;
        }
        if ch == '\t' && has_latex_t_suffix(&chars[i + 1..]) {
            out.push_str("\\t");
            i += 1;
            continue;
        }
        if ch == '\r' && has_latex_r_suffix(&chars[i + 1..]) {
            out.push_str("\\r");
            i += 1;
            continue;
        }

        out.push(ch);
        i += 1;
    }

    out
}

fn has_latex_t_suffix(rest: &[char]) -> bool {
    const SUFFIXES: &[&str] = &[
        "ext", "heta", "au", "imes", "an", "anh", "riangle", "op", "ilde", "frac", "iny", "o",
    ];
    matches_latex_command_suffix(rest, SUFFIXES)
}

fn has_latex_r_suffix(rest: &[char]) -> bool {
    const SUFFIXES: &[&str] = &[
        "ight", "ho", "angle", "ceil", "floor", "eal", "m", "ef", "oot",
    ];
    matches_latex_command_suffix(rest, SUFFIXES)
}

fn matches_latex_command_suffix(rest: &[char], suffixes: &[&str]) -> bool {
    let word: String = rest
        .iter()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect();
    if word.is_empty() {
        return false;
    }
    suffixes
        .iter()
        .any(|s| word == *s || (s.len() >= 3 && word.starts_with(s)))
}

pub fn sanitize_summary_output(summary: &mut SummaryOutput) {
    for item in &mut summary.tldr {
        *item = repair_latex_json_escapes(item);
    }
    for item in &mut summary.action_items {
        *item = repair_latex_json_escapes(item);
    }
    summary.detailed_markdown = repair_latex_json_escapes(&summary.detailed_markdown);
}

const TRANSCRIPTION_SYSTEM_INSTRUCTION: &str = "\
Bạn là công cụ bóc băng âm thanh chính xác tuyệt đối cho cuộc họp và bài giảng công nghệ / khoa học bằng tiếng Việt pha thuật ngữ tiếng Anh và ký hiệu Toán học.
Quy tắc BẮT BUỘC:
1. Chép lời chính xác nguyên văn (verbatim) từng đoạn âm thanh tương ứng với Segment ID ngay phía trước nó.
2. Giữ nguyên các thuật ngữ kỹ thuật tiếng Anh (API, Docker, Kubernetes, Rust, TypeScript, SQLite, eigenvalue, vector...) và ký hiệu Toán học (z = a + bi, Re(z), Im(z), ma trận, định thức...) — KHÔNG dịch gượng và KHÔNG phiên âm sai.
3. TUYỆT ĐỐI KHÔNG tự bịa thêm Segment ID, KHÔNG bỏ sót Segment ID, KHÔNG gộp hai Segment ID làm một.
4. Nếu một đoạn chỉ có tiếng ồn nền, tiếng thở, hoặc khoảng lặng không có lời nói rõ ràng, trả về chuỗi rỗng \"\" cho trường `text`.
5. Chỉ trả về mảng JSON hợp lệ theo schema `[{ \"id\": \"...\", \"text\": \"...\" }]` theo đúng thứ tự Segment ID được cung cấp.";

fn build_transcription_user_header(source: &str, segments: &[SegmentMeta]) -> String {
    let source_desc = if source == "mic" {
        "luồng micro của người dùng (Bạn)"
    } else {
        "luồng âm thanh hệ thống (Người khác / Giảng viên)"
    };
    let id_list: Vec<&str> = segments.iter().map(|s| s.id.as_str()).collect();
    format!(
        "Bóc băng {source_desc} gồm {} đoạn thoại sau. Danh sách ID bắt buộc trả về đầy đủ và đúng thứ tự: [{}].",
        segments.len(),
        id_list.join(", ")
    )
}

fn build_summary_prompts(
    title: &str,
    category: SessionCategory,
    full_transcript: &str,
) -> (&'static str, String) {
    let system_prompt = match category {
        SessionCategory::Meeting => "\
Bạn là trợ lý ghi chép biên bản họp kỹ thuật chuyên nghiệp bằng tiếng Việt.
Phân tích toàn bộ bản ghi chép cuộc họp và trả về JSON theo đúng schema:
- `tldr`: 3–6 gạch đầu dòng súc tích về mục tiêu, quyết định kỹ thuật đã chốt và kết luận quan trọng.
- `action_items`: danh sách các việc cần làm cụ thể (mỗi phần tử là 1 chuỗi thuần, không thêm `- [ ]` ở đầu), ghi rõ `@Người phụ trách` hoặc deadline nếu có nhắc tới.
- `detailed_markdown`: nội dung chi tiết chia theo từng chủ đề bằng tiêu đề Markdown `### [MM:SS - MM:SS] Tên chủ đề`, giữ nguyên thuật ngữ kỹ thuật tiếng Anh, nêu rõ phương án, trade-off và quyết định.
- `tags`: 3–6 từ khóa ngắn viết thường (không dấu hoặc tiếng Anh kỹ thuật, ví dụ `backend`, `zoom`, `database`).",
        SessionCategory::Lecture => "\
Bạn là trợ giảng chuyên tóm tắt bài giảng học thuật (Toán học, Kỹ thuật, CNTT) bằng tiếng Việt.
Phân tích toàn bộ bản ghi bài giảng và trả về JSON theo đúng schema:
- `tldr`: 4–6 ý cốt lõi quan trọng nhất người học phải nắm vững sau bài giảng.
- `action_items`: danh sách câu hỏi ôn tập, bài tập thực hành hoặc điểm cần tự nghiên cứu thêm (mỗi phần tử là 1 chuỗi thuần, không thêm `- [ ]` ở đầu).
- `detailed_markdown`: mở đầu bằng mục `### Các khái niệm & thuật ngữ quan trọng`, sau đó trình bày dàn ý bài giảng chi tiết theo từng mốc thời gian `### [MM:SS - MM:SS] Chủ đề` với các gạch đầu dòng `- ...` rõ ràng. Mọi công thức Toán học PHẢI viết chuẩn LaTeX (`$...$` cho inline như `$z = a + bi$`, `$\\bar{z} = a - bi$`, `$|z| = \\sqrt{a^2 + b^2}$`, `$\\text{Re}(z) = a$`, và `$$...$$` cho phương trình/ma trận lớn), nhớ escape dấu `\\\\` hợp lệ trong chuỗi JSON.
- `tags`: 3–6 từ khóa chủ đề ngắn viết thường (không dấu hoặc thuật ngữ tiếng Anh).",
        SessionCategory::Interview => "\
Bạn là chuyên gia ghi chép và tổng hợp buổi phỏng vấn bằng tiếng Việt, khách quan và chính xác theo dữ kiện trong transcript.
Phân tích toàn bộ cuộc phỏng vấn và trả về JSON theo đúng schema:
- `tldr`: 3–5 gạch đầu dòng đánh giá tổng quan khách quan dựa trên các câu trả lời thực tế.
- `action_items`: các bước hành động tiếp theo sau buổi phỏng vấn (mỗi phần tử là 1 chuỗi thuần, không thêm `- [ ]` ở đầu).
- `detailed_markdown`: gồm các mục `### Điểm mạnh`, `### Điểm cần lưu ý`, và phần tóm tắt hỏi-đáp chia theo mốc thời gian `### [MM:SS - MM:SS] Chủ đề hỏi-đáp`.
- `tags`: 3–6 từ khóa kỹ năng / vị trí ngắn viết thường.",
    };

    let user_prompt = format!(
        "Tiêu đề phiên: {title}\nPhân loại: {}\n\n=== FULL TRANSCRIPT ===\n{full_transcript}",
        category.as_str()
    );

    (system_prompt, user_prompt)
}

async fn call_generate_content(
    client: &reqwest::Client,
    api_key: &str,
    clean_model: &str,
    payload: &Value,
) -> Result<String> {
    let url = format!("{GEMINI_API_BASE}/models/{clean_model}:generateContent");
    let resp = client
        .post(&url)
        .header("x-goog-api-key", api_key)
        .json(payload)
        .send()
        .await
        .context("Network error calling Gemini generateContent")?;

    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "Gemini generateContent failed (HTTP {}): {}",
            status.as_u16(),
            extract_api_error_message(&body_text)
        ));
    }

    let root: Value = serde_json::from_str(&body_text)
        .context("Invalid JSON response from Gemini generateContent")?;

    let parts = root
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            let reason = root
                .pointer("/candidates/0/finishReason")
                .and_then(Value::as_str)
                .or_else(|| {
                    root.pointer("/promptFeedback/blockReason")
                        .and_then(Value::as_str)
                })
                .unwrap_or("missing candidates");
            anyhow!("Gemini returned no content parts ({reason})")
        })?;

    let mut combined = String::new();
    for part in parts {
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            combined.push_str(t);
        }
    }

    if combined.trim().is_empty() {
        return Err(anyhow!("Gemini returned empty text content"));
    }

    Ok(combined)
}

struct UploadedCloudFile {
    name: String,
    uri: String,
    state: String,
}

async fn upload_mp3_to_files_api(
    client: &reqwest::Client,
    api_key: &str,
    display_name: &str,
    mp3_bytes: &[u8],
) -> Result<UploadedCloudFile> {
    let boundary = format!("meeting_notes_boundary_{}", uuid::Uuid::new_v4().simple());
    let metadata_json = json!({
        "file": {
            "display_name": Path::new(display_name)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(display_name)
        }
    })
    .to_string();

    let mut body = Vec::with_capacity(metadata_json.len() + mp3_bytes.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: application/json; charset=UTF-8\r\n\r\n");
    body.extend_from_slice(metadata_json.as_bytes());
    body.extend_from_slice(format!("\r\n--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: audio/mp3\r\n\r\n");
    body.extend_from_slice(mp3_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let url = format!("{GEMINI_UPLOAD_BASE}/files");
    let resp = client
        .post(&url)
        .query(&[("uploadType", "multipart")])
        .header("x-goog-api-key", api_key)
        .header(
            CONTENT_TYPE,
            format!("multipart/related; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .context("Network error uploading MP3 to Gemini Files API")?;

    let status = resp.status();
    let resp_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "Gemini Files API upload failed (HTTP {}): {}",
            status.as_u16(),
            extract_api_error_message(&resp_text)
        ));
    }

    let root: Value = serde_json::from_str(&resp_text)
        .context("Invalid JSON returned by Gemini Files API upload")?;
    let file_obj = root.get("file").unwrap_or(&root);

    let name = file_obj
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("Gemini Files API response missing 'file.name'"))?
        .to_string();
    let uri = file_obj
        .get("uri")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("Gemini Files API response missing 'file.uri'"))?
        .to_string();
    let state = file_obj
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("ACTIVE")
        .to_string();

    Ok(UploadedCloudFile { name, uri, state })
}

async fn wait_until_file_active(
    client: &reqwest::Client,
    api_key: &str,
    file_name: &str,
    initial_state: &str,
) -> Result<()> {
    if initial_state.eq_ignore_ascii_case("ACTIVE") {
        return Ok(());
    }
    if initial_state.eq_ignore_ascii_case("FAILED") {
        return Err(anyhow!(
            "Uploaded Gemini file '{file_name}' entered FAILED state"
        ));
    }

    let clean_name = file_name.trim_start_matches('/');
    let url = format!("{GEMINI_API_BASE}/{clean_name}");
    for _ in 0..15 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let resp = client
            .get(&url)
            .header("x-goog-api-key", api_key)
            .send()
            .await
            .context("Network error polling Gemini uploaded file state")?;
        if !resp.status().is_success() {
            continue;
        }
        let body = resp.text().await.unwrap_or_default();
        if let Ok(val) = serde_json::from_str::<Value>(&body) {
            let state = val.get("state").and_then(Value::as_str).unwrap_or("ACTIVE");
            if state.eq_ignore_ascii_case("ACTIVE") {
                return Ok(());
            }
            if state.eq_ignore_ascii_case("FAILED") {
                return Err(anyhow!(
                    "Uploaded Gemini file '{file_name}' failed server processing"
                ));
            }
        }
    }

    Err(anyhow!(
        "Timed out waiting for uploaded Gemini file '{file_name}' to become ACTIVE"
    ))
}

async fn delete_uploaded_file(
    client: &reqwest::Client,
    api_key: &str,
    file_name: &str,
) -> Result<()> {
    let clean_name = file_name.trim_start_matches('/');
    let url = format!("{GEMINI_API_BASE}/{clean_name}");
    let resp = client
        .delete(&url)
        .header("x-goog-api-key", api_key)
        .send()
        .await
        .context("Failed calling DELETE on Gemini Files API")?;

    if !resp.status().is_success() && resp.status().as_u16() != 404 {
        return Err(anyhow!(
            "Failed deleting uploaded Gemini file '{file_name}' (HTTP {})",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

fn strip_markdown_json_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```json") {
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim();
        }
    }
    if let Some(rest) = trimmed.strip_prefix("```") {
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim();
        }
    }
    trimmed
}

fn extract_api_error_message(body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = val.pointer("/error/message").and_then(Value::as_str) {
            return msg.to_string();
        }
    }
    truncate_for_error(body.trim(), 240)
}

fn truncate_for_error(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_meta(id: &str) -> SegmentMeta {
        SegmentMeta {
            id: id.to_string(),
            start_ms: 0,
            end_ms: 15_000,
            audio_path: format!("{id}.mp3"),
        }
    }

    fn make_transcribed(id: &str, text: &str) -> TranscribedSegment {
        TranscribedSegment {
            id: id.to_string(),
            text: text.to_string(),
        }
    }

    #[test]
    fn validator_accepts_exact_match_and_preserves_expected_order() {
        let expected = vec![
            make_meta("mic_001"),
            make_meta("mic_002"),
            make_meta("mic_003"),
        ];
        let got = vec![
            make_transcribed("mic_002", "  Second line "),
            make_transcribed("mic_001", "First line"),
            make_transcribed("mic_003", ""),
        ];

        let validated = validate_transcription_response(&expected, &got).expect("valid response");
        assert_eq!(validated.len(), 3);
        assert_eq!(validated[0].id, "mic_001");
        assert_eq!(validated[0].text, "First line");
        assert_eq!(validated[1].id, "mic_002");
        assert_eq!(validated[1].text, "Second line");
        assert_eq!(validated[2].id, "mic_003");
        assert_eq!(validated[2].text, "");
    }

    #[test]
    fn validator_rejects_missing_id() {
        let expected = vec![make_meta("mic_001"), make_meta("mic_002")];
        let got = vec![make_transcribed("mic_001", "Only first")];

        let err =
            validate_transcription_response(&expected, &got).expect_err("must reject missing");
        assert!(
            err.to_string().contains("Missing"),
            "Unexpected error: {err}"
        );
        assert!(err.to_string().contains("mic_002"));
    }

    #[test]
    fn validator_rejects_duplicate_id() {
        let expected = vec![make_meta("sys_001"), make_meta("sys_002")];
        let got = vec![
            make_transcribed("sys_001", "Line A"),
            make_transcribed("sys_001", "Line A dup"),
            make_transcribed("sys_002", "Line B"),
        ];

        let err =
            validate_transcription_response(&expected, &got).expect_err("must reject duplicate");
        assert!(
            err.to_string().contains("Duplicate"),
            "Unexpected error: {err}"
        );
    }

    #[test]
    fn validator_rejects_unknown_extra_id() {
        let expected = vec![make_meta("mic_001")];
        let got = vec![
            make_transcribed("mic_001", "Known"),
            make_transcribed("mic_999", "Hallucinated"),
        ];

        let err = validate_transcription_response(&expected, &got).expect_err("must reject extra");
        assert!(
            err.to_string().contains("Unexpected"),
            "Unexpected error: {err}"
        );
        assert!(err.to_string().contains("mic_999"));
    }

    #[test]
    fn repairs_corrupted_latex_json_control_char_escapes() {
        // Simulates LLM forgetting double-backslash on \bar, \text, \frac, \right, \root inside JSON.
        let corrupted = "Số phức liên hợp: $\u{0008}ar{z} = a - bi$. Mô-đun: $|z| = \root{2}{a^2 + b^2}$. Phần thực: $\text{Re}(z) = a$, tỷ số $\u{000c}rac{a}{b}$, ngoặc $\right)$, hàm $\tanh(x)$.";
        let repaired = repair_latex_json_escapes(corrupted);
        assert!(repaired.contains(r"$\bar{z} = a - bi$"), "got: {repaired}");
        assert!(
            repaired.contains(r"$|z| = \root{2}{a^2 + b^2}$"),
            "got: {repaired}"
        );
        assert!(repaired.contains(r"$\text{Re}(z) = a$"), "got: {repaired}");
        assert!(repaired.contains(r"$\frac{a}{b}$"), "got: {repaired}");
        assert!(repaired.contains(r"$\right)$"), "got: {repaired}");
        assert!(repaired.contains(r"$\tanh(x)$"), "got: {repaired}");
    }
}
