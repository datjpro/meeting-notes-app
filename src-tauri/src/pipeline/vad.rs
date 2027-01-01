//! Pure-Rust adaptive-energy speech segmenter (VAD) and batch grouper for
//! 16kHz Mono signed 16-bit LE PCM recordings (`mic.pcm` / `sys.pcm`).

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::models::SegmentMeta;

/// Sample rate of raw recorded PCM streams (`16kHz` Mono `i16` LE).
pub const SAMPLE_RATE: usize = 16_000;
/// Analysis frame duration in milliseconds.
pub const FRAME_MS: u64 = 30;
/// Samples per 30ms frame at 16kHz.
pub const FRAME_SAMPLES: usize = (SAMPLE_RATE * FRAME_MS as usize) / 1000;
/// Bytes per 30ms frame (`i16` = 2 bytes per sample).
const FRAME_BYTES: usize = FRAME_SAMPLES * 2;

/// Minimum target utterance duration (10 seconds).
pub const MIN_SEG_MS: u64 = 10_000;
/// Maximum utterance duration before forced split (30 seconds).
pub const MAX_SEG_MS: u64 = 30_000;
/// Start of low-energy split search window inside continuous speech (15 seconds).
const SPLIT_SEARCH_START_MS: u64 = 15_000;

/// Speech hangover duration: 300ms (10 frames of 30ms).
const HANGOVER_FRAMES: usize = 10;
/// Pre-speech padding to keep initial plosives intact (90ms).
const PRE_SPEECH_PAD_FRAMES: usize = 3;
/// Short intra-utterance pause threshold for unconditional merging (600ms).
const SHORT_MERGE_GAP_FRAMES: usize = 20;
/// Maximum pause across which short utterances (<10s) may still be merged (3s).
const TARGET_MERGE_GAP_FRAMES: usize = 100;
/// Minimum segment length to keep (150ms = 5 frames).
const MIN_KEEP_FRAMES: usize = 5;

const MIN_SEG_FRAMES: usize = (MIN_SEG_MS / FRAME_MS) as usize;
const MAX_SEG_FRAMES: usize = (MAX_SEG_MS / FRAME_MS) as usize;
const SPLIT_SEARCH_START_FRAMES: usize = (SPLIT_SEARCH_START_MS / FRAME_MS) as usize;

/// Absolute normalized RMS floor below which audio is considered digital silence.
const ABSOLUTE_SILENCE_RMS: f32 = 0.004;

/// Default maximum cumulative audio per Gemini Stage 1 batch (12 minutes, inside 10–15m invariant).
pub const DEFAULT_MAX_BATCH_MS: u64 = 12 * 60 * 1000;

/// Speech segment detected in a single PCM stream with a deterministic fixed ID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VadSegment {
    pub id: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Segment a 16kHz Mono `i16` LE PCM file into 10–30 second utterances with fixed IDs.
///
/// Pure silence files (for example a muted mic or an imported lecture's empty `mic.pcm`)
/// return an empty `Vec`.
pub fn segment_pcm_file(pcm_path: &Path, prefix: &str) -> Result<Vec<VadSegment>> {
    if !pcm_path.exists() {
        return Ok(Vec::new());
    }

    let (frame_rms, total_samples) = compute_frame_rms(pcm_path)?;
    if frame_rms.is_empty() || total_samples == 0 {
        return Ok(Vec::new());
    }

    let max_rms = frame_rms.iter().copied().fold(0.0_f32, f32::max);
    if max_rms < ABSOLUTE_SILENCE_RMS {
        return Ok(Vec::new());
    }

    let (base_threshold, adaptive_mode) = estimate_speech_threshold(&frame_rms, max_rms);
    let raw_regions = detect_speech_regions(&frame_rms, base_threshold, max_rms, adaptive_mode);
    if raw_regions.is_empty() {
        return Ok(Vec::new());
    }

    let merged_short = merge_close_regions(&raw_regions, SHORT_MERGE_GAP_FRAMES);
    let targeted = coalesce_towards_target(&merged_short);
    let bounded = split_long_regions(&targeted, &frame_rms);

    let total_ms = (total_samples as u64 * 1000) / SAMPLE_RATE as u64;
    let mut segments = Vec::with_capacity(bounded.len());

    for (start_frame, end_frame) in bounded {
        if end_frame <= start_frame || (end_frame - start_frame) < MIN_KEEP_FRAMES {
            continue;
        }
        let seg_max_rms = frame_rms[start_frame..end_frame]
            .iter()
            .copied()
            .fold(0.0_f32, f32::max);
        if seg_max_rms < base_threshold {
            continue;
        }

        let start_ms = (start_frame as u64 * FRAME_MS).min(total_ms);
        let end_ms = (end_frame as u64 * FRAME_MS).min(total_ms);
        if end_ms <= start_ms {
            continue;
        }

        let id = format!("{prefix}_{:03}", segments.len() + 1);
        segments.push(VadSegment {
            id,
            start_ms,
            end_ms,
        });
    }

    Ok(segments)
}

/// Group speech segments into sequential Stage 1 batches bounded by `max_batch_ms`
/// of cumulative speech audio (defaults to 12 minutes if `max_batch_ms == 0`).
#[must_use]
pub fn group_segments_into_batches(
    segments: Vec<SegmentMeta>,
    max_batch_ms: u64,
) -> Vec<Vec<SegmentMeta>> {
    if segments.is_empty() {
        return Vec::new();
    }

    let cap_ms = if max_batch_ms == 0 {
        DEFAULT_MAX_BATCH_MS
    } else {
        max_batch_ms
    };

    let mut batches: Vec<Vec<SegmentMeta>> = Vec::new();
    let mut current_batch: Vec<SegmentMeta> = Vec::new();
    let mut current_ms: u64 = 0;

    for seg in segments {
        let seg_ms = seg.end_ms.saturating_sub(seg.start_ms);
        if !current_batch.is_empty() && current_ms.saturating_add(seg_ms) > cap_ms {
            batches.push(std::mem::take(&mut current_batch));
            current_ms = 0;
        }
        current_ms = current_ms.saturating_add(seg_ms);
        current_batch.push(seg);
    }

    if !current_batch.is_empty() {
        batches.push(current_batch);
    }

    batches
}

fn compute_frame_rms(pcm_path: &Path) -> Result<(Vec<f32>, usize)> {
    let file = File::open(pcm_path)
        .with_context(|| format!("Failed to open PCM file: {}", pcm_path.display()))?;
    let file_len = file.metadata().map(|m| m.len() as usize).unwrap_or(0);
    let est_frames = file_len / FRAME_BYTES + 1;

    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut frame_rms = Vec::with_capacity(est_frames);
    let mut buf = [0u8; FRAME_BYTES];
    let mut total_samples: usize = 0;

    loop {
        let bytes_read = read_full_or_eof(&mut reader, &mut buf)
            .with_context(|| format!("Failed reading PCM file: {}", pcm_path.display()))?;
        if bytes_read < 2 {
            break;
        }

        let sample_count = bytes_read / 2;
        total_samples += sample_count;

        let mut sum_sq = 0.0_f64;
        for chunk in buf[..sample_count * 2].as_chunks::<2>().0 {
            let sample = i16::from_le_bytes(*chunk) as f64 / 32_768.0;
            sum_sq += sample * sample;
        }
        let rms = (sum_sq / sample_count as f64).sqrt() as f32;
        frame_rms.push(rms);

        if bytes_read < FRAME_BYTES {
            break;
        }
    }

    Ok((frame_rms, total_samples))
}

fn read_full_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0;
    while total < buf.len() {
        match reader.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

fn estimate_speech_threshold(frame_rms: &[f32], max_rms: f32) -> (f32, bool) {
    let mut sorted = frame_rms.to_vec();
    sorted.sort_by(f32::total_cmp);

    let p20_idx = sorted.len() / 5;
    let p20 = sorted.get(p20_idx).copied().unwrap_or(0.0);

    // If the 20th percentile is far below peak energy, the file contains distinct
    // background pauses and speech -> use adaptive noise floor from the 20th percentile.
    // Otherwise energy is uniform (e.g., nonstop lecture or constant hiss) -> use an
    // absolute speech floor so continuous speech is never mistakenly suppressed.
    if p20 < max_rms * 0.35 {
        let threshold = (p20 * 2.5).max(ABSOLUTE_SILENCE_RMS).min(max_rms * 0.5);
        (threshold, true)
    } else {
        (ABSOLUTE_SILENCE_RMS * 1.5, false)
    }
}

fn detect_speech_regions(
    frame_rms: &[f32],
    base_threshold: f32,
    max_rms: f32,
    adaptive_mode: bool,
) -> Vec<(usize, usize)> {
    let mut regions: Vec<(usize, usize)> = Vec::new();
    let mut in_speech = false;
    let mut speech_start = 0usize;
    let mut hangover = 0usize;
    let mut dyn_noise = (base_threshold / 2.5).max(0.0005);

    for (idx, &rms) in frame_rms.iter().enumerate() {
        let threshold = if adaptive_mode {
            (dyn_noise * 2.5).max(base_threshold).min(max_rms * 0.5)
        } else {
            base_threshold
        };

        if rms >= threshold {
            if !in_speech {
                in_speech = true;
                speech_start = idx.saturating_sub(PRE_SPEECH_PAD_FRAMES);
            }
            hangover = HANGOVER_FRAMES;
        } else {
            if adaptive_mode && !in_speech {
                dyn_noise = dyn_noise * 0.98 + rms * 0.02;
            }
            if in_speech {
                if hangover > 0 {
                    hangover -= 1;
                } else {
                    regions.push((speech_start, idx));
                    in_speech = false;
                }
            }
        }
    }

    if in_speech {
        regions.push((speech_start, frame_rms.len()));
    }

    regions
}

fn merge_close_regions(regions: &[(usize, usize)], max_gap_frames: usize) -> Vec<(usize, usize)> {
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(regions.len());
    for &(start, end) in regions {
        if let Some(last) = merged.last_mut() {
            if start <= last.1.saturating_add(max_gap_frames) {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
}

fn coalesce_towards_target(regions: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::with_capacity(regions.len());
    for &(start, end) in regions {
        if let Some(last) = out.last_mut() {
            let cur_len = last.1.saturating_sub(last.0);
            let gap = start.saturating_sub(last.1);
            let combined_len = end.saturating_sub(last.0);
            if cur_len < MIN_SEG_FRAMES
                && gap <= TARGET_MERGE_GAP_FRAMES
                && combined_len <= MAX_SEG_FRAMES
            {
                last.1 = end;
                continue;
            }
        }
        out.push((start, end));
    }
    out
}

fn split_long_regions(regions: &[(usize, usize)], frame_rms: &[f32]) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::with_capacity(regions.len());

    for &(reg_start, reg_end) in regions {
        let mut cur_start = reg_start;
        while reg_end.saturating_sub(cur_start) > MAX_SEG_FRAMES {
            let search_lo = (cur_start + SPLIT_SEARCH_START_FRAMES).min(reg_end);
            let search_hi = (cur_start + MAX_SEG_FRAMES).min(reg_end);
            let split_at = find_lowest_energy_frame(frame_rms, search_lo, search_hi);
            out.push((cur_start, split_at));
            cur_start = split_at;
        }
        if cur_start < reg_end {
            out.push((cur_start, reg_end));
        }
    }

    out
}

/// Find the quietest boundary frame in `[search_lo..search_hi]` using a 3-frame
/// smoothed energy window to land cleanly on natural micro-pauses.
fn find_lowest_energy_frame(frame_rms: &[f32], search_lo: usize, search_hi: usize) -> usize {
    if search_lo >= search_hi {
        return search_hi;
    }

    let mut best_idx = search_hi;
    let mut best_energy = f32::INFINITY;
    let last_valid = search_hi.min(frame_rms.len());

    for idx in search_lo..last_valid {
        let prev = idx.checked_sub(1).and_then(|i| frame_rms.get(i)).copied();
        let cur = frame_rms[idx];
        let next = frame_rms.get(idx + 1).copied();

        let (sum, count) = match (prev, next) {
            (Some(p), Some(n)) => (p + cur + n, 3.0_f32),
            (Some(p), None) => (p + cur, 2.0_f32),
            (None, Some(n)) => (cur + n, 2.0_f32),
            (None, None) => (cur, 1.0_f32),
        };
        let avg = sum / count;
        if avg < best_energy {
            best_energy = avg;
            best_idx = idx;
        }
    }

    best_idx.max(search_lo + 1).min(search_hi)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;

    fn temp_pcm_path(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join("meeting-notes-vad-tests");
        let _ = std::fs::create_dir_all(&dir);
        dir.join(format!("{tag}_{}.pcm", uuid::Uuid::new_v4()))
    }

    fn write_samples(path: &Path, samples: &[i16]) {
        let mut f = File::create(path).expect("create temp pcm");
        let mut bytes = Vec::with_capacity(samples.len() * 2);
        for &s in samples {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        f.write_all(&bytes).expect("write temp pcm");
    }

    fn tone_samples(duration_ms: usize, amplitude: f32) -> Vec<i16> {
        let count = (SAMPLE_RATE * duration_ms) / 1000;
        (0..count)
            .map(|i| {
                let t = i as f32 / SAMPLE_RATE as f32;
                let v = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * amplitude;
                (v * 32_767.0) as i16
            })
            .collect()
    }

    #[test]
    fn pure_silence_returns_zero_segments() {
        let path = temp_pcm_path("silence");
        let samples = vec![0i16; SAMPLE_RATE * 10];
        write_samples(&path, &samples);

        let segs = segment_pcm_file(&path, "mic").expect("segment silence");
        let _ = std::fs::remove_file(&path);
        assert!(segs.is_empty(), "Expected 0 segments for pure silence");
    }

    #[test]
    fn continuous_speech_splits_cleanly_within_10_to_30s() {
        let path = temp_pcm_path("continuous_lecture");
        // 75 seconds of continuous speech with dips at 22s and 45s.
        let mut samples = tone_samples(75_000, 0.25);

        // Inject subtle energy dips at 22.0s (200ms) and 45.0s (200ms).
        for dip_sec in [22usize, 45usize] {
            let start = dip_sec * SAMPLE_RATE;
            let end = start + (SAMPLE_RATE / 5);
            for s in &mut samples[start..end] {
                *s = (*s as f32 * 0.08) as i16;
            }
        }
        write_samples(&path, &samples);

        let segs = segment_pcm_file(&path, "sys").expect("segment continuous speech");
        let _ = std::fs::remove_file(&path);

        assert!(
            segs.len() >= 3,
            "Expected >= 3 segments for 75s speech, got {}",
            segs.len()
        );
        for (idx, seg) in segs.iter().enumerate() {
            assert_eq!(seg.id, format!("sys_{:03}", idx + 1));
            let dur = seg.end_ms - seg.start_ms;
            assert!(
                dur <= MAX_SEG_MS,
                "Segment {} exceeded 30s limit: {}ms",
                seg.id,
                dur
            );
            if idx + 1 < segs.len() {
                assert!(
                    dur >= MIN_SEG_MS,
                    "Non-final segment {} shorter than 10s: {}ms",
                    seg.id,
                    dur
                );
            }
        }
        // First split should land right near the 22s low-energy dip.
        assert!(
            (segs[0].end_ms as i64 - 22_000).abs() <= 400,
            "Expected first split near 22000ms, got {}ms",
            segs[0].end_ms
        );
    }

    #[test]
    fn groups_segments_into_12_minute_batches() {
        let mut metas = Vec::new();
        // 50 segments * 20s each = 1000s (~16.67 min) -> should split into 2 batches at 12m (720s).
        for i in 0..50u64 {
            metas.push(SegmentMeta {
                id: format!("mic_{:03}", i + 1),
                start_ms: i * 20_000,
                end_ms: (i + 1) * 20_000,
                audio_path: format!("mic_{:03}.mp3", i + 1),
            });
        }

        let batches = group_segments_into_batches(metas, DEFAULT_MAX_BATCH_MS);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].len(), 36); // 36 * 20s = 720s = 12m
        assert_eq!(batches[1].len(), 14); // 14 * 20s = 280s
    }
}
