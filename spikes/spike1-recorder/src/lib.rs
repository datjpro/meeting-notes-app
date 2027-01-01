//! Pure audio resampling, QPC timestamp conversion, and clock-drift compensation
//! logic for Spike 1 (platform-independent, no Windows dependencies).

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
pub const TARGET_SAMPLE_RATE_F64: f64 = 16_000.0;
pub const HNS_PER_SEC: u128 = 10_000_000;
pub const GAP_THRESHOLD_SAMPLES: f64 = 800.0; // 50 ms at 16 kHz
pub const DRIFT_GAIN: f64 = 0.00001;
pub const MIN_RATE_ADJUST: f64 = 0.998;
pub const MAX_RATE_ADJUST: f64 = 1.002;

/// Audio sample formats supported from WASAPI shared-mode mix formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleFormat {
    F32,
    I16,
    I32,
}

impl SampleFormat {
    /// Number of bytes per channel sample.
    #[must_use]
    pub const fn bytes_per_sample(self) -> usize {
        match self {
            Self::F32 | Self::I32 => 4,
            Self::I16 => 2,
        }
    }
}

/// Convert raw QueryPerformanceCounter ticks to 100-nanosecond units (`u128`).
#[must_use]
pub fn qpc_ticks_to_100ns(ticks: u64, freq: u64) -> u128 {
    if freq == 0 {
        return 0;
    }
    (u128::from(ticks) * HNS_PER_SEC) / u128::from(freq)
}

/// Expected number of output samples (16 kHz) between `t0_100ns` and `qpc_100ns`.
/// May be negative if `qpc_100ns < t0_100ns`.
#[must_use]
pub fn expected_samples_f64(t0_100ns: u128, qpc_100ns: u128) -> f64 {
    let delta_100ns = if qpc_100ns >= t0_100ns {
        (qpc_100ns - t0_100ns) as f64
    } else {
        -((t0_100ns - qpc_100ns) as f64)
    };
    delta_100ns * (TARGET_SAMPLE_RATE_F64 / (HNS_PER_SEC as f64))
}

/// Non-negative expected output sample count at `qpc_100ns` (used for stop tail-padding).
#[must_use]
pub fn expected_samples_u64(t0_100ns: u128, qpc_100ns: u128) -> u64 {
    if qpc_100ns <= t0_100ns {
        return 0;
    }
    let delta = qpc_100ns - t0_100ns;
    ((delta * u128::from(TARGET_SAMPLE_RATE)) / HNS_PER_SEC) as u64
}

/// Elapsed time in seconds between `t0_100ns` and `qpc_100ns` (clamped at 0.0).
#[must_use]
pub fn elapsed_seconds(t0_100ns: u128, qpc_100ns: u128) -> f64 {
    if qpc_100ns <= t0_100ns {
        return 0.0;
    }
    (qpc_100ns - t0_100ns) as f64 / (HNS_PER_SEC as f64)
}

/// Convert a sample count at 16 kHz to milliseconds.
#[must_use]
pub fn samples_to_ms(samples: f64) -> f64 {
    samples * 1000.0 / TARGET_SAMPLE_RATE_F64
}

/// Compute clock drift in output samples: positive means stream is behind wall-clock QPC.
#[must_use]
pub fn compute_drift(expected_samples: f64, samples_written: u64) -> f64 {
    expected_samples - (samples_written as f64)
}

/// Compute clamped resampling rate adjustment for both positive and negative drift.
///
/// - Positive drift (behind QPC) -> `rate_adjust < 1.0` -> smaller input step -> more output samples.
/// - Negative drift (ahead of QPC) -> `rate_adjust > 1.0` -> larger input step -> fewer output samples.
#[must_use]
pub fn compute_rate_adjust(drift: f64) -> f64 {
    if !drift.is_finite() {
        return 1.0;
    }
    (1.0 - drift * DRIFT_GAIN).clamp(MIN_RATE_ADJUST, MAX_RATE_ADJUST)
}

/// Action returned by [`DriftController::on_packet`] for a captured audio packet.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DriftDecision {
    /// Zero samples (16 kHz) to write before resampling this packet.
    pub pad_zeros: u64,
    /// Whether this packet triggered a loopback/capture discontinuity gap (> 50 ms).
    pub is_gap: bool,
    /// Whether the resampler carryover buffer must be reset before processing this packet.
    pub reset_resampler: bool,
    /// Clamped resampling step multiplier to apply to this packet.
    pub rate_adjust: f64,
    /// Measured drift in output samples (after alignment/gap padding if applied).
    pub drift_samples: f64,
}

/// Stateful per-stream clock-drift and initial-alignment controller.
#[derive(Debug, Clone)]
pub struct DriftController {
    aligned: bool,
    gap_count: u64,
    last_drift: f64,
    last_rate_adjust: f64,
}

impl Default for DriftController {
    fn default() -> Self {
        Self::new()
    }
}

impl DriftController {
    #[must_use]
    pub const fn new() -> Self {
        Self {
            aligned: false,
            gap_count: 0,
            last_drift: 0.0,
            last_rate_adjust: 1.0,
        }
    }

    /// Evaluate a packet's QPC timestamp (`None` when `TIMESTAMP_ERROR` is set or QPC is invalid).
    pub fn on_packet(
        &mut self,
        t0_100ns: u128,
        qpc_100ns: Option<u128>,
        samples_written: u64,
    ) -> DriftDecision {
        let Some(qpc) = qpc_100ns else {
            self.last_rate_adjust = 1.0;
            return DriftDecision {
                pad_zeros: 0,
                is_gap: false,
                reset_resampler: false,
                rate_adjust: 1.0,
                drift_samples: self.last_drift,
            };
        };

        let expected = expected_samples_f64(t0_100ns, qpc);
        let drift = compute_drift(expected, samples_written);

        if !self.aligned {
            self.aligned = true;
            if drift > 0.0 {
                let pad = drift.round() as u64;
                let residual = drift - (pad as f64);
                self.last_drift = residual;
                self.last_rate_adjust = 1.0;
                return DriftDecision {
                    pad_zeros: pad,
                    is_gap: false,
                    reset_resampler: false,
                    rate_adjust: 1.0,
                    drift_samples: residual,
                };
            }
            let rate_adjust = compute_rate_adjust(drift);
            self.last_drift = drift;
            self.last_rate_adjust = rate_adjust;
            return DriftDecision {
                pad_zeros: 0,
                is_gap: false,
                reset_resampler: false,
                rate_adjust,
                drift_samples: drift,
            };
        }

        if drift > GAP_THRESHOLD_SAMPLES {
            let pad = drift.round() as u64;
            let residual = drift - (pad as f64);
            self.gap_count += 1;
            self.last_drift = residual;
            self.last_rate_adjust = 1.0;
            return DriftDecision {
                pad_zeros: pad,
                is_gap: true,
                reset_resampler: true,
                rate_adjust: 1.0,
                drift_samples: residual,
            };
        }

        let rate_adjust = compute_rate_adjust(drift);
        self.last_drift = drift;
        self.last_rate_adjust = rate_adjust;
        DriftDecision {
            pad_zeros: 0,
            is_gap: false,
            reset_resampler: false,
            rate_adjust,
            drift_samples: drift,
        }
    }

    #[must_use]
    pub const fn is_aligned(&self) -> bool {
        self.aligned
    }

    #[must_use]
    pub const fn gap_count(&self) -> u64 {
        self.gap_count
    }

    #[must_use]
    pub const fn last_drift(&self) -> f64 {
        self.last_drift
    }

    #[must_use]
    pub const fn last_rate_adjust(&self) -> f64 {
        self.last_rate_adjust
    }
}

/// Linear interpolating resampler for Spike 1 that preserves leftover samples
/// and fractional position across consecutive packets.
///
/// NOTE: Spike 2 replaces this linear resampler with `rubato` for anti-aliased speech.
#[derive(Debug, Clone)]
pub struct Resampler {
    in_rate: f64,
    out_rate: f64,
    buf: Vec<f32>,
    pos: f64,
}

impl Resampler {
    /// Create a resampler from `in_rate` Hz to `out_rate` Hz.
    #[must_use]
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        assert!(in_rate > 0, "input sample rate must be > 0");
        assert!(out_rate > 0, "output sample rate must be > 0");
        Self {
            in_rate: f64::from(in_rate),
            out_rate: f64::from(out_rate),
            buf: Vec::new(),
            pos: 0.0,
        }
    }

    /// Resample `input` mono f32 frames using `rate_adjust`, appending `i16` samples to `out`.
    pub fn process(&mut self, input: &[f32], rate_adjust: f64, out: &mut Vec<i16>) {
        if input.is_empty() {
            return;
        }
        self.buf.extend_from_slice(input);

        let safe_adjust = if rate_adjust.is_finite() && rate_adjust > 0.0 {
            rate_adjust
        } else {
            1.0
        };
        let step = (self.in_rate / self.out_rate) * safe_adjust;

        while (self.pos as usize) + 1 < self.buf.len() {
            let idx = self.pos as usize;
            let frac = (self.pos - (idx as f64)) as f32;
            let s0 = self.buf[idx];
            let s1 = self.buf[idx + 1];
            let sample = s0 + (s1 - s0) * frac;
            out.push(f32_to_i16(sample));
            self.pos += step;
        }

        let consumed = (self.pos.floor() as usize).min(self.buf.len());
        if consumed > 0 {
            self.buf.drain(..consumed);
            self.pos -= consumed as f64;
        }
    }

    /// Clear carryover samples and reset fractional phase (called after a gap or reconnect).
    pub fn reset(&mut self) {
        self.buf.clear();
        self.pos = 0.0;
    }

    #[must_use]
    pub fn pending_samples(&self) -> usize {
        self.buf.len()
    }

    #[must_use]
    pub const fn pos(&self) -> f64 {
        self.pos
    }
}

/// Convert a normalized `f32` sample in `[-1.0, 1.0]` to signed 16-bit PCM.
#[must_use]
pub fn f32_to_i16(sample: f32) -> i16 {
    if !sample.is_finite() {
        return 0;
    }
    let clamped = sample.clamp(-1.0, 1.0);
    (clamped * f32::from(i16::MAX)).round() as i16
}

/// Decode interleaved little-endian PCM bytes (`F32`, `I16`, or `I32`) into mono `f32` frames.
pub fn decode_pcm_to_mono(bytes: &[u8], channels: usize, format: SampleFormat, out: &mut Vec<f32>) {
    out.clear();
    if channels == 0 || bytes.is_empty() {
        return;
    }
    let frame_bytes = channels * format.bytes_per_sample();
    if frame_bytes == 0 {
        return;
    }
    let num_frames = bytes.len() / frame_bytes;
    out.reserve(num_frames);

    match format {
        SampleFormat::F32 => {
            let inv_ch = 1.0 / (channels as f32);
            for frame in bytes.chunks_exact(frame_bytes) {
                let mut sum = 0.0f32;
                for ch in frame.as_chunks::<4>().0 {
                    let s = f32::from_le_bytes(*ch);
                    if s.is_finite() {
                        sum += s;
                    }
                }
                out.push(sum * inv_ch);
            }
        }
        SampleFormat::I16 => {
            const INV_I16: f32 = 1.0 / 32768.0;
            let scale = INV_I16 / (channels as f32);
            for frame in bytes.chunks_exact(frame_bytes) {
                let mut sum = 0.0f32;
                for ch in frame.as_chunks::<2>().0 {
                    let s = i16::from_le_bytes(*ch);
                    sum += f32::from(s);
                }
                out.push(sum * scale);
            }
        }
        SampleFormat::I32 => {
            const INV_I32: f64 = 1.0 / 2_147_483_648.0;
            let scale = INV_I32 / (channels as f64);
            for frame in bytes.chunks_exact(frame_bytes) {
                let mut sum = 0.0f64;
                for ch in frame.as_chunks::<4>().0 {
                    let s = i32::from_le_bytes(*ch);
                    sum += f64::from(s);
                }
                out.push((sum * scale) as f32);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_48k_to_16k_unity_rate() {
        let mut resampler = Resampler::new(48_000, TARGET_SAMPLE_RATE);
        let packet = vec![0.25f32; 480];
        let mut out = Vec::with_capacity(200);
        let mut total = 0usize;

        for _ in 0..6_000 {
            out.clear();
            resampler.process(&packet, 1.0, &mut out);
            total += out.len();
        }

        let diff = total.abs_diff(960_000);
        assert!(
            diff <= 2,
            "expected 960000 +/- 2 samples at rate_adjust=1.0, got {total}"
        );
    }

    #[test]
    fn resampler_48k_to_16k_rate_0_998() {
        let mut resampler = Resampler::new(48_000, TARGET_SAMPLE_RATE);
        let packet = vec![0.25f32; 480];
        let mut out = Vec::with_capacity(200);
        let mut total = 0usize;

        for _ in 0..6_000 {
            out.clear();
            resampler.process(&packet, 0.998, &mut out);
            total += out.len();
        }

        let diff = total.abs_diff(961_924);
        assert!(
            diff <= 2,
            "expected 961924 +/- 2 samples at rate_adjust=0.998, got {total}"
        );
    }

    #[test]
    fn rate_adjust_clamps_large_negative_drift_to_1_002() {
        assert!((compute_rate_adjust(-500.0) - MAX_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(-10_000.0) - MAX_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(-1e9) - MAX_RATE_ADJUST).abs() < 1e-12);
        // Also verify symmetric positive clamp and neutral point.
        assert!((compute_rate_adjust(500.0) - MIN_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(0.0) - 1.0).abs() < 1e-12);
        assert!((compute_rate_adjust(-100.0) - 1.001).abs() < 1e-12);
        assert!((compute_rate_adjust(100.0) - 0.999).abs() < 1e-12);
    }

    #[test]
    fn resampler_preserves_carryover_across_unaligned_packets() {
        let mut resampler = Resampler::new(44_100, TARGET_SAMPLE_RATE);
        let mut out = Vec::new();
        // Feed 1 second (44100 samples) split into awkward 441-sample packets (100 packets).
        let packet = vec![0.5f32; 441];
        for _ in 0..100 {
            resampler.process(&packet, 1.0, &mut out);
        }
        assert!(
            out.len().abs_diff(16_000) <= 2,
            "expected ~16000 samples for 1s at 44.1kHz, got {}",
            out.len()
        );
    }

    #[test]
    fn drift_controller_first_packet_alignment_not_gap() {
        let mut ctrl = DriftController::new();
        let t0: u128 = 1_000_000_000;
        // First packet arrives 3.0 seconds after t0 -> 48000 samples behind.
        let qpc = t0 + 3 * HNS_PER_SEC;
        let dec = ctrl.on_packet(t0, Some(qpc), 0);

        assert!(ctrl.is_aligned());
        assert_eq!(dec.pad_zeros, 48_000);
        assert!(!dec.is_gap);
        assert!(!dec.reset_resampler);
        assert_eq!(ctrl.gap_count(), 0);
        assert!((dec.rate_adjust - 1.0).abs() < 1e-12);
    }

    #[test]
    fn drift_controller_gap_detection_and_timestamp_error() {
        let mut ctrl = DriftController::new();
        let t0: u128 = 5_000_000_000;

        // First packet at t=0s aligns stream.
        let dec0 = ctrl.on_packet(t0, Some(t0), 0);
        assert_eq!(dec0.pad_zeros, 0);
        assert_eq!(ctrl.gap_count(), 0);

        // TIMESTAMP_ERROR -> ignore QPC, rate_adjust = 1.0.
        let dec_err = ctrl.on_packet(t0, None, 160);
        assert_eq!(dec_err.pad_zeros, 0);
        assert!(!dec_err.is_gap);
        assert!((dec_err.rate_adjust - 1.0).abs() < 1e-12);

        // Loopback resumes after 2 seconds of silence -> drift = 32000 - 160 > 800.
        let dec_gap = ctrl.on_packet(t0, Some(t0 + 2 * HNS_PER_SEC), 160);
        assert_eq!(dec_gap.pad_zeros, 31_840);
        assert!(dec_gap.is_gap);
        assert!(dec_gap.reset_resampler);
        assert_eq!(ctrl.gap_count(), 1);
    }

    #[test]
    fn decode_pcm_f32_and_i16_stereo_to_mono() {
        let mut mono = Vec::new();

        // F32 stereo: [0.5, -0.5] -> 0.0, [1.0, 0.5] -> 0.75
        let mut f32_bytes = Vec::new();
        for s in [0.5f32, -0.5, 1.0, 0.5] {
            f32_bytes.extend_from_slice(&s.to_le_bytes());
        }
        decode_pcm_to_mono(&f32_bytes, 2, SampleFormat::F32, &mut mono);
        assert_eq!(mono.len(), 2);
        assert!((mono[0] - 0.0).abs() < 1e-6);
        assert!((mono[1] - 0.75).abs() < 1e-6);

        // I16 stereo: [16384, 16384] -> 0.5, [-32768, 0] -> -0.5
        let mut i16_bytes = Vec::new();
        for s in [16384i16, 16384, -32768, 0] {
            i16_bytes.extend_from_slice(&s.to_le_bytes());
        }
        decode_pcm_to_mono(&i16_bytes, 2, SampleFormat::I16, &mut mono);
        assert_eq!(mono.len(), 2);
        assert!((mono[0] - 0.5).abs() < 1e-6);
        assert!((mono[1] - (-0.5)).abs() < 1e-6);
    }

    #[test]
    fn qpc_conversion_handles_large_values() {
        // 10 MHz clock, 100 days of ticks -> no u64 overflow in u128 math.
        let freq = 10_000_000u64;
        let ticks = 100 * 86_400 * freq;
        assert_eq!(qpc_ticks_to_100ns(ticks, freq), u128::from(ticks));

        // Non-10MHz clock (e.g., 3.579545 MHz)
        let ticks_1s = 3_579_545u64;
        assert_eq!(qpc_ticks_to_100ns(ticks_1s, 3_579_545), HNS_PER_SEC);
    }

    #[test]
    fn resampler_sine_wave_continuity_across_packet_boundaries() {
        let mut resampler = Resampler::new(48_000, TARGET_SAMPLE_RATE);
        let mut out = Vec::new();
        let freq = 440.0f64;
        let total_in = 48_000usize;
        let mut input = Vec::with_capacity(total_in);
        for i in 0..total_in {
            let t = (i as f64) / 48_000.0;
            input.push((2.0 * std::f64::consts::PI * freq * t).sin() as f32 * 0.5);
        }

        // Feed in odd-sized packets (479 frames) to force carryover across every boundary.
        for chunk in input.chunks(479) {
            resampler.process(chunk, 1.0, &mut out);
        }

        assert!(out.len().abs_diff(16_000) <= 2);
        for (k, &sample) in out.iter().enumerate() {
            let t = (k as f64) / 16_000.0;
            let expected = ((2.0 * std::f64::consts::PI * freq * t).sin() * 0.5 * 32767.0).round();
            let err = (f64::from(sample) - expected).abs();
            assert!(
                err <= 2.0,
                "sample {k} diverged at boundary: got {sample}, expected {expected}"
            );
        }

        resampler.reset();
        assert_eq!(resampler.pending_samples(), 0);
        assert!((resampler.pos() - 0.0).abs() < 1e-12);
    }

    #[test]
    fn drift_controller_threshold_boundary_and_negative_initial_drift() {
        // Negative initial drift (first packet slightly before t0) should not pad and clamps rate_adjust > 1.0.
        let mut ctrl = DriftController::new();
        let t0: u128 = 10 * HNS_PER_SEC;
        let dec = ctrl.on_packet(t0, Some(t0 - 100_000), 0); // -10ms = -160 samples
        assert!(ctrl.is_aligned());
        assert_eq!(dec.pad_zeros, 0);
        assert!(!dec.is_gap);
        assert!(dec.rate_adjust > 1.0 && dec.rate_adjust <= MAX_RATE_ADJUST);

        // Exact 800-sample drift (50ms) is NOT a gap (> 800 triggers gap).
        let mut ctrl2 = DriftController::new();
        let _ = ctrl2.on_packet(t0, Some(t0), 0);
        let at_limit = ctrl2.on_packet(t0, Some(t0 + 500_000), 0); // 50ms = 800 samples
        assert!(!at_limit.is_gap);
        assert_eq!(at_limit.pad_zeros, 0);
        assert_eq!(ctrl2.gap_count(), 0);

        // 801 samples (> 50ms) triggers gap + resampler reset.
        let over_limit = ctrl2.on_packet(t0, Some(t0 + 500_625), 0); // 801 samples
        assert!(over_limit.is_gap);
        assert!(over_limit.reset_resampler);
        assert_eq!(over_limit.pad_zeros, 801);
        assert_eq!(ctrl2.gap_count(), 1);
    }

    #[test]
    fn decode_i32_and_non_finite_safety() {
        let mut mono = Vec::new();
        let mut i32_bytes = Vec::new();
        for s in [i32::MAX / 2, i32::MAX / 2] {
            i32_bytes.extend_from_slice(&s.to_le_bytes());
        }
        decode_pcm_to_mono(&i32_bytes, 2, SampleFormat::I32, &mut mono);
        assert_eq!(mono.len(), 1);
        assert!((mono[0] - 0.5).abs() < 1e-5);

        assert_eq!(f32_to_i16(f32::NAN), 0);
        assert_eq!(f32_to_i16(f32::INFINITY), 0);
        assert!((compute_rate_adjust(f64::NAN) - 1.0).abs() < 1e-12);
    }
}
