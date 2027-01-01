//! Pure QPC timestamp conversion, clock-drift compensation, PCM decoding, and
//! VU meter RMS calculation (platform-independent, no Windows dependencies).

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

/// Non-negative expected output sample count at `qpc_100ns` (used for pause/stop tail-padding).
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
/// - Positive drift (behind QPC) -> `rate_adjust < 1.0` -> emit more output samples to catch up.
/// - Negative drift (ahead of QPC) -> `rate_adjust > 1.0` -> emit fewer output samples to slow down.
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

    /// Mark the next packet as an alignment boundary (e.g. immediately after Resume)
    /// so initial device-start latency aligns cleanly without incrementing `gap_count`.
    pub fn realign_next_packet(&mut self) {
        self.aligned = false;
        self.last_rate_adjust = 1.0;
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
    let frame_bytes = channels.saturating_mul(format.bytes_per_sample());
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

/// Compute normalized linear RMS level in `[0.0, 1.0]` for live VU meter display.
#[must_use]
pub fn compute_rms_level(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }

    let mut sum_sq = 0.0f64;
    let mut valid_count = 0usize;
    for &s in samples {
        if s.is_finite() {
            let v = f64::from(s);
            sum_sq += v * v;
            valid_count += 1;
        }
    }

    if valid_count == 0 {
        return 0.0;
    }

    let rms = (sum_sq / (valid_count as f64)).sqrt() as f32;
    if rms.is_finite() {
        rms.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_adjust_clamps_both_positive_and_negative_drift() {
        assert!((compute_rate_adjust(-500.0) - MAX_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(-10_000.0) - MAX_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(-1e9) - MAX_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(500.0) - MIN_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(10_000.0) - MIN_RATE_ADJUST).abs() < 1e-12);
        assert!((compute_rate_adjust(0.0) - 1.0).abs() < 1e-12);
        assert!((compute_rate_adjust(-100.0) - 1.001).abs() < 1e-12);
        assert!((compute_rate_adjust(100.0) - 0.999).abs() < 1e-12);
        assert!((compute_rate_adjust(f64::NAN) - 1.0).abs() < 1e-12);
        assert!((compute_rate_adjust(f64::INFINITY) - 1.0).abs() < 1e-12);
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
        assert!(!dec_err.reset_resampler);
        assert!((dec_err.rate_adjust - 1.0).abs() < 1e-12);

        // Loopback resumes after 2 seconds of silence -> drift = 32000 - 160 > 800.
        let dec_gap = ctrl.on_packet(t0, Some(t0 + 2 * HNS_PER_SEC), 160);
        assert_eq!(dec_gap.pad_zeros, 31_840);
        assert!(dec_gap.is_gap);
        assert!(dec_gap.reset_resampler);
        assert_eq!(ctrl.gap_count(), 1);
    }

    #[test]
    fn drift_controller_threshold_boundary_and_negative_initial_drift() {
        // Negative initial drift (first packet slightly before t0) should not pad and clamps > 1.0.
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
    fn decode_pcm_f32_i16_and_i32_to_mono() {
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

        // I32 stereo: [i32::MAX / 2, i32::MAX / 2] -> ~0.5
        let mut i32_bytes = Vec::new();
        for s in [i32::MAX / 2, i32::MAX / 2] {
            i32_bytes.extend_from_slice(&s.to_le_bytes());
        }
        decode_pcm_to_mono(&i32_bytes, 2, SampleFormat::I32, &mut mono);
        assert_eq!(mono.len(), 1);
        assert!((mono[0] - 0.5).abs() < 1e-5);

        // Non-finite conversion safety.
        assert_eq!(f32_to_i16(f32::NAN), 0);
        assert_eq!(f32_to_i16(f32::INFINITY), 0);
        assert_eq!(f32_to_i16(1.5), i16::MAX);
        assert_eq!(f32_to_i16(-1.5), -i16::MAX);
    }

    #[test]
    fn qpc_conversion_and_elapsed_math() {
        // 10 MHz clock, 100 days of ticks -> no u64 overflow in u128 math.
        let freq = 10_000_000u64;
        let ticks = 100 * 86_400 * freq;
        assert_eq!(qpc_ticks_to_100ns(ticks, freq), u128::from(ticks));

        // Non-10MHz clock (e.g., 3.579545 MHz).
        let ticks_1s = 3_579_545u64;
        assert_eq!(qpc_ticks_to_100ns(ticks_1s, 3_579_545), HNS_PER_SEC);
        assert_eq!(qpc_ticks_to_100ns(1234, 0), 0);

        // Elapsed & expected sample helpers.
        let t0 = 5 * HNS_PER_SEC;
        let t1 = 15 * HNS_PER_SEC;
        assert!((elapsed_seconds(t0, t1) - 10.0).abs() < 1e-12);
        assert!((elapsed_seconds(t1, t0) - 0.0).abs() < 1e-12);
        assert_eq!(expected_samples_u64(t0, t1), 160_000);
        assert_eq!(expected_samples_u64(t1, t0), 0);
    }

    #[test]
    fn compute_rms_level_handles_silence_signal_and_edge_cases() {
        assert!((compute_rms_level(&[]) - 0.0).abs() < 1e-7);
        assert!((compute_rms_level(&[0.0; 160]) - 0.0).abs() < 1e-7);
        assert!((compute_rms_level(&[0.5; 160]) - 0.5).abs() < 1e-6);
        assert!((compute_rms_level(&[-1.0; 64]) - 1.0).abs() < 1e-6);
        assert!((compute_rms_level(&[2.0; 64]) - 1.0).abs() < 1e-6);
        assert!((compute_rms_level(&[f32::NAN, f32::INFINITY]) - 0.0).abs() < 1e-7);
        assert!((compute_rms_level(&[0.5, f32::NAN, 0.5]) - 0.5).abs() < 1e-6);

        // Full-scale sine wave RMS is 1 / sqrt(2) ~= 0.7071.
        let sine: Vec<f32> = (0..1_600)
            .map(|i| (2.0 * std::f32::consts::PI * (i as f32) / 160.0).sin())
            .collect();
        let rms = compute_rms_level(&sine);
        assert!((rms - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-3);
    }
}
