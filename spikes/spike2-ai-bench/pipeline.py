#!/usr/bin/env python3
"""Spike 2 AI Pipeline Benchmark CLI.

Implements the end-to-end post-processing pipeline specified in docs/SPEC.md Section 4
and docs/SPIKES.md (Spike 2):
  1. Silero VAD (with adaptive-energy RMS fallback) -> 10-30s segments with fixed IDs
  2. FFmpeg -> MP3 Mono 16kHz 32kbps
  3. 10-15 minute batching -> Gemini Flash Structured JSON Output [{id, text}]
  4. Strict ID validator + per-batch token/latency/ID-error telemetry
  5. Dual-stream merge ("Bạn" / "Người khác") + Echo Bleed dedup (>= 5 words, >= 70% overlap)
  6. Stage 2 text-only summarization -> Markdown export (Standard or Obsidian Callout)

Security invariant: Gemini API key is read ONLY from Windows Credential Manager
via `keyring.get_password("meeting-notes-app", "gemini_api_key")` (never `.env`).
"""

from __future__ import annotations

import argparse
import array
import base64
import concurrent.futures
import dataclasses
import datetime as dt
import getpass
import json
import math
import re
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Sequence

KEYRING_SERVICE = "meeting-notes-app"
KEYRING_USERNAME = "gemini_api_key"

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"
GEMINI_UPLOAD_BASE = "https://generativelanguage.googleapis.com/upload/v1beta"
INLINE_MAX_BYTES = 15 * 1024 * 1024

SAMPLE_RATE = 16_000
FRAME_MS = 30
FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) // 1000  # 480 samples
MIN_SEG_MS = 10_000
MAX_SEG_MS = 30_000
SPLIT_SEARCH_START_MS = 15_000
DEFAULT_BATCH_MS = 12 * 60 * 1000  # 12 minutes (inside 10-15 min invariant)

SPEAKER_MIC = "Bạn"
SPEAKER_SYS = "Người khác"
OVERLAP_TOLERANCE_MS = 500
ECHO_BLEED_MIN_WORDS = 5
ECHO_BLEED_THRESHOLD_PCT = 70


@dataclasses.dataclass(frozen=True)
class SegmentMeta:
    id: str
    start_ms: int
    end_ms: int
    audio_path: str = ""


@dataclasses.dataclass(frozen=True)
class TranscribedSegment:
    id: str
    text: str


@dataclasses.dataclass(frozen=True)
class MergedUtterance:
    id: str
    speaker: str
    start_ms: int
    end_ms: int
    text: str


@dataclasses.dataclass
class BatchMetric:
    batch_id: str
    source: str
    segment_count: int
    audio_sec: float
    mp3_kb: float
    prompt_tokens: int
    output_tokens: int
    total_tokens: int
    latency_sec: float
    id_errors: int
    succeeded: bool
    error: str | None = None


# ---------------------------------------------------------------------------
# Normalization, Tokenization, Echo Bleed Deduplication & Validation
# ---------------------------------------------------------------------------


def normalize_vi(text: str) -> str:
    """Normalize Vietnamese text: lowercase, đ/Đ -> d, strip NFD combining marks."""
    lowered = text.lower().replace("đ", "d")
    decomposed = unicodedata.normalize("NFD", lowered)
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return stripped


def tokenize_normalized(text: str) -> list[str]:
    """Tokenize text into normalized lowercase alphanumeric words."""
    norm = normalize_vi(text)
    return [tok for tok in re.split(r"[^a-z0-9]+", norm) if tok]


def slugify_vi(title: str, max_len: int = 60) -> str:
    """Convert title to ASCII kebab-case slug capped at `max_len` characters."""
    norm = normalize_vi(title)
    slug = re.sub(r"[^a-z0-9]+", "-", norm).strip("-")
    if len(slug) > max_len:
        slug = slug[:max_len].rstrip("-")
    return slug or "untitled"


def format_timestamp_mmss(ms: int) -> str:
    """Format milliseconds as `[MM:SS]` or `[H:MM:SS]`."""
    total_secs = max(0, int(ms // 1000))
    hours = total_secs // 3600
    mins = (total_secs % 3600) // 60
    secs = total_secs % 60
    if hours > 0:
        return f"[{hours}:{mins:02d}:{secs:02d}]"
    return f"[{mins:02d}:{secs:02d}]"


def _ranges_overlap(
    a_start: int, a_end: int, b_start: int, b_end: int, tolerance_ms: int = OVERLAP_TOLERANCE_MS
) -> bool:
    a_lo = max(0, a_start - tolerance_ms)
    a_hi = a_end + tolerance_ms
    return b_start <= a_hi and a_lo <= b_end


def merge_and_deduplicate(
    mic_segments: Sequence[tuple[SegmentMeta, str]],
    sys_segments: Sequence[tuple[SegmentMeta, str]],
) -> list[MergedUtterance]:
    """Merge independent `mic` ("Bạn") and `sys` ("Người khác") utterances.

    Echo Bleed removal rule (Architecture Invariant #7):
    Only applies to `mic` utterances with >= 5 normalized words.
    `overlap_ratio = matched_mic_tokens_in_overlapping_sys / total_mic_tokens`.
    If overlap_ratio >= 0.70 (exact integer check `matched * 100 >= total * 70`),
    drop that `mic` utterance. Utterances with <= 4 words are ALWAYS kept.
    """
    sys_entries: list[tuple[SegmentMeta, str, list[str]]] = []
    for meta, raw_text in sys_segments:
        trimmed = raw_text.strip()
        if not trimmed:
            continue
        sys_entries.append((meta, trimmed, tokenize_normalized(trimmed)))

    merged: list[MergedUtterance] = [
        MergedUtterance(
            id=meta.id,
            speaker=SPEAKER_SYS,
            start_ms=meta.start_ms,
            end_ms=meta.end_ms,
            text=text,
        )
        for meta, text, _ in sys_entries
    ]

    for meta, raw_text in mic_segments:
        trimmed = raw_text.strip()
        if not trimmed:
            continue
        mic_tokens = tokenize_normalized(trimmed)
        if len(mic_tokens) >= ECHO_BLEED_MIN_WORDS:
            overlapping_sys_tokens: set[str] = set()
            for sys_meta, _, sys_tokens in sys_entries:
                if _ranges_overlap(meta.start_ms, meta.end_ms, sys_meta.start_ms, sys_meta.end_ms):
                    overlapping_sys_tokens.update(sys_tokens)
            if overlapping_sys_tokens:
                matched = sum(1 for tok in mic_tokens if tok in overlapping_sys_tokens)
                if matched * 100 >= len(mic_tokens) * ECHO_BLEED_THRESHOLD_PCT:
                    continue

        merged.append(
            MergedUtterance(
                id=meta.id,
                speaker=SPEAKER_MIC,
                start_ms=meta.start_ms,
                end_ms=meta.end_ms,
                text=trimmed,
            )
        )

    merged.sort(
        key=lambda u: (
            u.start_ms,
            0 if u.speaker == SPEAKER_SYS else 1,
            u.end_ms,
            u.id,
        )
    )
    return merged


def validate_transcription_response(
    expected: Sequence[SegmentMeta],
    got: Sequence[TranscribedSegment | dict[str, Any]],
) -> list[TranscribedSegment]:
    """Strict Stage 1 ID validator: rejects missing, duplicate, or unknown IDs."""
    expected_ids = {seg.id for seg in expected}
    seen: dict[str, str] = {}

    for item in got:
        if isinstance(item, TranscribedSegment):
            seg_id = item.id.strip()
            seg_text = item.text.strip()
        elif isinstance(item, dict):
            raw_id = item.get("id")
            raw_text = item.get("text", "")
            if not isinstance(raw_id, str):
                raise ValueError(f"Invalid item without string 'id': {item!r}")
            seg_id = raw_id.strip()
            seg_text = str(raw_text).strip()
        else:
            raise ValueError(f"Unexpected response element type: {type(item).__name__}")

        if seg_id not in expected_ids:
            raise ValueError(f"Unexpected segment ID returned by Gemini: '{seg_id}'")
        if seg_id in seen:
            raise ValueError(f"Duplicate segment ID returned by Gemini: '{seg_id}'")
        seen[seg_id] = seg_text

    missing = [seg.id for seg in expected if seg.id not in seen]
    if missing:
        raise ValueError(f"Missing {len(missing)} segment ID(s): {', '.join(missing)}")

    return [TranscribedSegment(id=seg.id, text=seen[seg.id]) for seg in expected]


def group_segments_into_batches(
    segments: Sequence[SegmentMeta],
    max_batch_ms: int = DEFAULT_BATCH_MS,
) -> list[list[SegmentMeta]]:
    """Group segments into sequential batches bounded by cumulative speech duration."""
    if not segments:
        return []
    cap_ms = max_batch_ms if max_batch_ms > 0 else DEFAULT_BATCH_MS
    batches: list[list[SegmentMeta]] = []
    current: list[SegmentMeta] = []
    current_ms = 0

    for seg in segments:
        seg_ms = max(0, seg.end_ms - seg.start_ms)
        if current and current_ms + seg_ms > cap_ms:
            batches.append(current)
            current = []
            current_ms = 0
        current.append(seg)
        current_ms += seg_ms

    if current:
        batches.append(current)
    return batches


# ---------------------------------------------------------------------------
# VAD Segmentation (Silero VAD with adaptive-energy RMS fallback)
# ---------------------------------------------------------------------------


def _read_pcm_frame_rms(pcm_path: Path) -> tuple[list[float], int]:
    """Stream 16kHz Mono s16le PCM and compute 30ms frame RMS values."""
    frame_bytes = FRAME_SAMPLES * 2
    frame_rms: list[float] = []
    total_samples = 0

    with pcm_path.open("rb") as fh:
        while True:
            raw = fh.read(frame_bytes)
            if len(raw) < 2:
                break
            usable = len(raw) - (len(raw) % 2)
            samples = array.array("h")
            samples.frombytes(raw[:usable])
            if sys.byteorder != "little":
                samples.byteswap()
            count = len(samples)
            total_samples += count
            sum_sq = sum((s / 32768.0) ** 2 for s in samples)
            frame_rms.append(math.sqrt(sum_sq / count))
            if len(raw) < frame_bytes:
                break

    return frame_rms, total_samples


def _find_lowest_energy_frame(frame_rms: Sequence[float], lo: int, hi: int) -> int:
    if lo >= hi:
        return hi
    best_idx = hi
    best_val = float("inf")
    limit = min(hi, len(frame_rms))
    for idx in range(lo, limit):
        window = [frame_rms[idx]]
        if idx > 0:
            window.append(frame_rms[idx - 1])
        if idx + 1 < len(frame_rms):
            window.append(frame_rms[idx + 1])
        avg = sum(window) / len(window)
        if avg < best_val:
            best_val = avg
            best_idx = idx
    return min(hi, max(lo + 1, best_idx))


def _shape_regions_to_10_30s(
    raw_regions_ms: Sequence[tuple[int, int]],
    frame_rms: Sequence[float],
    total_ms: int,
    prefix: str,
) -> list[SegmentMeta]:
    """Merge close regions (<600ms), coalesce short regions (<10s), and split >30s cleanly."""
    if not raw_regions_ms:
        return []

    # 1. Merge regions with <600ms pause.
    merged: list[list[int]] = []
    for start, end in raw_regions_ms:
        if merged and start <= merged[-1][1] + 600:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])

    # 2. Coalesce short utterances (<10s) across pauses <= 3s when staying <= 30s.
    coalesced: list[list[int]] = []
    for start, end in merged:
        if coalesced:
            cur_len = coalesced[-1][1] - coalesced[-1][0]
            gap = start - coalesced[-1][1]
            combined = end - coalesced[-1][0]
            if cur_len < MIN_SEG_MS and gap <= 3_000 and combined <= MAX_SEG_MS:
                coalesced[-1][1] = end
                continue
        coalesced.append([start, end])

    # 3. Split any continuous region > 30s at the lowest-energy frame in [15s..30s].
    bounded: list[tuple[int, int]] = []
    for reg_start, reg_end in coalesced:
        cur = reg_start
        while reg_end - cur > MAX_SEG_MS:
            lo_frame = (cur + SPLIT_SEARCH_START_MS) // FRAME_MS
            hi_frame = min(reg_end, cur + MAX_SEG_MS) // FRAME_MS
            split_frame = _find_lowest_energy_frame(frame_rms, lo_frame, hi_frame)
            split_ms = min(reg_end, split_frame * FRAME_MS)
            if split_ms <= cur:
                split_ms = min(reg_end, cur + MAX_SEG_MS)
            bounded.append((cur, split_ms))
            cur = split_ms
        if cur < reg_end:
            bounded.append((cur, reg_end))

    segments: list[SegmentMeta] = []
    for start_ms, end_ms in bounded:
        clamped_start = min(start_ms, total_ms)
        clamped_end = min(end_ms, total_ms)
        if clamped_end - clamped_start < 150:
            continue
        segments.append(
            SegmentMeta(
                id=f"{prefix}_{len(segments) + 1:03d}",
                start_ms=clamped_start,
                end_ms=clamped_end,
            )
        )
    return segments


def segment_pcm_energy_fallback(pcm_path: Path, prefix: str) -> list[SegmentMeta]:
    """Adaptive-energy RMS speech segmenter (pure stdlib fallback)."""
    frame_rms, total_samples = _read_pcm_frame_rms(pcm_path)
    if not frame_rms or total_samples == 0:
        return []

    max_rms = max(frame_rms)
    abs_silence = 0.004
    if max_rms < abs_silence:
        return []

    sorted_rms = sorted(frame_rms)
    p20 = sorted_rms[len(sorted_rms) // 5]
    if p20 < max_rms * 0.35:
        base_threshold = min(max_rms * 0.5, max(abs_silence, p20 * 2.5))
        adaptive = True
    else:
        base_threshold = abs_silence * 1.5
        adaptive = False

    regions_ms: list[tuple[int, int]] = []
    in_speech = False
    speech_start = 0
    hangover = 0
    dyn_noise = max(0.0005, base_threshold / 2.5)

    for idx, rms in enumerate(frame_rms):
        threshold = (
            min(max_rms * 0.5, max(base_threshold, dyn_noise * 2.5))
            if adaptive
            else base_threshold
        )
        if rms >= threshold:
            if not in_speech:
                in_speech = True
                speech_start = max(0, idx - 3)
            hangover = 10  # 300ms hangover
        else:
            if adaptive and not in_speech:
                dyn_noise = dyn_noise * 0.98 + rms * 0.02
            if in_speech:
                if hangover > 0:
                    hangover -= 1
                else:
                    regions_ms.append((speech_start * FRAME_MS, idx * FRAME_MS))
                    in_speech = False

    if in_speech:
        regions_ms.append((speech_start * FRAME_MS, len(frame_rms) * FRAME_MS))

    total_ms = (total_samples * 1000) // SAMPLE_RATE
    return _shape_regions_to_10_30s(regions_ms, frame_rms, total_ms, prefix)


def segment_pcm_silero_or_fallback(pcm_path: Path, prefix: str) -> tuple[list[SegmentMeta], str]:
    """Run Silero VAD if available, gracefully falling back to adaptive-energy RMS VAD."""
    if not pcm_path.exists():
        return [], "missing"

    try:
        import torch  # type: ignore[import-not-found]
        from silero_vad import get_speech_timestamps, load_silero_vad  # type: ignore[import-not-found]

        frame_rms, total_samples = _read_pcm_frame_rms(pcm_path)
        if total_samples == 0 or not frame_rms or max(frame_rms) < 0.004:
            return [], "silero-vad"

        raw_bytes = pcm_path.read_bytes()
        usable = len(raw_bytes) - (len(raw_bytes) % 2)
        samples = array.array("h")
        samples.frombytes(raw_bytes[:usable])
        if sys.byteorder != "little":
            samples.byteswap()

        wav = torch.tensor(samples, dtype=torch.float32) / 32768.0
        model = load_silero_vad()
        speech_ts = get_speech_timestamps(
            wav,
            model,
            sampling_rate=SAMPLE_RATE,
            min_silence_duration_ms=600,
            speech_pad_ms=90,
            return_seconds=False,
        )
        regions_ms = [
            (int(ts["start"] * 1000 // SAMPLE_RATE), int(ts["end"] * 1000 // SAMPLE_RATE))
            for ts in speech_ts
        ]
        total_ms = (total_samples * 1000) // SAMPLE_RATE
        return _shape_regions_to_10_30s(regions_ms, frame_rms, total_ms, prefix), "silero-vad"
    except Exception as exc:
        print(
            f"[VAD] Silero VAD unavailable ({exc.__class__.__name__}: {exc}); "
            "using adaptive-energy RMS fallback."
        )
        return segment_pcm_energy_fallback(pcm_path, prefix), "energy-fallback"


# ---------------------------------------------------------------------------
# FFmpeg MP3 Mono 16kHz 32kbps Encoding
# ---------------------------------------------------------------------------


def slice_pcm_to_mp3(pcm_path: Path, start_ms: int, end_ms: int, out_mp3: Path) -> None:
    """Slice `[start_ms..end_ms]` from 16kHz Mono s16le PCM -> MP3 Mono 16kHz 32kbps."""
    if end_ms <= start_ms:
        raise ValueError(f"Invalid slice range: {start_ms}..{end_ms}")
    out_mp3.parent.mkdir(parents=True, exist_ok=True)

    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "s16le",
        "-ar",
        "16000",
        "-ac",
        "1",
        "-ss",
        f"{start_ms / 1000.0:.3f}",
        "-t",
        f"{(end_ms - start_ms) / 1000.0:.3f}",
        "-i",
        str(pcm_path),
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "32k",
        "-codec:a",
        "libmp3lame",
        str(out_mp3),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg failed encoding {out_mp3}: {proc.stderr.strip()}")


# ---------------------------------------------------------------------------
# Gemini REST API v1beta Client (Stage 1 Transcribe + Stage 2 Summarize)
# ---------------------------------------------------------------------------


def load_api_key_from_keyring() -> str:
    """Load Gemini API key strictly from Windows Credential Manager (`keyring`)."""
    try:
        import keyring  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "Missing `keyring` package. Install with `pip install keyring`."
        ) from exc

    key = keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME)
    if not key or not key.strip():
        raise RuntimeError(
            f"Gemini API key not found in Windows Credential Manager "
            f"(service='{KEYRING_SERVICE}', username='{KEYRING_USERNAME}'). "
            "Run `python pipeline.py --save-key` first."
        )
    return key.strip()


def save_api_key_to_keyring() -> None:
    """Prompt interactively and store Gemini API key in Windows Credential Manager."""
    try:
        import keyring  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "Missing `keyring` package. Install with `pip install keyring`."
        ) from exc

    api_key = getpass.getpass("Enter Gemini API Key (stored securely in Windows Credential Manager): ").strip()
    if not api_key:
        raise ValueError("API key cannot be empty.")
    keyring.set_password(KEYRING_SERVICE, KEYRING_USERNAME, api_key)
    print(f"Saved Gemini API key under service='{KEYRING_SERVICE}', username='{KEYRING_USERNAME}'.")


def _http_json_request(
    url: str,
    method: str = "POST",
    payload: dict[str, Any] | None = None,
    raw_body: bytes | None = None,
    content_type: str = "application/json",
    api_key: str | None = None,
    timeout_sec: int = 240,
) -> dict[str, Any]:
    data = raw_body if raw_body is not None else (
        json.dumps(payload).encode("utf-8") if payload is not None else None
    )
    req = urllib.request.Request(url, data=data, method=method)
    if api_key:
        req.add_header("x-goog-api-key", api_key)
    if data is not None:
        req.add_header("Content-Type", content_type)
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return json.loads(body) if body.strip() else {}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Gemini HTTP {exc.code}: {err_body[:300]}") from exc


def _upload_mp3_to_files_api(api_key: str, display_name: str, mp3_bytes: bytes) -> tuple[str, str]:
    boundary = f"spike2_boundary_{uuid.uuid4().hex}"
    meta_bytes = json.dumps({"file": {"display_name": display_name}}).encode("utf-8")
    body = (
        f"--{boundary}\r\n"
        "Content-Type: application/json; charset=UTF-8\r\n\r\n"
    ).encode("utf-8") + meta_bytes + (
        f"\r\n--{boundary}\r\n"
        "Content-Type: audio/mp3\r\n\r\n"
    ).encode("utf-8") + mp3_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")

    url = f"{GEMINI_UPLOAD_BASE}/files?uploadType=multipart"
    resp = _http_json_request(
        url,
        method="POST",
        raw_body=body,
        content_type=f"multipart/related; boundary={boundary}",
        api_key=api_key,
    )
    file_obj = resp.get("file", resp)
    return str(file_obj["name"]), str(file_obj["uri"])


def _delete_uploaded_file(api_key: str, file_name: str) -> None:
    clean = file_name.lstrip("/")
    url = f"{GEMINI_API_BASE}/{clean}"
    try:
        _http_json_request(url, method="DELETE", api_key=api_key, timeout_sec=30)
    except Exception:
        pass


def _strip_json_fence(text: str) -> str:
    stripped = text.strip()
    if stripped.startswith("```json") and stripped.endswith("```"):
        return stripped[7:-3].strip()
    if stripped.startswith("```") and stripped.endswith("```"):
        return stripped[3:-3].strip()
    return stripped


def _extract_gemini_text_and_usage(resp: dict[str, Any]) -> tuple[str, int, int, int]:
    candidates = resp.get("candidates") or []
    if not candidates:
        raise RuntimeError("Gemini response missing candidates")
    parts = candidates[0].get("content", {}).get("parts", [])
    text = "".join(p.get("text", "") for p in parts if isinstance(p, dict))
    usage = resp.get("usageMetadata", {})
    prompt_tokens = int(usage.get("promptTokenCount", 0))
    output_tokens = int(usage.get("candidatesTokenCount", 0))
    total_tokens = int(usage.get("totalTokenCount", prompt_tokens + output_tokens))
    return text, prompt_tokens, output_tokens, total_tokens


def transcribe_batch_with_metrics(
    api_key: str,
    model: str,
    batch_id: str,
    source: str,
    segments: Sequence[SegmentMeta],
    max_attempts: int = 2,
) -> tuple[list[TranscribedSegment], BatchMetric]:
    """Call Gemini Stage 1 for one batch, strictly validate IDs, and record benchmark metrics."""
    clean_model = model.removeprefix("models/").strip()
    total_bytes = sum(Path(s.audio_path).stat().st_size for s in segments)
    audio_sec = sum((s.end_ms - s.start_ms) / 1000.0 for s in segments)
    use_files_api = total_bytes > INLINE_MAX_BYTES

    prompt_tokens_acc = 0
    output_tokens_acc = 0
    total_tokens_acc = 0
    id_errors = 0
    t0 = time.perf_counter()
    last_err: Exception | None = None

    for _attempt in range(max_attempts):
        uploaded_names: list[str] = []
        try:
            id_list = ", ".join(s.id for s in segments)
            parts: list[dict[str, Any]] = [
                {
                    "text": (
                        f"Bóc băng luồng {source} gồm {len(segments)} đoạn thoại. "
                        f"Danh sách ID bắt buộc trả về đầy đủ và đúng thứ tự: [{id_list}]."
                    )
                }
            ]
            for seg in segments:
                mp3_bytes = Path(seg.audio_path).read_bytes()
                parts.append({"text": f"Segment ID: {seg.id}"})
                if use_files_api:
                    fname, furi = _upload_mp3_to_files_api(api_key, seg.id, mp3_bytes)
                    uploaded_names.append(fname)
                    parts.append({"file_data": {"mime_type": "audio/mp3", "file_uri": furi}})
                else:
                    parts.append(
                        {
                            "inline_data": {
                                "mime_type": "audio/mp3",
                                "data": base64.b64encode(mp3_bytes).decode("ascii"),
                            }
                        }
                    )

            payload = {
                "systemInstruction": {
                    "parts": [
                        {
                            "text": (
                                "Bạn là công cụ bóc băng tiếng Việt pha thuật ngữ kỹ thuật tiếng Anh. "
                                "Chép lời verbatim từng đoạn âm thanh tương ứng với Segment ID ngay trước nó. "
                                "Giữ nguyên thuật ngữ tiếng Anh. Không thêm, bớt hoặc gộp Segment ID. "
                                'Trả về "" nếu đoạn chỉ có nhiễu hoặc im lặng.'
                            )
                        }
                    ]
                },
                "contents": [{"role": "user", "parts": parts}],
                "generationConfig": {
                    "temperature": 0.1,
                    "responseMimeType": "application/json",
                    "responseSchema": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "id": {"type": "STRING"},
                                "text": {"type": "STRING"},
                            },
                            "required": ["id", "text"],
                        },
                    },
                },
            }

            url = f"{GEMINI_API_BASE}/models/{clean_model}:generateContent"
            resp = _http_json_request(url, method="POST", payload=payload, api_key=api_key)
            raw_text, p_tok, o_tok, t_tok = _extract_gemini_text_and_usage(resp)
            prompt_tokens_acc += p_tok
            output_tokens_acc += o_tok
            total_tokens_acc += t_tok

            parsed = json.loads(_strip_json_fence(raw_text))
            if not isinstance(parsed, list):
                raise ValueError("Gemini Stage 1 response is not a JSON array")

            validated = validate_transcription_response(segments, parsed)
            metric = BatchMetric(
                batch_id=batch_id,
                source=source,
                segment_count=len(segments),
                audio_sec=round(audio_sec, 2),
                mp3_kb=round(total_bytes / 1024.0, 2),
                prompt_tokens=prompt_tokens_acc,
                output_tokens=output_tokens_acc,
                total_tokens=total_tokens_acc,
                latency_sec=round(time.perf_counter() - t0, 2),
                id_errors=id_errors,
                succeeded=True,
            )
            return validated, metric
        except ValueError as exc:
            id_errors += 1
            last_err = exc
        except Exception as exc:
            last_err = exc
        finally:
            for fname in uploaded_names:
                _delete_uploaded_file(api_key, fname)

    metric = BatchMetric(
        batch_id=batch_id,
        source=source,
        segment_count=len(segments),
        audio_sec=round(audio_sec, 2),
        mp3_kb=round(total_bytes / 1024.0, 2),
        prompt_tokens=prompt_tokens_acc,
        output_tokens=output_tokens_acc,
        total_tokens=total_tokens_acc,
        latency_sec=round(time.perf_counter() - t0, 2),
        id_errors=id_errors,
        succeeded=False,
        error=str(last_err),
    )
    raise RuntimeError(f"Batch {batch_id} failed after {max_attempts} attempt(s): {last_err}")


def summarize_transcript(
    api_key: str,
    model: str,
    title: str,
    category: str,
    full_transcript: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Stage 2 text-only summarization."""
    clean_model = model.removeprefix("models/").strip()
    t0 = time.perf_counter()
    if not full_transcript.strip():
        return (
            {
                "tldr": ["Không phát hiện lời thoại trong bản ghi."],
                "action_items": [],
                "detailed_markdown": "",
                "tags": [category],
            },
            {"prompt_tokens": 0, "output_tokens": 0, "total_tokens": 0, "latency_sec": 0.0},
        )

    presets = {
        "meeting": (
            "Tóm tắt biên bản họp kỹ thuật bằng tiếng Việt (giữ nguyên thuật ngữ tiếng Anh): "
            "`tldr`, `action_items` (chuỗi thuần), `detailed_markdown` chia theo `### [MM:SS - MM:SS] Chủ đề`, `tags`."
        ),
        "lecture": (
            "Tóm tắt bài giảng bằng tiếng Việt: `tldr` cốt lõi, `action_items` (câu hỏi ôn tập/bài tập), "
            "`detailed_markdown` gồm thuật ngữ quan trọng + dàn ý theo `### [MM:SS - MM:SS] Phần`, `tags`."
        ),
        "interview": (
            "Tổng hợp buổi phỏng vấn khách quan bằng tiếng Việt: `tldr` đánh giá tổng quan, "
            "`action_items` bước tiếp theo, `detailed_markdown` gồm Điểm mạnh, Điểm cần lưu ý và hỏi-đáp theo `[MM:SS - MM:SS]`, `tags`."
        ),
    }

    payload = {
        "systemInstruction": {"parts": [{"text": presets.get(category, presets["meeting"])}]},
        "contents": [
            {
                "role": "user",
                "parts": [
                    {
                        "text": f"Tiêu đề: {title}\nPhân loại: {category}\n\n=== FULL TRANSCRIPT ===\n{full_transcript}"
                    }
                ],
            }
        ],
        "generationConfig": {
            "temperature": 0.2,
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "tldr": {"type": "ARRAY", "items": {"type": "STRING"}},
                    "action_items": {"type": "ARRAY", "items": {"type": "STRING"}},
                    "detailed_markdown": {"type": "STRING"},
                    "tags": {"type": "ARRAY", "items": {"type": "STRING"}},
                },
                "required": ["tldr", "action_items", "detailed_markdown", "tags"],
            },
        },
    }

    url = f"{GEMINI_API_BASE}/models/{clean_model}:generateContent"
    resp = _http_json_request(url, method="POST", payload=payload, api_key=api_key)
    raw_text, p_tok, o_tok, t_tok = _extract_gemini_text_and_usage(resp)
    summary = json.loads(_strip_json_fence(raw_text))
    metrics = {
        "prompt_tokens": p_tok,
        "output_tokens": o_tok,
        "total_tokens": t_tok,
        "latency_sec": round(time.perf_counter() - t0, 2),
    }
    return summary, metrics


# ---------------------------------------------------------------------------
# Markdown Export (Standard or Obsidian Callout — never `<details>`)
# ---------------------------------------------------------------------------


def render_markdown(
    title: str,
    created_at_display: str,
    duration_sec: int,
    category: str,
    summary: dict[str, Any],
    utterances: Sequence[MergedUtterance],
    style: str = "standard",
) -> str:
    safe_title = title.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
    duration_label = (
        f"{duration_sec}s"
        if duration_sec < 60
        else f"{round(duration_sec / 60)}m"
    )
    tags = [str(t).strip().lstrip("#") for t in summary.get("tags", []) if str(t).strip()]
    tags_yaml = ", ".join(tags) if tags else category

    lines = [
        "---",
        f'title: "{safe_title}"',
        f"date: {created_at_display}",
        f'duration: "{duration_label}"',
        f"type: {category}",
        f"tags: [{tags_yaml}]",
        "---",
        "",
        f"# {title}",
        "",
        "## Tóm tắt nhanh (TL;DR)",
    ]
    tldr = summary.get("tldr") or []
    lines.extend([f"- {str(item).lstrip('-*• ').strip()}" for item in tldr] or ["- Chưa có tóm tắt."])
    lines.extend(["", "## Action Items"])
    action_items = summary.get("action_items") or []
    if action_items:
        for item in action_items:
            cleaned = re.sub(r"^[-*•]?\s*(\[[ xX]\]\s*)?", "", str(item).strip())
            lines.append(f"- [ ] {cleaned}")
    else:
        lines.append("- Không có action item cụ thể.")

    lines.extend(
        [
            "",
            "## Nội dung chi tiết",
            str(summary.get("detailed_markdown", "")).strip() or "_Chưa có nội dung chi tiết._",
            "",
        ]
    )

    if style == "obsidian_callout":
        lines.append("> [!note]- Full Transcript")
        if utterances:
            for utt in utterances:
                ts = format_timestamp_mmss(utt.start_ms)
                clean_text = " ".join(utt.text.split())
                lines.append(f"> - **{ts} {utt.speaker}:** {clean_text}")
        else:
            lines.append("> _Không có lời thoại được ghi nhận._")
    else:
        lines.append("## Full Transcript")
        if utterances:
            for utt in utterances:
                ts = format_timestamp_mmss(utt.start_ms)
                clean_text = " ".join(utt.text.split())
                lines.append(f"- **{ts} {utt.speaker}:** {clean_text}")
        else:
            lines.append("_Không có lời thoại được ghi nhận._")

    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Spike 2 AI Pipeline Benchmark (VAD -> MP3 -> Gemini -> Merge -> Markdown)"
    )
    parser.add_argument("--save-key", action="store_true", help="Store Gemini API key in Windows Credential Manager and exit.")
    parser.add_argument("--mic", type=Path, help="Path to 16kHz Mono s16le mic.pcm")
    parser.add_argument("--sys", type=Path, help="Path to 16kHz Mono s16le sys.pcm")
    parser.add_argument("--title", default="Spike 2 Benchmark Session", help="Session title")
    parser.add_argument("--category", choices=["meeting", "lecture", "interview"], default="meeting")
    parser.add_argument("--model", default="gemini-2.5-flash", help="Gemini Flash model name")
    parser.add_argument("--batch-minutes", type=float, default=12.0, help="Target batch size in minutes (10-15m)")
    parser.add_argument("--style", choices=["standard", "obsidian_callout"], default="standard")
    parser.add_argument("--concurrency", type=int, default=2, help="Max concurrent Stage 1 Gemini calls (1-3)")
    parser.add_argument("--work-dir", type=Path, default=Path("work_mp3"), help="Directory for temporary MP3 slices")
    parser.add_argument("--out-dir", type=Path, default=Path("out"), help="Output directory for .md and benchmark metrics")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if args.save_key:
        save_api_key_to_keyring()
        return 0

    if not args.mic and not args.sys:
        print("Error: provide at least one of --mic or --sys PCM file.", file=sys.stderr)
        return 2

    api_key = load_api_key_from_keyring()
    concurrency = max(1, min(3, args.concurrency))
    batch_ms = int(args.batch_minutes * 60 * 1000)

    args.work_dir.mkdir(parents=True, exist_ok=True)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    duration_candidates: list[int] = []
    source_batches: list[tuple[str, str, list[SegmentMeta]]] = []

    for source, pcm_path in [("mic", args.mic), ("sys", args.sys)]:
        if not pcm_path:
            continue
        if not pcm_path.exists():
            print(f"[WARN] File not found, skipping {source}: {pcm_path}")
            continue
        duration_candidates.append(int(round(pcm_path.stat().st_size / 32_000.0)))
        vad_segs, engine = segment_pcm_silero_or_fallback(pcm_path, source)
        print(f"[VAD] {source}: {len(vad_segs)} segments (engine={engine})")

        encoded: list[SegmentMeta] = []
        for seg in vad_segs:
            out_mp3 = args.work_dir / f"{seg.id}.mp3"
            slice_pcm_to_mp3(pcm_path, seg.start_ms, seg.end_ms, out_mp3)
            encoded.append(
                SegmentMeta(
                    id=seg.id,
                    start_ms=seg.start_ms,
                    end_ms=seg.end_ms,
                    audio_path=str(out_mp3),
                )
            )
        batches = group_segments_into_batches(encoded, batch_ms)
        for idx, batch in enumerate(batches):
            source_batches.append((f"{source}_batch_{idx:02d}", source, batch))

    print(
        f"[Stage 1] Running {len(source_batches)} batch(es) on model={args.model} "
        f"with concurrency={concurrency}..."
    )

    mic_pairs: list[tuple[SegmentMeta, str]] = []
    sys_pairs: list[tuple[SegmentMeta, str]] = []
    batch_metrics: list[BatchMetric] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        future_map = {
            pool.submit(
                transcribe_batch_with_metrics,
                api_key,
                args.model,
                batch_id,
                source,
                batch,
            ): (batch_id, source, batch)
            for batch_id, source, batch in source_batches
        }
        for fut in concurrent.futures.as_completed(future_map):
            batch_id, source, batch = future_map[fut]
            transcribed, metric = fut.result()
            batch_metrics.append(metric)
            print(
                f"  -> {metric.batch_id}: segs={metric.segment_count}, "
                f"audio={metric.audio_sec:.1f}s, mp3={metric.mp3_kb:.1f}KB, "
                f"in_tok={metric.prompt_tokens}, out_tok={metric.output_tokens}, "
                f"latency={metric.latency_sec:.2f}s, id_errors={metric.id_errors}"
            )
            by_id = {item.id: item.text for item in transcribed}
            target_pairs = mic_pairs if source == "mic" else sys_pairs
            for seg in batch:
                target_pairs.append((seg, by_id.get(seg.id, "")))

    utterances = merge_and_deduplicate(mic_pairs, sys_pairs)
    full_transcript = "\n".join(
        f"- {format_timestamp_mmss(u.start_ms)} {u.speaker}: {' '.join(u.text.split())}"
        for u in utterances
    )
    print(f"[Merge] {len(utterances)} utterances after Echo Bleed deduplication.")

    summary, stage2_metrics = summarize_transcript(
        api_key, args.model, args.title, args.category, full_transcript
    )
    print(
        f"[Stage 2] Summarize: in_tok={stage2_metrics['prompt_tokens']}, "
        f"out_tok={stage2_metrics['output_tokens']}, latency={stage2_metrics['latency_sec']:.2f}s"
    )

    now = dt.datetime.now()
    duration_sec = max(duration_candidates) if duration_candidates else 0
    md_content = render_markdown(
        title=args.title,
        created_at_display=now.strftime("%Y-%m-%d %H:%M"),
        duration_sec=duration_sec,
        category=args.category,
        summary=summary,
        utterances=utterances,
        style=args.style,
    )
    md_filename = f"{now.strftime('%Y-%m-%d_%H%M')}_{slugify_vi(args.title)}.md"
    md_path = args.out_dir / md_filename
    md_path.write_text(md_content, encoding="utf-8")

    stage1_in = sum(m.prompt_tokens for m in batch_metrics)
    stage1_out = sum(m.output_tokens for m in batch_metrics)
    total_id_errors = sum(m.id_errors for m in batch_metrics)
    total_tokens = stage1_in + stage1_out + stage2_metrics["total_tokens"]
    projected_tokens_per_hour = (
        round(total_tokens / (duration_sec / 3600.0)) if duration_sec > 0 else 0
    )

    report = {
        "model": args.model,
        "duration_sec": duration_sec,
        "stage1_batches": [dataclasses.asdict(m) for m in sorted(batch_metrics, key=lambda m: m.batch_id)],
        "stage1_totals": {
            "prompt_tokens": stage1_in,
            "output_tokens": stage1_out,
            "id_errors": total_id_errors,
        },
        "stage2": stage2_metrics,
        "grand_total_tokens": total_tokens,
        "projected_tokens_per_hour": projected_tokens_per_hour,
        "markdown_path": str(md_path),
    }
    report_path = args.out_dir / "benchmark_metrics.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    print("\n=== SPIKE 2 BENCHMARK SUMMARY ===")
    print(f"Markdown exported : {md_path}")
    print(f"Metrics report    : {report_path}")
    print(f"Total ID errors   : {total_id_errors}")
    print(f"Grand total tokens: {total_tokens} (projected ~{projected_tokens_per_hour:,} tokens/hour)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
