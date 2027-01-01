#!/usr/bin/env python3
"""Spike 1 benchmark tool: emit probe chirps and measure QPC clock drift via oaconvolve."""

from __future__ import annotations

import argparse
import io
import math
import sys
import time
import wave
from pathlib import Path

import numpy as np
from scipy.signal import find_peaks, hilbert, oaconvolve
from scipy.signal.windows import tukey

EMIT_SAMPLE_RATE = 48_000
PCM_SAMPLE_RATE = 16_000
CHIRP_DURATION_SEC = 0.25
CHIRP_F0_HZ = 1_000.0
CHIRP_F1_HZ = 4_000.0
LEAD_SILENCE_SEC = 0.25  # Wake idle DAC/Bluetooth endpoints cleanly before chirp starts
TAIL_SILENCE_SEC = 0.05
SYS_CHUNK_SECONDS = 300  # 5-minute streaming blocks -> < 40 MB RAM even on 60+ min files
MIC_SEARCH_HALF_WIN_SEC = 0.5  # Search +/- 500 ms around each clean loopback beep timestamp


def generate_chirp(sample_rate: int, duration: float = CHIRP_DURATION_SEC) -> np.ndarray:
    """Generate a Tukey-tapered linear FM chirp (1 kHz -> 4 kHz)."""
    n = int(round(sample_rate * duration))
    t = np.arange(n, dtype=np.float64) / float(sample_rate)
    sweep_rate = (CHIRP_F1_HZ - CHIRP_F0_HZ) / duration
    phase = 2.0 * math.pi * (CHIRP_F0_HZ * t + 0.5 * sweep_rate * t * t)
    window = tukey(n, alpha=0.1)
    return np.sin(phase) * window


def make_reference_template() -> np.ndarray:
    """Build zero-mean unit-norm float32 matched-filter chirp template at 16 kHz."""
    ref = generate_chirp(PCM_SAMPLE_RATE)
    ref = ref - np.mean(ref)
    return (ref / np.linalg.norm(ref)).astype(np.float32)


def build_wav_bytes(volume: float = 0.7) -> bytes:
    """Build an in-memory 48 kHz mono 16-bit WAV buffer with silent lead-in/tail."""
    chirp = generate_chirp(EMIT_SAMPLE_RATE) * float(np.clip(volume, 0.05, 1.0))
    lead = np.zeros(int(round(EMIT_SAMPLE_RATE * LEAD_SILENCE_SEC)), dtype=np.float64)
    tail = np.zeros(int(round(EMIT_SAMPLE_RATE * TAIL_SILENCE_SEC)), dtype=np.float64)
    signal = np.concatenate([lead, chirp, tail])
    pcm_i16 = np.clip(np.round(signal * 32767.0), -32768, 32767).astype("<i2")

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(EMIT_SAMPLE_RATE)
        wf.writeframes(pcm_i16.tobytes())
    return buf.getvalue()


def cmd_emit(args: argparse.Namespace) -> int:
    """Emit `count` chirp probes spaced by `interval` seconds through Windows default speakers."""
    if args.count <= 0:
        print("Error: --count must be > 0", file=sys.stderr)
        return 2
    if args.interval <= 0:
        print("Error: --interval must be > 0", file=sys.stderr)
        return 2

    try:
        import winsound
    except ImportError:
        print("Error: 'emit' requires Windows (winsound stdlib module).", file=sys.stderr)
        return 2

    wav_bytes = build_wav_bytes(volume=args.volume)
    play_flags = winsound.SND_MEMORY | winsound.SND_NODEFAULT
    start_t = time.monotonic()

    print(
        f"[emit] Playing {args.count} chirps (1kHz->4kHz, {CHIRP_DURATION_SEC:.2f}s) "
        f"every {args.interval:.1f}s..."
    )
    for i in range(args.count):
        target_t = start_t + i * args.interval
        remaining = target_t - time.monotonic()
        if remaining > 0:
            time.sleep(remaining)
        elapsed = time.monotonic() - start_t
        print(f"[emit] Beep {i + 1}/{args.count} at t={elapsed:.2f}s", flush=True)
        try:
            winsound.PlaySound(wav_bytes, play_flags)
        except RuntimeError as exc:
            print(
                f"[emit] Warning: PlaySound failed on beep {i + 1}/{args.count}: {exc}",
                file=sys.stderr,
            )

    time.sleep(0.5)
    print("[emit] Done.")
    return 0


def pcm_sample_count(path: Path) -> int:
    """Return total number of signed 16-bit mono samples in a raw PCM file."""
    return path.stat().st_size // 2


def read_pcm_slice(path: Path, start_sample: int, num_samples: int) -> np.ndarray:
    """Read a slice of signed 16-bit LE PCM samples as float32 in [-1.0, 1.0]."""
    total = pcm_sample_count(path)
    start = max(0, min(start_sample, total))
    count = max(0, min(num_samples, total - start))
    if count == 0:
        return np.empty(0, dtype=np.float32)
    with path.open("rb") as fh:
        fh.seek(start * 2)
        raw = np.fromfile(fh, dtype="<i2", count=count)
    return raw.astype(np.float32) / np.float32(32768.0)


def refine_peak_subsample(corr: np.ndarray, peak_idx: int) -> float:
    """Refine peak index using local Hilbert envelope + 3-point parabolic interpolation."""
    half_win = 64
    lo = max(0, peak_idx - half_win)
    hi = min(len(corr), peak_idx + half_win + 1)
    local = corr[lo:hi].astype(np.float64)
    env = np.abs(hilbert(local))
    k = int(np.argmax(env))

    if 0 < k < len(env) - 1:
        y0, y1, y2 = float(env[k - 1]), float(env[k]), float(env[k + 1])
        denom = y0 - 2.0 * y1 + y2
        delta = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-12 else 0.0
        delta = float(np.clip(delta, -0.5, 0.5))
        return float(lo + k) + delta
    return float(lo + k)


def detect_sys_chirps_streaming_ms(
    path: Path,
    ref: np.ndarray,
    expected_count: int,
    min_sep_sec: float,
) -> list[float]:
    """Scan `sys.pcm` in bounded 5-minute chunks via `oaconvolve` to keep RAM low on 60+ min files."""
    total_samples = pcm_sample_count(path)
    ref_len = len(ref)
    if total_samples < ref_len:
        return []

    ref_rev = ref[::-1]
    chunk_step = SYS_CHUNK_SECONDS * PCM_SAMPLE_RATE
    min_sep_samples = max(1, int(round(min_sep_sec * PCM_SAMPLE_RATE)))

    # Collect (global_sample_exact, height) candidates across all chunks.
    candidates: list[tuple[float, float]] = []
    global_max = 0.0
    mad_samples: list[float] = []

    offset = 0
    while offset + ref_len <= total_samples:
        read_len = min(chunk_step + ref_len - 1, total_samples - offset)
        chunk = read_pcm_slice(path, offset, read_len)
        if len(chunk) < ref_len:
            break

        corr = oaconvolve(chunk, ref_rev, mode="valid")
        abs_corr = np.abs(corr)
        chunk_max = float(np.max(abs_corr))
        if chunk_max > global_max:
            global_max = chunk_max

        stride = max(1, len(abs_corr) // 20_000)
        mad_samples.append(float(np.median(abs_corr[::stride])) * 1.4826)

        if chunk_max > 1e-5:
            local_thresh = max(1e-4, 0.05 * chunk_max)
            peaks, props = find_peaks(abs_corr, distance=min_sep_samples, height=local_thresh)
            for p, h in zip(peaks, props["peak_heights"]):
                exact_local = refine_peak_subsample(corr, int(p))
                candidates.append((float(offset) + exact_local, float(h)))

        offset += chunk_step

    if global_max <= 1e-6 or not candidates:
        return []

    mad_sigma = float(np.median(mad_samples)) if mad_samples else 0.0
    threshold = max(10.0 * mad_sigma, 0.15 * global_max, 1e-4)

    # Filter by global threshold and merge any duplicates near chunk boundaries.
    filtered = [(pos, h) for pos, h in candidates if h >= threshold]
    filtered.sort(key=lambda item: item[0])

    merged: list[tuple[float, float]] = []
    for pos, h in filtered:
        if merged and (pos - merged[-1][0]) < min_sep_samples:
            if h > merged[-1][1]:
                merged[-1] = (pos, h)
        else:
            merged.append((pos, h))

    if len(merged) > expected_count:
        merged_top = sorted(merged, key=lambda item: item[1], reverse=True)[:expected_count]
        merged_top.sort(key=lambda item: item[0])
        print(
            f"[measure] Note: {path} had {len(merged)} peaks above threshold; "
            f"selected top {expected_count} by correlation height."
        )
        merged = merged_top

    return [pos * 1000.0 / float(PCM_SAMPLE_RATE) for pos, _ in merged]


def detect_mic_chirps_guided_ms(
    mic_path: Path,
    ref: np.ndarray,
    sys_times_ms: list[float],
) -> list[float | None]:
    """Detect each chirp in `mic.pcm` within a localized +/-500 ms window around each `sys` beep.

    Searching locally around the clean digital loopback timestamp makes detection immune to
    cough/desk-bump bursts during 10-minute silent intervals, Windows mic AGC dips, and
    multi-GB memory usage on 60-minute recordings.
    """
    total_samples = pcm_sample_count(mic_path)
    ref_len = len(ref)
    ref_rev = ref[::-1]
    half_win_samples = int(round(MIC_SEARCH_HALF_WIN_SEC * PCM_SAMPLE_RATE))

    results: list[float | None] = []
    for s_ms in sys_times_ms:
        center = int(round(s_ms * PCM_SAMPLE_RATE / 1000.0))
        win_start = max(0, center - half_win_samples)
        win_end = min(total_samples, center + half_win_samples + ref_len)
        if win_end - win_start < ref_len:
            results.append(None)
            continue

        segment = read_pcm_slice(mic_path, win_start, win_end - win_start)
        if len(segment) < ref_len:
            results.append(None)
            continue

        corr = oaconvolve(segment, ref_rev, mode="valid")
        env = np.abs(hilbert(corr.astype(np.float64)))
        peak_idx = int(np.argmax(env))
        peak_val = float(env[peak_idx])

        # Robust local noise floor outside +/- 15 ms around the peak.
        excl = int(round(0.015 * PCM_SAMPLE_RATE))
        mask = np.ones(len(env), dtype=bool)
        mask[max(0, peak_idx - excl) : min(len(env), peak_idx + excl + 1)] = False
        noise_floor = float(np.median(env[mask])) * 1.4826 if np.any(mask) else 0.0

        # Require clear matched-filter SNR (> 6x local floor and non-silent energy).
        if peak_val < max(6.0 * noise_floor, 1e-4):
            results.append(None)
            continue

        if 0 < peak_idx < len(env) - 1:
            y0, y1, y2 = float(env[peak_idx - 1]), float(env[peak_idx]), float(env[peak_idx + 1])
            denom = y0 - 2.0 * y1 + y2
            delta = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-12 else 0.0
            delta = float(np.clip(delta, -0.5, 0.5))
            exact_sample = float(win_start + peak_idx) + delta
        else:
            exact_sample = float(win_start + peak_idx)

        results.append(exact_sample * 1000.0 / float(PCM_SAMPLE_RATE))

    return results


def cmd_measure(args: argparse.Namespace) -> int:
    """Detect probe chirps in `sys.pcm` and `mic.pcm` and compute relative clock drift."""
    if args.count <= 0:
        print("Error: --count must be > 0", file=sys.stderr)
        return 2
    if args.interval is not None and args.interval <= 0:
        print("Error: --interval must be > 0", file=sys.stderr)
        return 2

    sys_path = Path(args.sys)
    mic_path = Path(args.mic)

    for path in (sys_path, mic_path):
        if not path.is_file():
            print(f"Error: PCM file not found: {path}", file=sys.stderr)
            return 2

    min_sep_sec = max(2.0, 0.5 * args.interval) if args.interval is not None else 2.0
    sys_dur = pcm_sample_count(sys_path) / float(PCM_SAMPLE_RATE)
    mic_dur = pcm_sample_count(mic_path) / float(PCM_SAMPLE_RATE)

    print(f"[measure] Scanning {sys_path} ({sys_dur:.2f}s) and {mic_path} ({mic_dur:.2f}s)")

    ref = make_reference_template()
    sys_times = detect_sys_chirps_streaming_ms(sys_path, ref, args.count, min_sep_sec)

    if len(sys_times) != args.count:
        print(f"[measure] Detected beeps: sys={len(sys_times)}/{args.count}")
        print(f"  sys peaks (s): {[round(t / 1000.0, 3) for t in sys_times]}")
        print("[measure] RESULT: FAIL (missing probe beeps in sys.pcm)")
        return 1

    mic_raw = detect_mic_chirps_guided_ms(mic_path, ref, sys_times)
    mic_found = sum(1 for t in mic_raw if t is not None)
    print(f"[measure] Detected beeps: sys={len(sys_times)}/{args.count}, mic={mic_found}/{args.count}")

    if mic_found != args.count:
        print(f"  sys peaks (s): {[round(t / 1000.0, 3) for t in sys_times]}")
        print(
            f"  mic peaks (s): {[round(t / 1000.0, 3) if t is not None else None for t in mic_raw]}"
        )
        print("[measure] RESULT: FAIL (missing probe beeps in mic.pcm)")
        return 1

    mic_times = [t for t in mic_raw if t is not None]
    offsets_ms = [m - s for s, m in zip(sys_times, mic_times)]
    baseline_offset = offsets_ms[0]
    drifts_ms = [off - baseline_offset for off in offsets_ms]
    max_abs_drift = max(abs(d) for d in drifts_ms)

    print()
    print(f"{'Beep':>4} | {'sys (s)':>10} | {'mic (s)':>10} | {'offset (ms)':>12} | {'drift (ms)':>11}")
    print("-" * 59)
    for idx, (s_ms, m_ms, off_ms, drift_ms) in enumerate(
        zip(sys_times, mic_times, offsets_ms, drifts_ms), start=1
    ):
        print(
            f"{idx:>4} | {s_ms / 1000.0:>10.3f} | {m_ms / 1000.0:>10.3f} | "
            f"{off_ms:>+12.3f} | {drift_ms:>+11.3f}"
        )

    print()
    print(f"[measure] Baseline acoustic offset (beep #1): {baseline_offset:+.3f} ms")
    print(
        f"[measure] Max |drift|: {max_abs_drift:.3f} ms "
        f"(PASS criterion: < {args.max_drift_ms:.1f} ms)"
    )

    if max_abs_drift < args.max_drift_ms:
        print("[measure] RESULT: PASS")
        return 0

    print("[measure] RESULT: FAIL (drift exceeded threshold)")
    return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Spike 1 benchmark: emit probe chirps and measure mic/sys clock drift."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    emit_p = sub.add_parser("emit", help="Play periodic linear FM chirps on default speakers.")
    emit_p.add_argument("--count", type=int, default=4, help="Number of chirps to emit (default: 4)")
    emit_p.add_argument(
        "--interval",
        type=float,
        default=50.0,
        help="Interval between chirps in seconds (default: 50)",
    )
    emit_p.add_argument(
        "--volume",
        type=float,
        default=0.7,
        help="Playback amplitude in (0.05, 1.0] (default: 0.7)",
    )
    emit_p.set_defaults(func=cmd_emit)

    meas_p = sub.add_parser(
        "measure", help="Detect chirps in sys.pcm and mic.pcm via oaconvolve and measure drift."
    )
    meas_p.add_argument(
        "--count", type=int, default=4, help="Expected number of chirps (default: 4)"
    )
    meas_p.add_argument(
        "--interval",
        type=float,
        default=None,
        help="Optional emit interval in seconds to tighten minimum peak separation",
    )
    meas_p.add_argument(
        "--sys", default="sys.pcm", help="Path to system loopback PCM (default: sys.pcm)"
    )
    meas_p.add_argument(
        "--mic", default="mic.pcm", help="Path to microphone PCM (default: mic.pcm)"
    )
    meas_p.add_argument(
        "--max-drift-ms",
        type=float,
        default=20.0,
        help="Maximum allowed |drift| in ms for PASS (default: 20.0)",
    )
    meas_p.set_defaults(func=cmd_measure)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
