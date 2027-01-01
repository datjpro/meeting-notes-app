//! Windows 11 WASAPI dual-stream audio recorder (`mic.pcm` + `sys.pcm`, 16 kHz Mono i16 LE)
//! with QPC clock-drift compensation, `rubato` anti-aliased resampling, System Default vs.
//! Pinned Device policies, Pause/Resume QPC alignment, live VU meters, and crash-safe 5s sync.

use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::marker::PhantomData;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use windows::core::HSTRING;
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{E_ACCESSDENIED, RPC_E_CHANGED_MODE};
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, EDataFlow, IAudioCaptureClient, IAudioClient, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR, AUDCLNT_E_BUFFER_ERROR, AUDCLNT_E_DEVICE_INVALIDATED,
    AUDCLNT_E_DEVICE_IN_USE, AUDCLNT_E_ENDPOINT_CREATE_FAILED, AUDCLNT_E_NOT_INITIALIZED,
    AUDCLNT_E_RESOURCES_INVALIDATED, AUDCLNT_E_SERVICE_NOT_RUNNING, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_LOOPBACK, DEVICE_STATE_ACTIVE, WAVEFORMATEX, WAVEFORMATEXTENSIBLE,
    WAVE_FORMAT_PCM,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

use crate::models::{AudioDeviceInfo, AudioDevicesSnapshot, DeviceSelection, RecordingStatusEvent};

use super::drift::{
    compute_rms_level, decode_pcm_to_mono, elapsed_seconds, expected_samples_u64,
    qpc_ticks_to_100ns, samples_to_ms, DriftController, SampleFormat, TARGET_SAMPLE_RATE,
    TARGET_SAMPLE_RATE_F64,
};
use super::resampler::RubatoResampler;

const STATE_INIT: u8 = 0;
const STATE_READY: u8 = 1;
const STATE_FAILED: u8 = 2;

const WASAPI_BUFFER_DURATION_100NS: i64 = 10_000_000; // 1000 ms headroom for sync_data() stalls
const FLUSH_INTERVAL: Duration = Duration::from_secs(5);
const DIAG_INTERVAL: Duration = Duration::from_secs(60);
const DEFAULT_DEVICE_CHECK_INTERVAL: Duration = Duration::from_millis(500);
const RECONNECT_RETRY_DELAY: Duration = Duration::from_millis(250);
const EMPTY_POLL_SLEEP: Duration = Duration::from_millis(5);
const PAUSE_POLL_SLEEP: Duration = Duration::from_millis(10);
const PAUSE_ACK_TIMEOUT: Duration = Duration::from_millis(500);
const VU_ATTACK_ALPHA: f32 = 0.45;
const VU_RELEASE_ALPHA: f32 = 0.20;
const VU_IDLE_DECAY: f32 = 0.85;
const VU_SILENCE_FLOOR: f32 = 0.001;

/// Summary returned by [`AudioRecorder::stop`] after both PCM files are padded and synced.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingSummary {
    pub duration_sec: i64,
    pub mic_pcm: PathBuf,
    pub sys_pcm: PathBuf,
    pub mic_gaps: u64,
    pub sys_gaps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StreamMetaStats {
    pcm_file: String,
    samples_written: u64,
    duration_sec: f64,
    gaps: u64,
    reconnects: u64,
    selection: DeviceSelection,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionAudioMeta {
    session_id: String,
    title: String,
    sample_rate: u32,
    channels: u16,
    sample_format: String,
    started_at_utc: String,
    stopped_at_utc: String,
    duration_sec: i64,
    mic: StreamMetaStats,
    sys: StreamMetaStats,
}

#[derive(Debug, Clone, Copy, Default)]
struct WorkerStats {
    samples_written: u64,
    gaps: u64,
    reconnects: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamKind {
    Mic,
    Sys,
}

impl StreamKind {
    const fn tag(self) -> &'static str {
        match self {
            Self::Mic => "mic",
            Self::Sys => "sys",
        }
    }

    const fn output_file(self) -> &'static str {
        match self {
            Self::Mic => "mic.pcm",
            Self::Sys => "sys.pcm",
        }
    }

    const fn data_flow(self) -> EDataFlow {
        match self {
            Self::Mic => eCapture,
            Self::Sys => eRender,
        }
    }

    const fn stream_flags(self) -> u32 {
        match self {
            Self::Mic => 0,
            Self::Sys => AUDCLNT_STREAMFLAGS_LOOPBACK,
        }
    }
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

struct SharedControl {
    qpc_freq: u64,
    t0_ticks: AtomicU64,
    start_go: AtomicBool,
    stop: AtomicBool,
    stop_ticks: AtomicU64,
    paused: AtomicBool,
    pause_epoch: AtomicU64,
    pause_start_ticks: AtomicU64,
    paused_total_100ns: AtomicU64,
    mic_state: AtomicU8,
    sys_state: AtomicU8,
    mic_paused_epoch: AtomicU64,
    sys_paused_epoch: AtomicU64,
    mic_level_bits: AtomicU32,
    sys_level_bits: AtomicU32,
    mic_reconnects: AtomicU64,
    sys_reconnects: AtomicU64,
    mic_gaps: AtomicU64,
    sys_gaps: AtomicU64,
    mic_warning: Mutex<Option<String>>,
    sys_warning: Mutex<Option<String>>,
    pause_lock: Mutex<()>,
}

impl SharedControl {
    fn new(qpc_freq: u64) -> Self {
        Self {
            qpc_freq,
            t0_ticks: AtomicU64::new(0),
            start_go: AtomicBool::new(false),
            stop: AtomicBool::new(false),
            stop_ticks: AtomicU64::new(0),
            paused: AtomicBool::new(false),
            pause_epoch: AtomicU64::new(0),
            pause_start_ticks: AtomicU64::new(0),
            paused_total_100ns: AtomicU64::new(0),
            mic_state: AtomicU8::new(STATE_INIT),
            sys_state: AtomicU8::new(STATE_INIT),
            mic_paused_epoch: AtomicU64::new(0),
            sys_paused_epoch: AtomicU64::new(0),
            mic_level_bits: AtomicU32::new(0.0f32.to_bits()),
            sys_level_bits: AtomicU32::new(0.0f32.to_bits()),
            mic_reconnects: AtomicU64::new(0),
            sys_reconnects: AtomicU64::new(0),
            mic_gaps: AtomicU64::new(0),
            sys_gaps: AtomicU64::new(0),
            mic_warning: Mutex::new(None),
            sys_warning: Mutex::new(None),
            pause_lock: Mutex::new(()),
        }
    }

    fn state_slot(&self, kind: StreamKind) -> &AtomicU8 {
        match kind {
            StreamKind::Mic => &self.mic_state,
            StreamKind::Sys => &self.sys_state,
        }
    }

    fn paused_epoch_slot(&self, kind: StreamKind) -> &AtomicU64 {
        match kind {
            StreamKind::Mic => &self.mic_paused_epoch,
            StreamKind::Sys => &self.sys_paused_epoch,
        }
    }

    fn level_slot(&self, kind: StreamKind) -> &AtomicU32 {
        match kind {
            StreamKind::Mic => &self.mic_level_bits,
            StreamKind::Sys => &self.sys_level_bits,
        }
    }

    fn reconnects_slot(&self, kind: StreamKind) -> &AtomicU64 {
        match kind {
            StreamKind::Mic => &self.mic_reconnects,
            StreamKind::Sys => &self.sys_reconnects,
        }
    }

    fn gaps_slot(&self, kind: StreamKind) -> &AtomicU64 {
        match kind {
            StreamKind::Mic => &self.mic_gaps,
            StreamKind::Sys => &self.sys_gaps,
        }
    }

    fn warning_slot(&self, kind: StreamKind) -> &Mutex<Option<String>> {
        match kind {
            StreamKind::Mic => &self.mic_warning,
            StreamKind::Sys => &self.sys_warning,
        }
    }

    fn set_warning(&self, kind: StreamKind, warning: Option<String>) {
        *lock_unpoisoned(self.warning_slot(kind)) = warning;
    }

    fn effective_t0_100ns(&self, t0_100ns: u128) -> u128 {
        t0_100ns.saturating_add(u128::from(self.paused_total_100ns.load(Ordering::Acquire)))
    }

    fn update_vu_sample(&self, kind: StreamKind, raw_rms: f32) {
        let slot = self.level_slot(kind);
        let prev = f32::from_bits(slot.load(Ordering::Relaxed));
        let target = if raw_rms.is_finite() {
            raw_rms.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let alpha = if target > prev {
            VU_ATTACK_ALPHA
        } else {
            VU_RELEASE_ALPHA
        };
        let mut smoothed = prev * (1.0 - alpha) + target * alpha;
        if smoothed < VU_SILENCE_FLOOR {
            smoothed = 0.0;
        }
        slot.store(smoothed.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    }

    fn decay_vu_idle(&self, kind: StreamKind) {
        let slot = self.level_slot(kind);
        let prev = f32::from_bits(slot.load(Ordering::Relaxed));
        if prev == 0.0 {
            return;
        }
        let next = prev * VU_IDLE_DECAY;
        let clamped = if next < VU_SILENCE_FLOOR { 0.0 } else { next };
        slot.store(clamped.to_bits(), Ordering::Relaxed);
    }

    fn clear_vu(&self, kind: StreamKind) {
        self.level_slot(kind)
            .store(0.0f32.to_bits(), Ordering::Relaxed);
    }

    fn wait_for_pause_acks(&self, epoch: u64, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.stop.load(Ordering::Acquire) {
                break;
            }
            let mic_done = self.mic_paused_epoch.load(Ordering::Acquire) >= epoch
                || self.mic_state.load(Ordering::Acquire) == STATE_FAILED;
            let sys_done = self.sys_paused_epoch.load(Ordering::Acquire) >= epoch
                || self.sys_state.load(Ordering::Acquire) == STATE_FAILED;
            if mic_done && sys_done {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
    }
}

/// RAII guard for per-thread COM initialization (`!Send` / `!Sync` to enforce thread affinity).
struct ComGuard {
    should_uninit: bool,
    _not_send: PhantomData<*const ()>,
}

impl ComGuard {
    fn init_mta() -> Result<Self> {
        // SAFETY: Called before any COM API on this thread; `CoUninitialize` is called in `Drop`
        // only when `CoInitializeEx` returned a success HRESULT (`S_OK` or `S_FALSE`).
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            Ok(Self {
                should_uninit: true,
                _not_send: PhantomData,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            // Thread already initialized COM in another apartment (e.g. STA on Tauri UI thread).
            Ok(Self {
                should_uninit: false,
                _not_send: PhantomData,
            })
        } else {
            Err(anyhow!(
                "CoInitializeEx(COINIT_MULTITHREADED) failed: {}",
                windows::core::Error::from(hr)
            ))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            // SAFETY: Matches the successful `CoInitializeEx` call on this same thread.
            unsafe { CoUninitialize() };
        }
    }
}

/// RAII guard for memory allocated by the COM task allocator (`GetMixFormat`, `IMMDevice::GetId`).
struct CoTaskMemPtr<T>(*mut T);

impl<T> Drop for CoTaskMemPtr<T> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: Pointer was allocated by the COM task allocator and has not been freed yet.
            unsafe { CoTaskMemFree(Some(self.0.cast())) };
        }
    }
}

struct ActiveDevice {
    device_id: String,
    // Declare `capture_client` before `audio_client` so the child service drops before its parent.
    capture_client: IAudioCaptureClient,
    audio_client: IAudioClient,
    sample_rate: u32,
    channels: usize,
    sample_format: SampleFormat,
}

impl ActiveDevice {
    fn stop_quietly(&self) {
        // SAFETY: `audio_client` is a valid COM interface; errors on already-lost devices are ignored.
        let _ = unsafe { self.audio_client.Stop() };
    }

    fn stop_and_reset_quietly(&self) {
        // SAFETY: `audio_client` is a valid COM interface; stopping then resetting flushes any
        // pre-pause buffered frames so post-resume packets carry fresh QPC timestamps.
        let _ = unsafe { self.audio_client.Stop() };
        let _ = unsafe { self.audio_client.Reset() };
    }
}

fn query_qpc_freq() -> Result<u64> {
    let mut freq: i64 = 0;
    // SAFETY: `freq` is a valid stack address for receiving the performance counter frequency.
    unsafe { QueryPerformanceFrequency(&mut freq) }.context("QueryPerformanceFrequency failed")?;
    u64::try_from(freq)
        .ok()
        .filter(|&f| f > 0)
        .context("QueryPerformanceFrequency returned non-positive frequency")
}

fn query_qpc_ticks() -> u64 {
    let mut ticks: i64 = 0;
    // SAFETY: `ticks` is a valid stack address; QueryPerformanceCounter always succeeds on Windows.
    let _ = unsafe { QueryPerformanceCounter(&mut ticks) };
    u64::try_from(ticks).unwrap_or(0)
}

fn now_qpc_100ns(qpc_freq: u64) -> u128 {
    qpc_ticks_to_100ns(query_qpc_ticks(), qpc_freq)
}

fn is_device_lost_error(err: &windows::core::Error) -> bool {
    let code = err.code();
    code == AUDCLNT_E_DEVICE_INVALIDATED
        || code == AUDCLNT_E_RESOURCES_INVALIDATED
        || code == AUDCLNT_E_SERVICE_NOT_RUNNING
        || code == AUDCLNT_E_ENDPOINT_CREATE_FAILED
        || code == AUDCLNT_E_NOT_INITIALIZED
        || code == AUDCLNT_E_BUFFER_ERROR
        || code == AUDCLNT_E_DEVICE_IN_USE
}

fn get_device_id(device: &IMMDevice) -> Result<String> {
    // SAFETY: `device` is a valid COM interface; `GetId` returns a CoTaskMem-allocated UTF-16 string.
    let pwstr = unsafe { device.GetId() }.context("IMMDevice::GetId failed")?;
    let _guard = CoTaskMemPtr(pwstr.0);
    // SAFETY: `pwstr` points to a valid null-terminated UTF-16 string until `_guard` drops.
    let id = unsafe { pwstr.to_string() }.context("Failed to decode UTF-16 device ID")?;
    Ok(id)
}

fn get_device_friendly_name(device: &IMMDevice, fallback_id: &str) -> String {
    // SAFETY: `device` is a valid COM interface; opening its property store read-only.
    let Ok(store) = (unsafe { device.OpenPropertyStore(STGM_READ) }) else {
        return fallback_id.to_string();
    };
    // SAFETY: `store` is a valid COM interface; `PKEY_Device_FriendlyName` is a valid static key.
    // The returned `windows::core::PROPVARIANT` runs `PropVariantClear` automatically on drop.
    let Ok(prop) = (unsafe { store.GetValue(&PKEY_Device_FriendlyName) }) else {
        return fallback_id.to_string();
    };
    let name = prop.to_string();
    if name.trim().is_empty() {
        fallback_id.to_string()
    } else {
        name
    }
}

fn get_default_device_id(enumerator: &IMMDeviceEnumerator, data_flow: EDataFlow) -> Result<String> {
    // SAFETY: `enumerator` is a valid COM interface on this thread.
    let device = unsafe { enumerator.GetDefaultAudioEndpoint(data_flow, eConsole) }
        .context("GetDefaultAudioEndpoint failed")?;
    get_device_id(&device)
}

fn enumerate_endpoints(
    enumerator: &IMMDeviceEnumerator,
    data_flow: EDataFlow,
) -> Result<Vec<AudioDeviceInfo>> {
    let default_id = get_default_device_id(enumerator, data_flow).ok();

    // SAFETY: `enumerator` is a valid COM interface on this thread.
    let collection = unsafe { enumerator.EnumAudioEndpoints(data_flow, DEVICE_STATE_ACTIVE) }
        .context("IMMDeviceEnumerator::EnumAudioEndpoints failed")?;
    // SAFETY: `collection` is a valid COM interface returned by `EnumAudioEndpoints`.
    let count = unsafe { collection.GetCount() }.context("IMMDeviceCollection::GetCount failed")?;

    let mut devices = Vec::with_capacity(count as usize);
    for idx in 0..count {
        // SAFETY: `idx < count` as reported by `GetCount`.
        let Ok(device) = (unsafe { collection.Item(idx) }) else {
            continue;
        };
        let Ok(id) = get_device_id(&device) else {
            continue;
        };
        let name = get_device_friendly_name(&device, &id);
        let is_default = default_id.as_deref() == Some(id.as_str());
        devices.push(AudioDeviceInfo {
            id,
            name,
            is_default,
        });
    }

    devices.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(devices)
}

/// Enumerate all active Windows capture (microphones) and render (speakers/loopback) endpoints.
pub fn list_audio_devices() -> Result<AudioDevicesSnapshot> {
    let _com = ComGuard::init_mta()?;

    // SAFETY: COM is initialized on this thread via `ComGuard`.
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .context("Failed to create MMDeviceEnumerator")?;

    let mics = enumerate_endpoints(&enumerator, eCapture)?;
    let speakers = enumerate_endpoints(&enumerator, eRender)?;
    Ok(AudioDevicesSnapshot { mics, speakers })
}

fn parse_mix_format(fmt_ptr: *const WAVEFORMATEX) -> Result<(u32, usize, SampleFormat)> {
    if fmt_ptr.is_null() {
        bail!("GetMixFormat returned null pointer");
    }

    // SAFETY: `fmt_ptr` is non-null and valid as returned by `IAudioClient::GetMixFormat`.
    let wfex = unsafe { std::ptr::read_unaligned(fmt_ptr) };
    let format_tag = u32::from(wfex.wFormatTag);
    let channels = usize::from(wfex.nChannels);
    let sample_rate = wfex.nSamplesPerSec;
    let bits = wfex.wBitsPerSample;

    if channels == 0 || sample_rate == 0 {
        bail!("Invalid WASAPI mix format: {sample_rate}Hz, {channels}ch");
    }

    let sample_format = match format_tag {
        tag if tag == WAVE_FORMAT_IEEE_FLOAT && bits == 32 => SampleFormat::F32,
        tag if tag == WAVE_FORMAT_PCM && bits == 16 => SampleFormat::I16,
        tag if tag == WAVE_FORMAT_PCM && bits == 32 => SampleFormat::I32,
        tag if tag == WAVE_FORMAT_EXTENSIBLE => {
            let cb_size = wfex.cbSize;
            let min_extra = size_of::<WAVEFORMATEXTENSIBLE>() - size_of::<WAVEFORMATEX>();
            if usize::from(cb_size) < min_extra {
                bail!("WAVEFORMATEXTENSIBLE cbSize too small: {cb_size}");
            }
            // SAFETY: `wFormatTag == WAVE_FORMAT_EXTENSIBLE` and `cbSize` covers `WAVEFORMATEXTENSIBLE`.
            let ext = unsafe { std::ptr::read_unaligned(fmt_ptr.cast::<WAVEFORMATEXTENSIBLE>()) };
            let subformat = ext.SubFormat;
            if subformat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                SampleFormat::F32
            } else if subformat == KSDATAFORMAT_SUBTYPE_PCM && bits == 16 {
                SampleFormat::I16
            } else if subformat == KSDATAFORMAT_SUBTYPE_PCM && bits == 32 {
                SampleFormat::I32
            } else {
                bail!("Unsupported WAVEFORMATEXTENSIBLE SubFormat={subformat:?}, bits={bits}");
            }
        }
        other => bail!("Unsupported WAVEFORMATEX tag=0x{other:04x}, bits={bits}"),
    };

    let expected_block_align = channels
        .checked_mul(sample_format.bytes_per_sample())
        .context("Audio block alignment overflow")?;
    let actual_block_align = usize::from(wfex.nBlockAlign);
    if actual_block_align != expected_block_align {
        bail!(
            "Unexpected WASAPI nBlockAlign={actual_block_align} (expected {expected_block_align} for {channels}ch {sample_format:?})"
        );
    }

    Ok((sample_rate, channels, sample_format))
}

fn describe_initialize_error(kind: StreamKind, err: &windows::core::Error) -> anyhow::Error {
    let tag = kind.tag();
    let code = err.code();

    if code == E_ACCESSDENIED {
        return match kind {
            StreamKind::Mic => anyhow!(
                "Windows đang chặn quyền truy cập Micro (0x80070005). Hãy vào Cài đặt Windows -> Privacy & security -> Microphone, bật cả \"Microphone access\" và \"Let desktop apps access your microphone\" (hoặc kiểm tra phần mềm diệt virus đang chặn ứng dụng)."
            ),
            StreamKind::Sys => anyhow!(
                "Windows từ chối quyền thu âm loa hệ thống (0x80070005). Hãy kiểm tra phần mềm bảo mật/diệt virus có đang chặn WASAPI Loopback hay không."
            ),
        };
    }

    if code == AUDCLNT_E_DEVICE_IN_USE {
        return anyhow!(
            "[{tag}] Thiết bị âm thanh đang bị ứng dụng khác chiếm độc quyền (Exclusive Mode, 0x8889000A). Hãy đóng ứng dụng đang giữ thiết bị hoặc tắt Exclusive Mode trong Windows Sound Settings."
        );
    }

    anyhow!("[{tag}] IAudioClient::Initialize failed: {err}")
}

fn open_device(
    enumerator: &IMMDeviceEnumerator,
    kind: StreamKind,
    selection: &DeviceSelection,
) -> Result<ActiveDevice> {
    let tag = kind.tag();
    let (device, device_id) = match selection {
        DeviceSelection::SystemDefault => {
            // SAFETY: `enumerator` is a valid initialized COM interface.
            let dev = unsafe { enumerator.GetDefaultAudioEndpoint(kind.data_flow(), eConsole) }
                .with_context(|| format!("[{tag}] Failed to get default audio endpoint"))?;
            let id = get_device_id(&dev)?;
            (dev, id)
        }
        DeviceSelection::Pinned { device_id, name } => {
            let h_id = HSTRING::from(device_id.as_str());
            // SAFETY: `enumerator` is a valid COM interface; `h_id` is a valid UTF-16 HSTRING.
            let dev = unsafe { enumerator.GetDevice(&h_id) }
                .with_context(|| format!("[{tag}] Failed to open pinned device '{name}'"))?;
            // SAFETY: `dev` is a valid COM interface returned by `GetDevice`.
            let state = unsafe { dev.GetState() }.with_context(|| {
                format!("[{tag}] Failed to query state of pinned device '{name}'")
            })?;
            if state != DEVICE_STATE_ACTIVE {
                bail!(
                    "[{tag}] Pinned device '{name}' is not active (state={})",
                    state.0
                );
            }
            let resolved_id = get_device_id(&dev).unwrap_or_else(|_| device_id.clone());
            (dev, resolved_id)
        }
    };

    // SAFETY: `device` is a valid COM interface; activating `IAudioClient` in-process.
    let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
        .with_context(|| format!("[{tag}] Failed to activate IAudioClient"))?;

    // SAFETY: `audio_client` is valid; returned pointer is freed by `_fmt_guard`.
    let mix_fmt_ptr = unsafe { audio_client.GetMixFormat() }
        .with_context(|| format!("[{tag}] GetMixFormat failed"))?;
    let _fmt_guard = CoTaskMemPtr(mix_fmt_ptr);

    let (sample_rate, channels, sample_format) = parse_mix_format(mix_fmt_ptr)?;

    // SAFETY: `mix_fmt_ptr` is valid for the duration of `Initialize`.
    if let Err(err) = unsafe {
        audio_client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            kind.stream_flags(),
            WASAPI_BUFFER_DURATION_100NS,
            0,
            mix_fmt_ptr,
            None,
        )
    } {
        return Err(describe_initialize_error(kind, &err));
    }

    // SAFETY: `audio_client` is initialized; requesting its capture client service.
    let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
        .with_context(|| format!("[{tag}] GetService(IAudioCaptureClient) failed"))?;

    Ok(ActiveDevice {
        device_id,
        capture_client,
        audio_client,
        sample_rate,
        channels,
        sample_format,
    })
}

fn write_zero_samples<W: Write>(writer: &mut W, mut count: u64) -> io::Result<()> {
    const CHUNK_SAMPLES: usize = 4096;
    const ZERO_BUF: [u8; CHUNK_SAMPLES * 2] = [0u8; CHUNK_SAMPLES * 2];

    while count > 0 {
        let n = count.min(CHUNK_SAMPLES as u64) as usize;
        writer.write_all(&ZERO_BUF[..n * 2])?;
        count -= n as u64;
    }
    Ok(())
}

fn write_i16_le<W: Write>(
    writer: &mut W,
    samples: &[i16],
    byte_buf: &mut Vec<u8>,
) -> io::Result<()> {
    byte_buf.clear();
    byte_buf.reserve(samples.len() * 2);
    for &s in samples {
        byte_buf.extend_from_slice(&s.to_le_bytes());
    }
    writer.write_all(byte_buf)
}

fn flush_and_sync(writer: &mut BufWriter<File>) -> Result<()> {
    writer.flush().context("Failed to flush PCM buffer")?;
    writer
        .get_ref()
        .sync_data()
        .context("Failed to sync PCM data to disk")?;
    Ok(())
}

fn reconnect_warning_message(selection: &DeviceSelection) -> String {
    match selection {
        DeviceSelection::SystemDefault => {
            "Thiết bị âm thanh mặc định bị ngắt hoặc thay đổi, đang kết nối lại...".to_string()
        }
        DeviceSelection::Pinned { name, .. } => {
            format!("Thiết bị đã ghim \"{name}\" bị ngắt kết nối. Đang chờ cắm lại...")
        }
    }
}

struct StreamRuntime {
    t0_100ns: u128,
    writer: BufWriter<File>,
    drift_ctrl: DriftController,
    resampler: RubatoResampler,
    samples_written: u64,
    reconnect_count: u64,
    mono_buf: Vec<f32>,
    pcm_out: Vec<i16>,
    byte_buf: Vec<u8>,
    last_flush: Instant,
    last_diag: Instant,
    last_default_check: Instant,
}

enum InnerLoopExit {
    Stopped,
    ReconnectNeeded,
}

enum PauseOutcome {
    Resumed,
    Stopped,
}

/// Guarantees that if a worker exits early (error or panic), startup never hangs
/// waiting for `STATE_READY` and the sibling thread stops cleanly.
struct WorkerFailureGuard<'a> {
    ctrl: &'a SharedControl,
    kind: StreamKind,
    succeeded: bool,
}

impl Drop for WorkerFailureGuard<'_> {
    fn drop(&mut self) {
        if !self.succeeded {
            self.ctrl
                .state_slot(self.kind)
                .store(STATE_FAILED, Ordering::Release);
            self.ctrl.clear_vu(self.kind);
            self.ctrl.stop.store(true, Ordering::Release);
        }
    }
}

fn handle_pause_window(
    kind: StreamKind,
    ctrl: &SharedControl,
    active: Option<&ActiveDevice>,
    rt: &mut StreamRuntime,
) -> Result<PauseOutcome> {
    let tag = kind.tag();
    if let Some(dev) = active {
        dev.stop_and_reset_quietly();
    }
    ctrl.clear_vu(kind);

    let epoch = ctrl.pause_epoch.load(Ordering::Acquire);
    let pause_start_100ns = qpc_ticks_to_100ns(
        ctrl.pause_start_ticks.load(Ordering::Acquire),
        ctrl.qpc_freq,
    );
    let effective_t0 = ctrl.effective_t0_100ns(rt.t0_100ns);
    let target_samples = expected_samples_u64(effective_t0, pause_start_100ns);
    if target_samples > rt.samples_written {
        let pad = target_samples - rt.samples_written;
        write_zero_samples(&mut rt.writer, pad)
            .with_context(|| format!("[{tag}] Failed writing pause alignment zeros"))?;
        rt.samples_written += pad;
    }

    flush_and_sync(&mut rt.writer)?;
    rt.last_flush = Instant::now();

    ctrl.paused_epoch_slot(kind).store(epoch, Ordering::Release);

    while ctrl.paused.load(Ordering::Acquire) && !ctrl.stop.load(Ordering::Acquire) {
        thread::sleep(PAUSE_POLL_SLEEP);
    }

    if ctrl.stop.load(Ordering::Acquire) {
        return Ok(PauseOutcome::Stopped);
    }

    rt.resampler.reset();
    rt.drift_ctrl.realign_next_packet();
    Ok(PauseOutcome::Resumed)
}

fn run_stream_worker(
    kind: StreamKind,
    audio_dir: PathBuf,
    selection: DeviceSelection,
    ctrl: Arc<SharedControl>,
) -> Result<WorkerStats> {
    let tag = kind.tag();
    let mut failure_guard = WorkerFailureGuard {
        ctrl: &ctrl,
        kind,
        succeeded: false,
    };

    let result = (|| -> Result<WorkerStats> {
        let _com = ComGuard::init_mta()?;
        run_stream_with_com(kind, &audio_dir, &selection, &ctrl)
    })();

    match &result {
        Ok(_) => {
            failure_guard.succeeded = true;
        }
        Err(err) => {
            ctrl.set_warning(kind, Some(format!("{err:#}")));
        }
    }

    result.map_err(|err| {
        let msg = format!("{err:#}");
        if msg.starts_with(&format!("[{tag}]")) || msg.starts_with("Windows ") {
            err
        } else {
            err.context(format!("[{tag}] stream worker failed"))
        }
    })
}

fn run_stream_with_com(
    kind: StreamKind,
    audio_dir: &Path,
    selection: &DeviceSelection,
    ctrl: &SharedControl,
) -> Result<WorkerStats> {
    let tag = kind.tag();

    // SAFETY: COM is initialized on this thread via `ComGuard` in caller.
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .context("Failed to create MMDeviceEnumerator")?;

    // Open initial device BEFORE signaling READY so missing/unplugged devices fail fast.
    let initial_dev = open_device(&enumerator, kind, selection)?;
    let initial_resampler = RubatoResampler::new(initial_dev.sample_rate, TARGET_SAMPLE_RATE)?;

    let pcm_path = audio_dir.join(kind.output_file());
    let file = File::create(&pcm_path)
        .with_context(|| format!("Failed to create {}", pcm_path.display()))?;
    let writer = BufWriter::with_capacity(64 * 1024, file);

    // Signal READY via Atomic (never Barrier, so sibling failure cannot deadlock).
    ctrl.state_slot(kind).store(STATE_READY, Ordering::Release);

    while !ctrl.start_go.load(Ordering::Acquire) {
        if ctrl.stop.load(Ordering::Acquire) {
            return Ok(WorkerStats::default());
        }
        thread::sleep(Duration::from_millis(1));
    }

    let t0_100ns = qpc_ticks_to_100ns(ctrl.t0_ticks.load(Ordering::Acquire), ctrl.qpc_freq);

    // SAFETY: `audio_client` is initialized and ready to start capturing.
    // On Bluetooth headsets, opening `mic` (HFP) can invalidate `sys` (A2DP) between init and Start.
    let mut active = match unsafe { initial_dev.audio_client.Start() } {
        Ok(()) => Some(initial_dev),
        Err(err) if is_device_lost_error(&err) => {
            ctrl.set_warning(kind, Some(reconnect_warning_message(selection)));
            drop(initial_dev);
            None
        }
        Err(err) => return Err(anyhow!("[{tag}] IAudioClient::Start failed: {err}")),
    };

    let mut rt = StreamRuntime {
        t0_100ns,
        writer,
        drift_ctrl: DriftController::new(),
        resampler: initial_resampler,
        samples_written: 0,
        reconnect_count: 0,
        mono_buf: Vec::with_capacity(4096),
        pcm_out: Vec::with_capacity(2048),
        byte_buf: Vec::with_capacity(4096),
        last_flush: Instant::now(),
        last_diag: Instant::now(),
        last_default_check: Instant::now(),
    };

    // Outer loop: maintains continuous capture across device hot-swaps / pinned replugs.
    loop {
        let exit_reason = if let Some(dev) = active.take() {
            let reason = run_inner_capture_loop(kind, selection, ctrl, &enumerator, &dev, &mut rt)?;
            dev.stop_quietly();
            drop(dev);
            reason
        } else {
            InnerLoopExit::ReconnectNeeded
        };

        match exit_reason {
            InnerLoopExit::Stopped => break,
            InnerLoopExit::ReconnectNeeded => {
                ctrl.clear_vu(kind);
                ctrl.set_warning(kind, Some(reconnect_warning_message(selection)));

                // Persist buffered samples before waiting for the device to return.
                flush_and_sync(&mut rt.writer)?;
                rt.last_flush = Instant::now();

                let mut reconnected = None;
                while !ctrl.stop.load(Ordering::Acquire) {
                    if ctrl.paused.load(Ordering::Acquire) {
                        match handle_pause_window(kind, ctrl, None, &mut rt)? {
                            PauseOutcome::Stopped => break,
                            PauseOutcome::Resumed => continue,
                        }
                    }

                    if rt.last_flush.elapsed() >= FLUSH_INTERVAL {
                        flush_and_sync(&mut rt.writer)?;
                        rt.last_flush = Instant::now();
                    }

                    match open_device(&enumerator, kind, selection) {
                        Ok(new_dev) => {
                            // SAFETY: Newly initialized `audio_client` is started immediately.
                            match unsafe { new_dev.audio_client.Start() } {
                                Ok(()) => {
                                    reconnected = Some(new_dev);
                                    break;
                                }
                                Err(_) => {
                                    thread::sleep(RECONNECT_RETRY_DELAY);
                                }
                            }
                        }
                        Err(_) => {
                            thread::sleep(RECONNECT_RETRY_DELAY);
                        }
                    }
                }

                let Some(new_dev) = reconnected else {
                    break;
                };

                rt.reconnect_count += 1;
                ctrl.reconnects_slot(kind)
                    .store(rt.reconnect_count, Ordering::Relaxed);
                rt.resampler = RubatoResampler::new(new_dev.sample_rate, TARGET_SAMPLE_RATE)?;
                ctrl.set_warning(kind, None);
                active = Some(new_dev);
                rt.last_default_check = Instant::now();
            }
        }
    }

    ctrl.clear_vu(kind);

    // Pad trailing zeros up to the shared stop QPC instant (or pause_start if stopped while paused)
    // so silent loopback streams never truncate early.
    let stop_ticks = ctrl.stop_ticks.load(Ordering::Acquire);
    let stop_100ns = if stop_ticks > 0 {
        qpc_ticks_to_100ns(stop_ticks, ctrl.qpc_freq)
    } else {
        now_qpc_100ns(ctrl.qpc_freq)
    };
    let effective_t0 = ctrl.effective_t0_100ns(rt.t0_100ns);
    let target_samples = expected_samples_u64(effective_t0, stop_100ns);
    if target_samples > rt.samples_written {
        let pad = target_samples - rt.samples_written;
        write_zero_samples(&mut rt.writer, pad)
            .with_context(|| format!("[{tag}] Failed writing trailing zero padding"))?;
        rt.samples_written += pad;
    }

    flush_and_sync(&mut rt.writer)?;

    Ok(WorkerStats {
        samples_written: rt.samples_written,
        gaps: rt.drift_ctrl.gap_count(),
        reconnects: rt.reconnect_count,
    })
}

fn run_inner_capture_loop(
    kind: StreamKind,
    selection: &DeviceSelection,
    ctrl: &SharedControl,
    enumerator: &IMMDeviceEnumerator,
    active: &ActiveDevice,
    rt: &mut StreamRuntime,
) -> Result<InnerLoopExit> {
    let tag = kind.tag();
    let silent_flag = AUDCLNT_BUFFERFLAGS_SILENT.0 as u32;
    let ts_err_flag = AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32;

    loop {
        if ctrl.stop.load(Ordering::Acquire) {
            return Ok(InnerLoopExit::Stopped);
        }

        if ctrl.paused.load(Ordering::Acquire) {
            match handle_pause_window(kind, ctrl, Some(active), rt)? {
                PauseOutcome::Stopped => return Ok(InnerLoopExit::Stopped),
                PauseOutcome::Resumed => {
                    // SAFETY: `active.audio_client` was stopped & reset on pause; restarting now.
                    match unsafe { active.audio_client.Start() } {
                        Ok(()) => {
                            rt.last_default_check = Instant::now();
                            continue;
                        }
                        Err(err) if is_device_lost_error(&err) => {
                            return Ok(InnerLoopExit::ReconnectNeeded);
                        }
                        Err(err) => {
                            return Err(anyhow!(
                                "[{tag}] IAudioClient::Start failed after resume: {err}"
                            ));
                        }
                    }
                }
            }
        }

        // Flush + sync_data every 5s AT TOP OF INNER LOOP (before `packet_len == 0`)
        // so silent periods never skip persisting already-captured audio.
        if rt.last_flush.elapsed() >= FLUSH_INTERVAL {
            flush_and_sync(&mut rt.writer)?;
            rt.last_flush = Instant::now();
        }

        // Diagnostic heartbeat every 60s.
        if rt.last_diag.elapsed() >= DIAG_INTERVAL {
            let now_100ns = now_qpc_100ns(ctrl.qpc_freq);
            let effective_t0 = ctrl.effective_t0_100ns(rt.t0_100ns);
            let t_sec = elapsed_seconds(effective_t0, now_100ns);
            let drift = rt.drift_ctrl.last_drift();
            let drift_ms = samples_to_ms(drift);
            eprintln!(
                "[{tag}] t={t_sec:.1}s drift={drift:+.1} samples ({drift_ms:+.2} ms) rate_adjust={:.6} gaps={}",
                rt.drift_ctrl.last_rate_adjust(),
                rt.drift_ctrl.gap_count()
            );
            rt.last_diag = Instant::now();
        }

        // Only `SystemDefault` follows system default endpoint changes.
        // `Pinned` devices MUST NOT jump when Windows changes the default device.
        if matches!(selection, DeviceSelection::SystemDefault)
            && rt.last_default_check.elapsed() >= DEFAULT_DEVICE_CHECK_INTERVAL
        {
            rt.last_default_check = Instant::now();
            if let Ok(default_id) = get_default_device_id(enumerator, kind.data_flow()) {
                if default_id != active.device_id {
                    return Ok(InnerLoopExit::ReconnectNeeded);
                }
            }
        }

        // SAFETY: `capture_client` is a valid initialized COM interface.
        let packet_len = match unsafe { active.capture_client.GetNextPacketSize() } {
            Ok(len) => len,
            Err(err) if is_device_lost_error(&err) => {
                return Ok(InnerLoopExit::ReconnectNeeded);
            }
            Err(err) => return Err(anyhow!("[{tag}] GetNextPacketSize failed: {err}")),
        };

        if packet_len == 0 {
            ctrl.decay_vu_idle(kind);
            thread::sleep(EMPTY_POLL_SLEEP);
            continue;
        }

        let mut data_ptr: *mut u8 = std::ptr::null_mut();
        let mut num_frames: u32 = 0;
        let mut flags: u32 = 0;
        let mut qpc_pos: u64 = 0;

        // SAFETY: All output pointers reference valid local variables on the stack.
        let get_res = unsafe {
            active.capture_client.GetBuffer(
                &mut data_ptr,
                &mut num_frames,
                &mut flags,
                None,
                Some(&mut qpc_pos),
            )
        };

        if let Err(err) = get_res {
            if is_device_lost_error(&err) {
                return Ok(InnerLoopExit::ReconnectNeeded);
            }
            return Err(anyhow!("[{tag}] GetBuffer failed: {err}"));
        }

        if num_frames == 0 {
            // SAFETY: Matches the successful `GetBuffer` call even when 0 frames were returned.
            let _ = unsafe { active.capture_client.ReleaseBuffer(0) };
            ctrl.decay_vu_idle(kind);
            thread::sleep(EMPTY_POLL_SLEEP);
            continue;
        }

        let is_silent = (flags & silent_flag) != 0 || data_ptr.is_null();
        if is_silent {
            // SILENT packet still carries `num_frames`: feed exact zeros through resampler
            // without adding redundant wall-clock padding on top.
            rt.mono_buf.clear();
            rt.mono_buf.resize(num_frames as usize, 0.0);
            ctrl.update_vu_sample(kind, 0.0);
        } else {
            let byte_len = (num_frames as usize)
                .checked_mul(active.channels)
                .and_then(|n| n.checked_mul(active.sample_format.bytes_per_sample()))
                .context("Audio packet byte length overflow")?;
            // SAFETY: `GetBuffer` succeeded without `SILENT`, `data_ptr` is non-null, and WASAPI
            // guarantees `num_frames` valid frames until `ReleaseBuffer` is called immediately below.
            let raw_bytes = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
            decode_pcm_to_mono(
                raw_bytes,
                active.channels,
                active.sample_format,
                &mut rt.mono_buf,
            );
            ctrl.update_vu_sample(kind, compute_rms_level(&rt.mono_buf));
        }

        // Release WASAPI buffer immediately before drift math, resampling, and disk I/O.
        // SAFETY: Matches the successful `GetBuffer` call with the exact `num_frames` read.
        if let Err(err) = unsafe { active.capture_client.ReleaseBuffer(num_frames) } {
            if is_device_lost_error(&err) {
                return Ok(InnerLoopExit::ReconnectNeeded);
            }
            return Err(anyhow!("[{tag}] ReleaseBuffer failed: {err}"));
        }

        let qpc_opt = if (flags & ts_err_flag) != 0 || qpc_pos == 0 {
            None
        } else {
            Some(u128::from(qpc_pos))
        };

        let effective_t0 = ctrl.effective_t0_100ns(rt.t0_100ns);
        let decision = rt
            .drift_ctrl
            .on_packet(effective_t0, qpc_opt, rt.samples_written);

        if decision.is_gap {
            ctrl.gaps_slot(kind)
                .store(rt.drift_ctrl.gap_count(), Ordering::Relaxed);
        }

        if decision.pad_zeros > 0 {
            write_zero_samples(&mut rt.writer, decision.pad_zeros)
                .with_context(|| format!("[{tag}] Failed writing alignment/gap zero padding"))?;
            rt.samples_written += decision.pad_zeros;
        }
        if decision.reset_resampler {
            rt.resampler.reset();
        }

        rt.pcm_out.clear();
        rt.resampler
            .process(&rt.mono_buf, decision.rate_adjust, &mut rt.pcm_out);

        if !rt.pcm_out.is_empty() {
            write_i16_le(&mut rt.writer, &rt.pcm_out, &mut rt.byte_buf)
                .with_context(|| format!("[{tag}] Failed writing resampled PCM"))?;
            rt.samples_written += rt.pcm_out.len() as u64;
        }
    }
}

/// Active dual-stream WASAPI recording handle supporting Pause, Resume, live status polling, and Stop.
pub struct AudioRecorder {
    session_id: String,
    title: String,
    audio_dir: PathBuf,
    started_at_utc: String,
    mic_sel: DeviceSelection,
    sys_sel: DeviceSelection,
    ctrl: Arc<SharedControl>,
    mic_handle: Option<JoinHandle<Result<WorkerStats>>>,
    sys_handle: Option<JoinHandle<Result<WorkerStats>>>,
}

impl AudioRecorder {
    /// Start dual-stream recording (`mic.pcm` + `sys.pcm`) inside `audio_dir`.
    ///
    /// Fails fast without deadlocking if either audio endpoint cannot be opened.
    pub fn start(
        session_id: String,
        audio_dir: PathBuf,
        mic_sel: DeviceSelection,
        sys_sel: DeviceSelection,
    ) -> Result<Self> {
        fs::create_dir_all(&audio_dir)
            .with_context(|| format!("Failed to create audio directory {}", audio_dir.display()))?;

        let qpc_freq = query_qpc_freq()?;
        let ctrl = Arc::new(SharedControl::new(qpc_freq));
        let started_at_utc = Utc::now().to_rfc3339();

        let mic_ctrl = Arc::clone(&ctrl);
        let mic_dir = audio_dir.clone();
        let mic_sel_worker = mic_sel.clone();
        let mic_handle = thread::Builder::new()
            .name("wasapi-mic".to_string())
            .spawn(move || run_stream_worker(StreamKind::Mic, mic_dir, mic_sel_worker, mic_ctrl))
            .context("Failed to spawn mic capture thread")?;

        let sys_ctrl = Arc::clone(&ctrl);
        let sys_dir = audio_dir.clone();
        let sys_sel_worker = sys_sel.clone();
        let sys_handle = thread::Builder::new()
            .name("wasapi-sys".to_string())
            .spawn(move || run_stream_worker(StreamKind::Sys, sys_dir, sys_sel_worker, sys_ctrl))
            .context("Failed to spawn sys loopback capture thread")?;

        // Wait for both endpoints to open via Atomic flags (never Barrier).
        let started = loop {
            let mic_state = ctrl.mic_state.load(Ordering::Acquire);
            let sys_state = ctrl.sys_state.load(Ordering::Acquire);

            if mic_state == STATE_FAILED || sys_state == STATE_FAILED {
                ctrl.stop.store(true, Ordering::Release);
                break false;
            }
            if mic_state == STATE_READY && sys_state == STATE_READY {
                let t0_ticks = query_qpc_ticks();
                ctrl.t0_ticks.store(t0_ticks, Ordering::Release);
                ctrl.start_go.store(true, Ordering::Release);
                break true;
            }
            thread::sleep(Duration::from_millis(2));
        };

        if !started {
            let mic_res = mic_handle
                .join()
                .map_err(|_| anyhow!("[mic] worker thread panicked during startup"))?;
            let sys_res = sys_handle
                .join()
                .map_err(|_| anyhow!("[sys] worker thread panicked during startup"))?;
            let _ = fs::remove_dir_all(&audio_dir);
            return match (mic_res, sys_res) {
                (Err(mic_err), Ok(_)) => Err(mic_err),
                (Ok(_), Err(sys_err)) => Err(sys_err),
                (Err(mic_err), Err(sys_err)) => Err(anyhow!(
                    "Both audio streams failed to start:\n- {mic_err:#}\n- {sys_err:#}"
                )),
                (Ok(_), Ok(_)) => bail!("Audio recording aborted during startup"),
            };
        }

        let title = session_id.clone();
        Ok(Self {
            session_id,
            title,
            audio_dir,
            started_at_utc,
            mic_sel,
            sys_sel,
            ctrl,
            mic_handle: Some(mic_handle),
            sys_handle: Some(sys_handle),
        })
    }

    /// Optional helper to set a human-readable session title written into `session.meta.json`.
    pub fn set_title(&mut self, title: String) {
        if !title.trim().is_empty() {
            self.title = title;
        }
    }

    /// Pause both audio streams, padding missing samples up to the exact shared pause QPC instant
    /// and flushing both PCM files to disk.
    pub fn pause(&self) -> Result<()> {
        let _guard = lock_unpoisoned(&self.ctrl.pause_lock);
        if self.ctrl.stop.load(Ordering::Acquire) {
            bail!("Recording has already stopped");
        }
        if self.ctrl.paused.load(Ordering::Acquire) {
            return Ok(());
        }

        let pause_ticks = query_qpc_ticks();
        let epoch = self.ctrl.pause_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.ctrl
            .pause_start_ticks
            .store(pause_ticks, Ordering::Release);
        self.ctrl.paused.store(true, Ordering::Release);
        self.ctrl.wait_for_pause_acks(epoch, PAUSE_ACK_TIMEOUT);
        Ok(())
    }

    /// Resume both audio streams, adding the paused interval to `paused_total_100ns` so QPC drift
    /// tracking remains aligned across arbitrary pause/resume cycles.
    pub fn resume(&self) -> Result<()> {
        let _guard = lock_unpoisoned(&self.ctrl.pause_lock);
        if self.ctrl.stop.load(Ordering::Acquire) {
            bail!("Recording has already stopped");
        }
        if !self.ctrl.paused.load(Ordering::Acquire) {
            return Ok(());
        }

        let epoch = self.ctrl.pause_epoch.load(Ordering::Acquire);
        self.ctrl.wait_for_pause_acks(epoch, PAUSE_ACK_TIMEOUT);

        let resume_100ns = now_qpc_100ns(self.ctrl.qpc_freq);
        let pause_start_100ns = qpc_ticks_to_100ns(
            self.ctrl.pause_start_ticks.load(Ordering::Acquire),
            self.ctrl.qpc_freq,
        );
        let paused_delta = resume_100ns.saturating_sub(pause_start_100ns);
        let delta_u64 = u64::try_from(paused_delta).unwrap_or(u64::MAX);
        self.ctrl
            .paused_total_100ns
            .fetch_add(delta_u64, Ordering::AcqRel);
        self.ctrl.paused.store(false, Ordering::Release);
        Ok(())
    }

    /// Snapshot current recording state, effective elapsed duration, live VU meter levels,
    /// reconnect counters, and any device warnings.
    #[must_use]
    pub fn status(&self) -> RecordingStatusEvent {
        let stopped = self.ctrl.stop.load(Ordering::Acquire);
        let paused = self.ctrl.paused.load(Ordering::Acquire);

        let t0_100ns = qpc_ticks_to_100ns(
            self.ctrl.t0_ticks.load(Ordering::Acquire),
            self.ctrl.qpc_freq,
        );
        let effective_t0 = self.ctrl.effective_t0_100ns(t0_100ns);
        let ref_100ns = if paused {
            qpc_ticks_to_100ns(
                self.ctrl.pause_start_ticks.load(Ordering::Acquire),
                self.ctrl.qpc_freq,
            )
        } else {
            now_qpc_100ns(self.ctrl.qpc_freq)
        };
        let elapsed_secs = elapsed_seconds(effective_t0, ref_100ns);

        let state = if stopped {
            "idle"
        } else if paused {
            "paused"
        } else {
            "recording"
        };

        let (mic_level, sys_level) = if paused || stopped {
            (0.0, 0.0)
        } else {
            (
                f32::from_bits(self.ctrl.mic_level_bits.load(Ordering::Relaxed)),
                f32::from_bits(self.ctrl.sys_level_bits.load(Ordering::Relaxed)),
            )
        };

        let mic_warning = lock_unpoisoned(&self.ctrl.mic_warning).clone();
        let sys_warning = lock_unpoisoned(&self.ctrl.sys_warning).clone();

        RecordingStatusEvent {
            state: state.to_string(),
            session_id: Some(self.session_id.clone()),
            elapsed_secs,
            mic_level,
            sys_level,
            mic_warning,
            sys_warning,
            mic_reconnects: self.ctrl.mic_reconnects.load(Ordering::Relaxed),
            sys_reconnects: self.ctrl.sys_reconnects.load(Ordering::Relaxed),
        }
    }

    /// Stop recording, pad both streams cleanly to the shared stop instant, flush & sync PCM files,
    /// write `session.meta.json`, and return the final [`RecordingSummary`].
    pub fn stop(mut self) -> Result<RecordingSummary> {
        let stop_ticks = {
            let _guard = lock_unpoisoned(&self.ctrl.pause_lock);
            let ticks = if self.ctrl.paused.load(Ordering::Acquire) {
                // Recording effectively ended when paused; do not pad paused wall-clock time.
                self.ctrl.pause_start_ticks.load(Ordering::Acquire)
            } else {
                query_qpc_ticks()
            };
            self.ctrl.stop_ticks.store(ticks, Ordering::Release);
            self.ctrl.stop.store(true, Ordering::Release);
            ticks
        };

        let mic_stats = match self.mic_handle.take() {
            Some(h) => h
                .join()
                .map_err(|_| anyhow!("[mic] worker thread panicked"))?,
            None => Ok(WorkerStats::default()),
        };
        let sys_stats = match self.sys_handle.take() {
            Some(h) => h
                .join()
                .map_err(|_| anyhow!("[sys] worker thread panicked"))?,
            None => Ok(WorkerStats::default()),
        };

        let (mic_stats, sys_stats) = match (mic_stats, sys_stats) {
            (Ok(m), Ok(s)) => (m, s),
            (Err(mic_err), Ok(_)) => return Err(mic_err),
            (Ok(_), Err(sys_err)) => return Err(sys_err),
            (Err(mic_err), Err(sys_err)) => {
                return Err(anyhow!(
                    "Both streams failed:\n- {mic_err:#}\n- {sys_err:#}"
                ));
            }
        };

        let t0_100ns = qpc_ticks_to_100ns(
            self.ctrl.t0_ticks.load(Ordering::Acquire),
            self.ctrl.qpc_freq,
        );
        let effective_t0 = self.ctrl.effective_t0_100ns(t0_100ns);
        let stop_100ns = qpc_ticks_to_100ns(stop_ticks, self.ctrl.qpc_freq);
        let duration_sec = elapsed_seconds(effective_t0, stop_100ns).round() as i64;

        let meta = SessionAudioMeta {
            session_id: self.session_id.clone(),
            title: self.title.clone(),
            sample_rate: TARGET_SAMPLE_RATE,
            channels: 1,
            sample_format: "i16_le".to_string(),
            started_at_utc: self.started_at_utc.clone(),
            stopped_at_utc: Utc::now().to_rfc3339(),
            duration_sec,
            mic: StreamMetaStats {
                pcm_file: StreamKind::Mic.output_file().to_string(),
                samples_written: mic_stats.samples_written,
                duration_sec: (mic_stats.samples_written as f64) / TARGET_SAMPLE_RATE_F64,
                gaps: mic_stats.gaps,
                reconnects: mic_stats.reconnects,
                selection: self.mic_sel.clone(),
            },
            sys: StreamMetaStats {
                pcm_file: StreamKind::Sys.output_file().to_string(),
                samples_written: sys_stats.samples_written,
                duration_sec: (sys_stats.samples_written as f64) / TARGET_SAMPLE_RATE_F64,
                gaps: sys_stats.gaps,
                reconnects: sys_stats.reconnects,
                selection: self.sys_sel.clone(),
            },
        };

        let meta_path = self.audio_dir.join("session.meta.json");
        let meta_json =
            serde_json::to_string_pretty(&meta).context("Failed to serialize session.meta.json")?;
        fs::write(&meta_path, meta_json)
            .with_context(|| format!("Failed to write {}", meta_path.display()))?;

        Ok(RecordingSummary {
            duration_sec,
            mic_pcm: self.audio_dir.join(StreamKind::Mic.output_file()),
            sys_pcm: self.audio_dir.join(StreamKind::Sys.output_file()),
            mic_gaps: mic_stats.gaps,
            sys_gaps: sys_stats.gaps,
        })
    }
}

impl Drop for AudioRecorder {
    fn drop(&mut self) {
        if self.mic_handle.is_some() || self.sys_handle.is_some() {
            let ticks = if self.ctrl.paused.load(Ordering::Acquire) {
                self.ctrl.pause_start_ticks.load(Ordering::Acquire)
            } else {
                query_qpc_ticks()
            };
            self.ctrl.stop_ticks.store(ticks, Ordering::Release);
            self.ctrl.stop.store(true, Ordering::Release);
            if let Some(h) = self.mic_handle.take() {
                let _ = h.join();
            }
            if let Some(h) = self.sys_handle.take() {
                let _ = h.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describe_initialize_error_explains_mic_access_denied() {
        let err = windows::core::Error::from(E_ACCESSDENIED);
        let msg = describe_initialize_error(StreamKind::Mic, &err).to_string();
        assert!(msg.contains("0x80070005"), "got: {msg}");
        assert!(
            msg.contains("Let desktop apps access your microphone"),
            "got: {msg}"
        );

        let sys_msg = describe_initialize_error(StreamKind::Sys, &err).to_string();
        assert!(sys_msg.contains("0x80070005"), "got: {sys_msg}");
        assert!(sys_msg.contains("Loopback"), "got: {sys_msg}");
    }

    #[test]
    fn describe_initialize_error_explains_exclusive_device_in_use() {
        let err = windows::core::Error::from(AUDCLNT_E_DEVICE_IN_USE);
        let msg = describe_initialize_error(StreamKind::Mic, &err).to_string();
        assert!(msg.contains("0x8889000A"), "got: {msg}");
        assert!(msg.contains("Exclusive Mode"), "got: {msg}");
    }
}
