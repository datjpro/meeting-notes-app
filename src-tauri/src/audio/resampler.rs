//! Anti-aliased dynamic-rate audio resampler backed by `rubato::SincFixedIn<f32>`.
//!
//! Replaces the Spike 1 linear interpolator with a windowed-sinc filter suitable
//! for real speech resampling (e.g. 48 kHz / 44.1 kHz / 16 kHz -> 16 kHz) while
//! supporting smooth dynamic clock-drift compensation via `set_resample_ratio_relative`.

use anyhow::{bail, Context, Result};
use rubato::{
    Resampler as RubatoTrait, SincFixedIn, SincInterpolationParameters, SincInterpolationType,
    WindowFunction,
};

use super::drift::f32_to_i16;

/// Fixed input chunk size fed into `SincFixedIn`.
///
/// 240 frames divides 480-frame 10 ms packets at 48 kHz evenly (0 leftover) and
/// keeps buffer latency low (5 ms at 48 kHz, 15 ms at 16 kHz).
const CHUNK_SIZE: usize = 240;
const SINC_LEN: usize = 128;
const OVERSAMPLING_FACTOR: usize = 128;
const F_CUTOFF: f32 = 0.925;
const MAX_RESAMPLE_RATIO_RELATIVE: f64 = 1.05;
const REL_RATIO_MIN: f64 = 0.96;
const REL_RATIO_MAX: f64 = 1.04;
const RATIO_CHANGE_EPS: f64 = 1e-7;

/// Streaming mono resampler preserving carryover input samples across arbitrary
/// WASAPI packet boundaries and dynamically adjusting resampling ratio for QPC sync.
pub struct RubatoResampler {
    inner: SincFixedIn<f32>,
    chunk_size: usize,
    buf: Vec<f32>,
    out_buf: Vec<Vec<f32>>,
    last_rel_ratio: f64,
}

impl RubatoResampler {
    /// Create a new mono anti-aliased resampler from `in_rate` Hz to `out_rate` Hz.
    /// Supports arbitrary positive sample rates including `in_rate == out_rate`.
    pub fn new(in_rate: u32, out_rate: u32) -> Result<Self> {
        if in_rate == 0 {
            bail!("Input sample rate must be greater than 0");
        }
        if out_rate == 0 {
            bail!("Output sample rate must be greater than 0");
        }

        let resample_ratio = f64::from(out_rate) / f64::from(in_rate);
        let params = SincInterpolationParameters {
            sinc_len: SINC_LEN,
            f_cutoff: F_CUTOFF,
            oversampling_factor: OVERSAMPLING_FACTOR,
            interpolation: SincInterpolationType::Linear,
            window: WindowFunction::BlackmanHarris2,
        };

        let inner = SincFixedIn::<f32>::new(
            resample_ratio,
            MAX_RESAMPLE_RATIO_RELATIVE,
            params,
            CHUNK_SIZE,
            1,
        )
        .with_context(|| {
            format!("Failed to initialize rubato SincFixedIn ({in_rate}Hz -> {out_rate}Hz)")
        })?;

        let max_out = inner.output_frames_max().max(CHUNK_SIZE);
        let out_buf = vec![vec![0.0f32; max_out]; 1];

        Ok(Self {
            inner,
            chunk_size: CHUNK_SIZE,
            buf: Vec::with_capacity(CHUNK_SIZE * 4),
            out_buf,
            last_rel_ratio: 1.0,
        })
    }

    /// Resample `input` mono `f32` frames using `rate_adjust`, appending `i16` samples to `out`.
    ///
    /// Sign convention: `rate_adjust < 1.0` (e.g. `0.998`, stream behind QPC) produces
    /// **more** output samples by setting `rubato`'s `relative_ratio = 1.0 / rate_adjust`.
    pub fn process(&mut self, input: &[f32], rate_adjust: f64, out: &mut Vec<i16>) {
        if !input.is_empty() {
            self.buf.extend_from_slice(input);
        }
        if self.buf.len() < self.chunk_size {
            return;
        }

        let safe_adjust = if rate_adjust.is_finite() && rate_adjust > 0.0 {
            rate_adjust
        } else {
            1.0
        };
        let rel_ratio = (1.0 / safe_adjust).clamp(REL_RATIO_MIN, REL_RATIO_MAX);

        if (rel_ratio - self.last_rel_ratio).abs() > RATIO_CHANGE_EPS
            && self
                .inner
                .set_resample_ratio_relative(rel_ratio, true)
                .is_ok()
        {
            self.last_rel_ratio = rel_ratio;
        }

        let mut offset = 0usize;
        while offset + self.chunk_size <= self.buf.len() {
            let needed = self.inner.output_frames_next();
            if self.out_buf[0].len() < needed {
                self.out_buf[0].resize(needed, 0.0);
            }

            let in_block: [&[f32]; 1] = [&self.buf[offset..offset + self.chunk_size]];
            if let Ok((_nbr_in, nbr_out)) =
                self.inner
                    .process_into_buffer(&in_block, &mut self.out_buf, None)
            {
                let valid = nbr_out.min(self.out_buf[0].len());
                out.reserve(valid);
                for &sample in &self.out_buf[0][..valid] {
                    out.push(f32_to_i16(sample));
                }
            }
            offset += self.chunk_size;
        }

        if offset > 0 {
            self.buf.drain(..offset);
        }
    }

    /// Clear carryover input samples and reset internal `rubato` filter state.
    pub fn reset(&mut self) {
        self.buf.clear();
        self.inner.reset();
        self.last_rel_ratio = 1.0;
    }

    /// Filter group delay in output samples reported by `rubato`.
    #[must_use]
    pub fn output_delay(&self) -> usize {
        self.inner.output_delay()
    }

    /// Number of input samples currently waiting in the carryover buffer.
    #[must_use]
    pub fn pending_input_samples(&self) -> usize {
        self.buf.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::drift::TARGET_SAMPLE_RATE;

    #[test]
    fn rubato_48k_to_16k_unity_rate() -> Result<()> {
        let mut resampler = RubatoResampler::new(48_000, TARGET_SAMPLE_RATE)?;
        let packet = vec![0.25f32; 480];
        let mut out = Vec::with_capacity(200);
        let mut total = 0usize;

        for _ in 0..6_000 {
            out.clear();
            resampler.process(&packet, 1.0, &mut out);
            total += out.len();
        }

        let effective = total + resampler.output_delay();
        let diff = effective.abs_diff(960_000);
        assert!(
            diff <= 40,
            "expected 960000 +/- 40 samples (total={total}, delay={}), got {effective}",
            resampler.output_delay()
        );
        assert_eq!(resampler.pending_input_samples(), 0);
        Ok(())
    }

    #[test]
    fn rubato_48k_to_16k_rate_0_998() -> Result<()> {
        let mut resampler = RubatoResampler::new(48_000, TARGET_SAMPLE_RATE)?;
        let packet = vec![0.25f32; 480];
        let mut out = Vec::with_capacity(200);
        let mut total = 0usize;

        for _ in 0..6_000 {
            out.clear();
            resampler.process(&packet, 0.998, &mut out);
            total += out.len();
        }

        let effective = total + resampler.output_delay();
        let diff = effective.abs_diff(961_924);
        assert!(
            diff <= 40,
            "expected 961924 +/- 40 samples (total={total}, delay={}), got {effective}",
            resampler.output_delay()
        );
        assert_eq!(resampler.pending_input_samples(), 0);
        Ok(())
    }

    #[test]
    fn rubato_16k_to_16k_unity_and_dynamic_rate() -> Result<()> {
        let mut resampler = RubatoResampler::new(TARGET_SAMPLE_RATE, TARGET_SAMPLE_RATE)?;
        let packet = vec![0.1f32; 240];
        let mut out = Vec::new();
        let mut total = 0usize;

        for _ in 0..100 {
            out.clear();
            resampler.process(&packet, 1.0, &mut out);
            total += out.len();
        }

        assert!(
            total.abs_diff(24_000) <= resampler.output_delay() + 4,
            "expected ~24000 samples for 16k->16k, got {total} (delay={})",
            resampler.output_delay()
        );

        // Verify dynamic drift adjustment works when in_rate == out_rate too.
        let mut slow_total = 0usize;
        for _ in 0..1_000 {
            out.clear();
            resampler.process(&packet, 1.002, &mut out);
            slow_total += out.len();
        }
        assert!(
            slow_total < 240_000,
            "expected fewer than 240000 samples at rate_adjust=1.002, got {slow_total}"
        );
        Ok(())
    }

    #[test]
    fn rubato_reset_clears_carryover_buffer() -> Result<()> {
        let mut resampler = RubatoResampler::new(48_000, TARGET_SAMPLE_RATE)?;
        let mut out = Vec::new();

        // Feed fewer than CHUNK_SIZE samples so they sit in carryover buffer.
        resampler.process(&[0.5f32; 100], 0.998, &mut out);
        assert_eq!(resampler.pending_input_samples(), 100);
        assert!(out.is_empty());

        resampler.reset();
        assert_eq!(resampler.pending_input_samples(), 0);

        // Next full chunk produces normal output cleanly after reset.
        resampler.process(&[0.25f32; 480], 1.0, &mut out);
        assert!(!out.is_empty());
        assert_eq!(resampler.pending_input_samples(), 0);
        Ok(())
    }

    #[test]
    fn rubato_rejects_zero_sample_rates() {
        assert!(RubatoResampler::new(0, TARGET_SAMPLE_RATE).is_err());
        assert!(RubatoResampler::new(48_000, 0).is_err());
    }
}
