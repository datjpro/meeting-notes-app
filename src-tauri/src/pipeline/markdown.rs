//! Markdown renderer, Vietnamese slug/filename generator, and post-completion
//! raw PCM cleanup helper.

use std::fmt::Write as _;
use std::path::Path;

use chrono::{DateTime, Local};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::models::{MergedUtterance, SessionCategory, TranscriptStyle};
use crate::pipeline::gemini::SummaryOutput;

const MAX_SLUG_LEN: usize = 60;

/// Convert a Vietnamese/English title into a safe ASCII kebab-case slug (<= 60 chars).
#[must_use]
pub fn slugify_vi(title: &str) -> String {
    let mut slug = String::with_capacity(title.len().min(MAX_SLUG_LEN));
    let mut prev_dash = true;

    for ch in title.to_lowercase().chars() {
        if ch == 'đ' {
            push_slug_char(&mut slug, 'd', &mut prev_dash);
            continue;
        }
        for decomposed in ch.nfd() {
            if is_combining_mark(decomposed) {
                continue;
            }
            if decomposed.is_ascii_alphanumeric() {
                push_slug_char(&mut slug, decomposed, &mut prev_dash);
            } else if !prev_dash && !slug.is_empty() {
                if slug.len() < MAX_SLUG_LEN {
                    slug.push('-');
                }
                prev_dash = true;
            }
        }
    }

    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "untitled".to_string()
    } else {
        trimmed.to_string()
    }
}

fn push_slug_char(slug: &mut String, ch: char, prev_dash: &mut bool) {
    if slug.len() < MAX_SLUG_LEN {
        slug.push(ch);
        *prev_dash = false;
    }
}

/// Format a millisecond offset as `[MM:SS]` (or `[H:MM:SS]` when >= 1 hour).
#[must_use]
pub fn format_timestamp_mmss(ms: u64) -> String {
    let total_secs = ms / 1000;
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    let secs = total_secs % 60;

    if hours > 0 {
        format!("[{hours}:{mins:02}:{secs:02}]")
    } else {
        format!("[{mins:02}:{secs:02}]")
    }
}

/// Build the vault Markdown filename: `YYYY-MM-DD_HHmm_<slug>.md`.
#[must_use]
pub fn build_markdown_filename(created_at_local: &DateTime<Local>, title: &str) -> String {
    let date_prefix = created_at_local.format("%Y-%m-%d_%H%M");
    let slug = slugify_vi(title);
    format!("{date_prefix}_{slug}.md")
}

/// Format merged utterances as plain timestamped text for Stage 2 LLM summarization.
#[must_use]
pub fn format_transcript_for_llm(utterances: &[MergedUtterance]) -> String {
    let mut out = String::new();
    for utt in utterances {
        let ts = format_timestamp_mmss(utt.start_ms);
        let clean_text = collapse_inline_whitespace(&utt.text);
        let _ = writeln!(out, "- {ts} {}: {clean_text}", utt.speaker);
    }
    out
}

/// Render the final Markdown document following `docs/SPEC.md` Section 6.
///
/// Supports both `Standard` (`## Full Transcript`) and `ObsidianCallout`
/// (`> [!note]- Full Transcript`) without ever emitting `<details>`.
#[must_use]
pub fn render_markdown(
    title: &str,
    created_at_display: &str,
    duration_sec: i64,
    category: SessionCategory,
    summary: &SummaryOutput,
    utterances: &[MergedUtterance],
    style: TranscriptStyle,
) -> String {
    let mut md = String::with_capacity(4096);
    let safe_title = title.trim();
    let display_title = if safe_title.is_empty() {
        "Untitled Session"
    } else {
        safe_title
    };
    let yaml_title = escape_yaml_double_quoted(display_title);
    let duration_label = format_duration_label(duration_sec);
    let tags_yaml = format_tags_yaml(&summary.tags, category);

    // YAML Frontmatter
    let _ = writeln!(md, "---");
    let _ = writeln!(md, "title: \"{yaml_title}\"");
    let _ = writeln!(md, "date: {created_at_display}");
    let _ = writeln!(md, "duration: \"{duration_label}\"");
    let _ = writeln!(md, "type: {}", category.as_str());
    let _ = writeln!(md, "tags: [{tags_yaml}]");
    let _ = writeln!(md, "---\n");

    // Title
    let _ = writeln!(md, "# {display_title}\n");

    // TL;DR
    let _ = writeln!(md, "## Tóm tắt nhanh (TL;DR)");
    if summary.tldr.is_empty() {
        let _ = writeln!(md, "- Chưa có tóm tắt.");
    } else {
        for bullet in &summary.tldr {
            let cleaned = strip_leading_bullet(bullet);
            if !cleaned.is_empty() {
                let _ = writeln!(md, "- {cleaned}");
            }
        }
    }
    md.push('\n');

    // Action Items
    let _ = writeln!(md, "## Action Items");
    if summary.action_items.is_empty() {
        let _ = writeln!(md, "- Không có action item cụ thể.");
    } else {
        for item in &summary.action_items {
            let cleaned = strip_leading_checkbox(item);
            if !cleaned.is_empty() {
                let _ = writeln!(md, "- [ ] {cleaned}");
            }
        }
    }
    md.push('\n');

    // Detailed Content
    let _ = writeln!(md, "## Nội dung chi tiết");
    let detailed = summary.detailed_markdown.trim();
    if detailed.is_empty() {
        let _ = writeln!(md, "_Chưa có nội dung chi tiết._");
    } else {
        let _ = writeln!(md, "{detailed}");
    }
    md.push('\n');

    // Full Transcript (Standard vs Obsidian Callout — never `<details>`)
    match style {
        TranscriptStyle::Standard => {
            let _ = writeln!(md, "## Full Transcript");
            if utterances.is_empty() {
                let _ = writeln!(md, "_Không có lời thoại được ghi nhận._");
            } else {
                for utt in utterances {
                    let ts = format_timestamp_mmss(utt.start_ms);
                    let clean_text = collapse_inline_whitespace(&utt.text);
                    let _ = writeln!(md, "- **{ts} {}:** {clean_text}", utt.speaker);
                }
            }
        }
        TranscriptStyle::ObsidianCallout => {
            let _ = writeln!(md, "> [!note]- Full Transcript");
            if utterances.is_empty() {
                let _ = writeln!(md, "> _Không có lời thoại được ghi nhận._");
            } else {
                for utt in utterances {
                    let ts = format_timestamp_mmss(utt.start_ms);
                    let clean_text = collapse_inline_whitespace(&utt.text);
                    let _ = writeln!(md, "> - **{ts} {}:** {clean_text}", utt.speaker);
                }
            }
        }
    }

    md
}

/// Delete raw `mic.pcm` and `sys.pcm` from a session's `audio_dir`.
///
/// Architecture Invariant #6: Call ONLY after **100% of chunks** for the session
/// have reached `completed` status.
pub fn delete_raw_pcm_files(audio_dir: &Path) {
    for filename in ["mic.pcm", "sys.pcm"] {
        let path = audio_dir.join(filename);
        if path.exists() {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn escape_yaml_double_quoted(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\r', '\n'], " ")
}

fn format_duration_label(duration_sec: i64) -> String {
    let secs = duration_sec.max(0);
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        let mins = (secs + 30) / 60;
        format!("{mins}m")
    } else {
        let hours = secs / 3600;
        let rem_mins = ((secs % 3600) + 30) / 60;
        if rem_mins == 0 {
            format!("{hours}h")
        } else {
            format!("{hours}h {rem_mins}m")
        }
    }
}

fn format_tags_yaml(tags: &[String], category: SessionCategory) -> String {
    let cleaned: Vec<String> = tags
        .iter()
        .map(|t| {
            t.trim()
                .trim_start_matches('#')
                .replace([',', '[', ']', '\r', '\n'], "")
                .trim()
                .to_string()
        })
        .filter(|t| !t.is_empty())
        .collect();

    if cleaned.is_empty() {
        category.as_str().to_string()
    } else {
        cleaned.join(", ")
    }
}

fn strip_leading_bullet(s: &str) -> &str {
    let t = s.trim();
    t.strip_prefix("- ")
        .or_else(|| t.strip_prefix("* "))
        .or_else(|| t.strip_prefix("• "))
        .unwrap_or(t)
        .trim()
}

fn strip_leading_checkbox(s: &str) -> &str {
    let t = strip_leading_bullet(s);
    t.strip_prefix("[ ] ")
        .or_else(|| t.strip_prefix("[x] "))
        .or_else(|| t.strip_prefix("[X] "))
        .unwrap_or(t)
        .trim()
}

fn collapse_inline_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn sample_summary() -> SummaryOutput {
        SummaryOutput {
            tldr: vec!["Chốt kiến trúc Tauri v2 + Rust".to_string()],
            action_items: vec![
                "- [ ] Kiểm thử WASAPI drift (@Nam)".to_string(),
                "Cấu hình Gemini Paid Tier (@Lan)".to_string(),
            ],
            detailed_markdown: "### [00:00 - 12:30] Kiến trúc Audio Engine\nChi tiết QPC drift."
                .to_string(),
            tags: vec!["rust".to_string(), "backend".to_string()],
        }
    }

    fn sample_utterances() -> Vec<MergedUtterance> {
        vec![
            MergedUtterance {
                id: "mic_001".to_string(),
                speaker: "Bạn".to_string(),
                start_ms: 5_000,
                end_ms: 14_000,
                text: "Chào mọi người, bắt đầu họp nhé.".to_string(),
            },
            MergedUtterance {
                id: "sys_001".to_string(),
                speaker: "Người khác".to_string(),
                start_ms: 18_000,
                end_ms: 28_000,
                text: "Ok hôm nay mình review API pipeline.".to_string(),
            },
        ]
    }

    #[test]
    fn slugifies_vietnamese_titles_and_caps_at_60_chars() {
        assert_eq!(
            slugify_vi("Họp Đánh Giá Kiến Trúc Backend & API v2!"),
            "hop-danh-gia-kien-truc-backend-api-v2"
        );
        assert_eq!(slugify_vi("!!!"), "untitled");

        let long =
            "Đây là một tiêu đề cực kỳ dài dùng để kiểm tra giới hạn sáu mươi ký tự của slug";
        let slug = slugify_vi(long);
        assert!(slug.len() <= 60, "Slug too long: {}", slug.len());
        assert!(!slug.ends_with('-'));
    }

    #[test]
    fn formats_mmss_and_hmmss_timestamps() {
        assert_eq!(format_timestamp_mmss(5_000), "[00:05]");
        assert_eq!(format_timestamp_mmss(750_000), "[12:30]");
        assert_eq!(format_timestamp_mmss(3_665_000), "[1:01:05]");
    }

    #[test]
    fn builds_spec_markdown_filename() {
        let dt = Local
            .with_ymd_and_hms(2027, 1, 1, 14, 5, 0)
            .single()
            .expect("valid local datetime");
        assert_eq!(
            build_markdown_filename(&dt, "Họp định kỳ tuần 1"),
            "2027-01-01_1405_hop-dinh-ky-tuan-1.md"
        );
    }

    #[test]
    fn renders_standard_markdown_format() {
        let md = render_markdown(
            "Họp kỹ thuật",
            "2027-01-01 14:00",
            2700,
            SessionCategory::Meeting,
            &sample_summary(),
            &sample_utterances(),
            TranscriptStyle::Standard,
        );
        assert!(md.contains("title: \"Họp kỹ thuật\""));
        assert!(md.contains("duration: \"45m\""));
        assert!(md.contains("type: meeting"));
        assert!(md.contains("tags: [rust, backend]"));
        assert!(md.contains("- [ ] Kiểm thử WASAPI drift (@Nam)"));
        assert!(!md.contains("- [ ] - [ ]"));
        assert!(
            md.contains("## Full Transcript\n- **[00:05] Bạn:** Chào mọi người, bắt đầu họp nhé.")
        );
        assert!(md.contains("- **[00:18] Người khác:** Ok hôm nay mình review API pipeline."));
        assert!(!md.contains("<details>"));
    }

    #[test]
    fn renders_obsidian_callout_format_without_details_tag() {
        let md = render_markdown(
            "Bài giảng Rust",
            "2027-01-01 14:00",
            1800,
            SessionCategory::Lecture,
            &sample_summary(),
            &sample_utterances(),
            TranscriptStyle::ObsidianCallout,
        );
        assert!(md.contains("type: lecture"));
        assert!(md.contains(
            "> [!note]- Full Transcript\n> - **[00:05] Bạn:** Chào mọi người, bắt đầu họp nhé."
        ));
        assert!(md.contains("> - **[00:18] Người khác:** Ok hôm nay mình review API pipeline."));
        assert!(!md.contains("<details>"));
        assert!(!md.contains("## Full Transcript"));
    }
}
