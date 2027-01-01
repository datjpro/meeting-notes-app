//! Dual-stream transcript merger and Echo Bleed deduplicator.
//!
//! Enforces Architecture Invariants #4 (fixed labels `"Bạn"` / `"Người khác"`)
//! and #7 (remove overlapping `mic` echo bleed only for utterances with >= 5 words
//! and >= 70% token overlap with concurrent `sys` utterances).

use std::collections::HashSet;

use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::models::{MergedUtterance, SegmentMeta};

pub const SPEAKER_MIC: &str = "Bạn";
pub const SPEAKER_SYS: &str = "Người khác";

/// Time overlap tolerance around segment boundaries (±500ms).
const OVERLAP_TOLERANCE_MS: u64 = 500;
/// Minimum word count on `mic` before Echo Bleed removal may trigger (Invariant #7).
const ECHO_BLEED_MIN_WORDS: usize = 5;
/// Overlap ratio threshold in percent (`>= 70%`).
const ECHO_BLEED_THRESHOLD_PCT: usize = 70;

/// Normalize Vietnamese/English text into lowercase ASCII-like alphanumeric tokens
/// (`đ`/`Đ` -> `d`, strip Unicode combining marks).
#[must_use]
pub fn tokenize_normalized(text: &str) -> Vec<String> {
    let mut normalized = String::with_capacity(text.len());
    for ch in text.to_lowercase().chars() {
        if ch == 'đ' {
            normalized.push('d');
        } else {
            for decomposed in ch.nfd() {
                if !is_combining_mark(decomposed) {
                    normalized.push(decomposed);
                }
            }
        }
    }

    normalized
        .split(|c: char| !c.is_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Merge independent `mic` and `sys` transcribed segments into a chronologically
/// sorted transcript while deduplicating speaker echo bleed from `mic`.
#[must_use]
pub fn merge_and_deduplicate(
    mic_segments: &[(SegmentMeta, String)],
    sys_segments: &[(SegmentMeta, String)],
) -> Vec<MergedUtterance> {
    // Pre-filter and tokenize `sys` segments once.
    let mut sys_entries: Vec<(&SegmentMeta, &str, Vec<String>)> =
        Vec::with_capacity(sys_segments.len());
    for (meta, raw_text) in sys_segments {
        let trimmed = raw_text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let tokens = tokenize_normalized(trimmed);
        sys_entries.push((meta, trimmed, tokens));
    }

    let mut merged: Vec<MergedUtterance> =
        Vec::with_capacity(mic_segments.len() + sys_entries.len());

    // Add all non-empty `sys` utterances as "Người khác".
    for &(meta, text, _) in &sys_entries {
        merged.push(MergedUtterance {
            id: meta.id.clone(),
            speaker: SPEAKER_SYS.to_string(),
            start_ms: meta.start_ms,
            end_ms: meta.end_ms,
            text: text.to_string(),
        });
    }

    // Evaluate each non-empty `mic` utterance against overlapping `sys` utterances.
    for (meta, raw_text) in mic_segments {
        let trimmed = raw_text.trim();
        if trimmed.is_empty() {
            continue;
        }

        let mic_tokens = tokenize_normalized(trimmed);
        if mic_tokens.len() >= ECHO_BLEED_MIN_WORDS
            && is_echo_bleed(meta, &mic_tokens, &sys_entries)
        {
            continue;
        }

        merged.push(MergedUtterance {
            id: meta.id.clone(),
            speaker: SPEAKER_MIC.to_string(),
            start_ms: meta.start_ms,
            end_ms: meta.end_ms,
            text: trimmed.to_string(),
        });
    }

    // Sort ascending by `start_ms`; tie-break `sys` before `mic`, then `end_ms`, then `id`.
    merged.sort_by(|a, b| {
        a.start_ms
            .cmp(&b.start_ms)
            .then_with(|| speaker_sort_rank(&a.speaker).cmp(&speaker_sort_rank(&b.speaker)))
            .then_with(|| a.end_ms.cmp(&b.end_ms))
            .then_with(|| a.id.cmp(&b.id))
    });

    merged
}

fn speaker_sort_rank(speaker: &str) -> u8 {
    if speaker == SPEAKER_SYS {
        0
    } else {
        1
    }
}

fn ranges_overlap_with_tolerance(a_start: u64, a_end: u64, b_start: u64, b_end: u64) -> bool {
    let a_lo = a_start.saturating_sub(OVERLAP_TOLERANCE_MS);
    let a_hi = a_end.saturating_add(OVERLAP_TOLERANCE_MS);
    b_start <= a_hi && a_lo <= b_end
}

fn is_echo_bleed(
    mic_meta: &SegmentMeta,
    mic_tokens: &[String],
    sys_entries: &[(&SegmentMeta, &str, Vec<String>)],
) -> bool {
    if mic_tokens.len() < ECHO_BLEED_MIN_WORDS {
        return false;
    }

    let mut overlapping_sys_tokens: HashSet<&str> = HashSet::new();
    for (sys_meta, _, sys_tokens) in sys_entries {
        if ranges_overlap_with_tolerance(
            mic_meta.start_ms,
            mic_meta.end_ms,
            sys_meta.start_ms,
            sys_meta.end_ms,
        ) {
            for tok in sys_tokens {
                overlapping_sys_tokens.insert(tok.as_str());
            }
        }
    }

    if overlapping_sys_tokens.is_empty() {
        return false;
    }

    let matched = mic_tokens
        .iter()
        .filter(|tok| overlapping_sys_tokens.contains(tok.as_str()))
        .count();

    // Exact integer comparison for `matched / total >= 0.70`.
    matched * 100 >= mic_tokens.len() * ECHO_BLEED_THRESHOLD_PCT
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(id: &str, start_ms: u64, end_ms: u64) -> SegmentMeta {
        SegmentMeta {
            id: id.to_string(),
            start_ms,
            end_ms,
            audio_path: format!("{id}.mp3"),
        }
    }

    #[test]
    fn four_word_mic_utterance_with_100_percent_overlap_is_kept() {
        let sys = vec![(
            seg("sys_001", 10_000, 15_000),
            "Vâng đúng rồi ạ, hôm nay họp backend".to_string(),
        )];
        let mic = vec![(
            seg("mic_001", 10_200, 12_000),
            "Vâng đúng rồi ạ".to_string(), // 4 words, 100% overlap
        )];

        let out = merge_and_deduplicate(&mic, &sys);
        assert_eq!(out.len(), 2);
        assert!(out
            .iter()
            .any(|u| u.id == "mic_001" && u.speaker == SPEAKER_MIC));
    }

    #[test]
    fn five_word_mic_utterance_with_80_percent_overlap_is_removed() {
        let sys = vec![(
            seg("sys_001", 10_000, 16_000),
            "Chúng ta sẽ deploy API lên production ngay hôm nay".to_string(),
        )];
        let mic = vec![(
            seg("mic_001", 10_300, 15_500),
            // 5 tokens: ["chung", "ta", "se", "deploy", "ngay"] -> 5/5, or tweak 1 word for 4/5 = 80%:
            "Chúng ta sẽ deploy dịch".to_string(),
        )];

        let out = merge_and_deduplicate(&mic, &sys);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "sys_001");
        assert_eq!(out[0].speaker, SPEAKER_SYS);
    }

    #[test]
    fn five_word_mic_utterance_with_60_percent_overlap_is_kept() {
        let sys = vec![(
            seg("sys_001", 10_000, 16_000),
            "Chúng ta sẽ deploy API lên production".to_string(),
        )];
        let mic = vec![(
            seg("mic_001", 10_200, 15_000),
            // 5 words: 3 match ("chung", "ta", "deploy"), 2 differ ("kiem", "tra") -> 3/5 = 60% < 70%
            "Chúng ta kiểm tra deploy".to_string(),
        )];

        let out = merge_and_deduplicate(&mic, &sys);
        assert_eq!(out.len(), 2);
        assert!(out
            .iter()
            .any(|u| u.id == "mic_001" && u.speaker == SPEAKER_MIC));
    }

    #[test]
    fn non_overlapping_five_word_mic_utterance_is_kept() {
        let sys = vec![(
            seg("sys_001", 1_000, 5_000),
            "Hôm nay kiểm tra kiến trúc hệ thống".to_string(),
        )];
        let mic = vec![(
            seg("mic_001", 10_000, 14_000),
            "Hôm nay kiểm tra kiến trúc hệ thống".to_string(),
        )];

        let out = merge_and_deduplicate(&mic, &sys);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, "sys_001");
        assert_eq!(out[1].id, "mic_001");
    }

    #[test]
    fn sorts_by_start_ms_with_sys_before_mic_tiebreaker_and_skips_empty() {
        let sys = vec![
            (seg("sys_001", 5_000, 8_000), "Câu hệ thống".to_string()),
            (seg("sys_002", 9_000, 10_000), "   ".to_string()),
        ];
        let mic = vec![
            (seg("mic_001", 5_000, 7_000), "Ok".to_string()),
            (seg("mic_002", 1_000, 2_000), "Bắt đầu".to_string()),
        ];

        let out = merge_and_deduplicate(&mic, &sys);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].id, "mic_002");
        assert_eq!(out[1].id, "sys_001");
        assert_eq!(out[2].id, "mic_001");
    }
}
