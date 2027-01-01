//! Production Windows 11 WASAPI dual-stream Audio Engine with QPC clock-drift
//! compensation and anti-aliased `rubato` resampling.

pub mod drift;
pub mod resampler;
pub mod wasapi;

pub use wasapi::{list_audio_devices, AudioRecorder, RecordingSummary};
