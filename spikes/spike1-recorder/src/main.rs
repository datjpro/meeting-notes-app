//! Spike 1: Dual-stream WASAPI audio capture CLI (`mic.pcm` + `sys.pcm`)
//! with QPC clock-drift compensation, hot-swap reconnection, and periodic `sync_data`.

use std::env;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::marker::PhantomData;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use spike1_recorder::{
    decode_pcm_to_mono, elapsed_seconds, expected_samples_u64, qpc_ticks_to_100ns, samples_to_ms,
    DriftController, Resampler, SampleFormat, HNS_PER_SEC, TARGET_SAMPLE_RATE,
    TARGET_SAMPLE_RATE_F64,
};
use windows::Win32::Media::Audio::{
    eCapture, eConsole, eRender, EDataFlow, IAudioCaptureClient, IAudioClient, IMMDevice,
    IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR, AUDCLNT_E_BUFFER_ERROR, AUDCLNT_E_DEVICE_INVALIDATED,
    AUDCLNT_E_DEVICE_IN_USE, AUDCLNT_E_ENDPOINT_CREATE_FAILED, AUDCLNT_E_NOT_INITIALIZED,
    AUDCLNT_E_RESOURCES_INVALIDATED, AUDCLNT_E_SERVICE_NOT_RUNNING, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

const STATE_INIT: u8 = 0;
const STATE_READY: u8 = 1;
const STATE_FAILED: u8 = 2;

const WASAPI_BUFFER_DURATION_100NS: i64 = 10_000_000; // 1000 ms headroom for sync_data() stalls
const FLUSH_INTERVAL: Duration = Duration::from_secs(5);
const DIAG_INTERVAL: Duration = Duration::from_secs(60);
const DEFAULT_DEVICE_CHECK_INTERVAL: Duration = Duration::from_millis(500);
const RECONNECT_RETRY_DELAY: Duration = Duration::from_millis(250);
const EMPTY_POLL_SLEEP: Duration = Duration::from_millis(5);

#[derive(Debug, Clone, Copy)]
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

struct SharedControl {
    stop: AtomicBool,
    start_go: AtomicBool,
    t0_ticks: AtomicU64,
    qpc_freq: u64,
    mic_state: AtomicU8,
    sys_state: AtomicU8,
}

impl SharedControl {
    fn new(qpc_freq: u64) -> Self {
        Self {
            stop: AtomicBool::new(false),
            start_go: AtomicBool::new(false),
            t0_ticks: AtomicU64::new(0),
            qpc_freq,
            mic_state: AtomicU8::new(STATE_INIT),
            sys_state: AtomicU8::new(STATE_INIT),
        }
    }

    fn state_slot(&self, kind: StreamKind) -> &AtomicU8 {
        match kind {
            StreamKind::Mic => &self.mic_state,
            StreamKind::Sys => &self.sys_state,
        }
    }
}

/// RAII guard for per-thread COM initialization (`!Send` / `!Sync` to enforce thread affinity).
struct ComGuard {
    _not_send: PhantomData<*const ()>,
}

impl ComGuard {
    fn init_mta() -> Result<Self> {
        // SAFETY: Called once per worker thread before any COM API; balanced by CoUninitialize in Drop.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
            .context("CoInitializeEx(COINIT_MULTITHREADED) failed")?;
        Ok(Self {
            _not_send: PhantomData,
        })
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        // SAFETY: Matches the successful CoInitializeEx call on this same thread.
        unsafe { CoUninitialize() };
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
        // SAFETY: `audio_client` is a valid COM interface; errors on already-invalidated devices are ignored.
        let _ = unsafe { self.audio_client.Stop() };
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

fn get_default_device_id(enumerator: &IMMDeviceEnumerator, data_flow: EDataFlow) -> Result<String> {
    // SAFETY: `enumerator` is a valid COM interface on this thread.
    let device = unsafe { enumerator.GetDefaultAudioEndpoint(data_flow, eConsole) }
        .context("GetDefaultAudioEndpoint failed")?;
    get_device_id(&device)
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

fn open_default_device(enumerator: &IMMDeviceEnumerator, kind: StreamKind) -> Result<ActiveDevice> {
    // SAFETY: `enumerator` is a valid initialized COM interface.
    let device = unsafe { enumerator.GetDefaultAudioEndpoint(kind.data_flow(), eConsole) }
        .with_context(|| format!("[{}] Failed to get default audio endpoint", kind.tag()))?;
    let device_id = get_device_id(&device)?;

    // SAFETY: `device` is a valid COM interface; activating `IAudioClient` in-process.
    let audio_client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
        .with_context(|| format!("[{}] Failed to activate IAudioClient", kind.tag()))?;

    // SAFETY: `audio_client` is valid; returned pointer is freed by `_fmt_guard`.
    let mix_fmt_ptr = unsafe { audio_client.GetMixFormat() }
        .with_context(|| format!("[{}] GetMixFormat failed", kind.tag()))?;
    let _fmt_guard = CoTaskMemPtr(mix_fmt_ptr);

    let (sample_rate, channels, sample_format) = parse_mix_format(mix_fmt_ptr)?;

    // SAFETY: `mix_fmt_ptr` is valid for the duration of `Initialize`.
    unsafe {
        audio_client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            kind.stream_flags(),
            WASAPI_BUFFER_DURATION_100NS,
            0,
            mix_fmt_ptr,
            None,
        )
    }
    .with_context(|| format!("[{}] IAudioClient::Initialize failed", kind.tag()))?;

    // SAFETY: `audio_client` is initialized; requesting its capture client service.
    let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }
        .with_context(|| format!("[{}] GetService(IAudioCaptureClient) failed", kind.tag()))?;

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

enum InnerLoopExit {
    Stopped,
    ReconnectNeeded,
}

/// Guarantees that if a worker exits early (error or panic), the main thread
/// never waits forever for `STATE_READY` and the sibling thread stops cleanly.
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
            self.ctrl.stop.store(true, Ordering::Release);
        }
    }
}

fn run_stream_worker(kind: StreamKind, ctrl: Arc<SharedControl>) -> Result<()> {
    let tag = kind.tag();
    let mut failure_guard = WorkerFailureGuard {
        ctrl: &ctrl,
        kind,
        succeeded: false,
    };

    let result = (|| -> Result<()> {
        let _com = ComGuard::init_mta()?;
        run_stream_with_com(kind, &ctrl)
    })();

    if result.is_ok() {
        failure_guard.succeeded = true;
    }

    result.with_context(|| format!("[{tag}] stream worker failed"))
}

fn run_stream_with_com(kind: StreamKind, ctrl: &SharedControl) -> Result<()> {
    let tag = kind.tag();

    // SAFETY: COM is initialized on this thread via `ComGuard` in caller.
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
            .context("Failed to create MMDeviceEnumerator")?;

    // Open initial device BEFORE signaling READY so missing/broken devices fail fast.
    let initial_dev = open_default_device(&enumerator, kind)?;
    println!(
        "[{tag}] Opened device: {}Hz {}ch {:?} -> {}",
        initial_dev.sample_rate,
        initial_dev.channels,
        initial_dev.sample_format,
        kind.output_file()
    );

    let file = File::create(kind.output_file())
        .with_context(|| format!("Failed to create {}", kind.output_file()))?;
    let mut writer = BufWriter::with_capacity(64 * 1024, file);

    // Signal READY via Atomic (never Barrier, so sibling failure cannot deadlock).
    ctrl.state_slot(kind).store(STATE_READY, Ordering::Release);

    while !ctrl.start_go.load(Ordering::Acquire) {
        if ctrl.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(1));
    }

    let t0_100ns = qpc_ticks_to_100ns(ctrl.t0_ticks.load(Ordering::Acquire), ctrl.qpc_freq);

    let mut drift_ctrl = DriftController::new();
    let mut resampler = Resampler::new(initial_dev.sample_rate, TARGET_SAMPLE_RATE);
    let mut samples_written: u64 = 0;
    let mut reconnect_count: u64 = 0;

    // SAFETY: `audio_client` is initialized and ready to start capturing.
    // On Bluetooth headsets, opening `mic` (HFP) can invalidate `sys` (A2DP) between init and Start.
    let mut active = match unsafe { initial_dev.audio_client.Start() } {
        Ok(()) => Some(initial_dev),
        Err(err) if is_device_lost_error(&err) => {
            println!("[{tag}] Device invalidated at Start ({err}), reconnecting...");
            drop(initial_dev);
            None
        }
        Err(err) => return Err(anyhow!("[{tag}] IAudioClient::Start failed: {err}")),
    };

    let mut mono_buf: Vec<f32> = Vec::with_capacity(4096);
    let mut pcm_out: Vec<i16> = Vec::with_capacity(2048);
    let mut byte_buf: Vec<u8> = Vec::with_capacity(4096);

    let mut last_flush = Instant::now();
    let mut last_diag = Instant::now();
    let mut last_default_check = Instant::now();

    // Outer loop: maintains continuous capture across device hot-swaps.
    loop {
        let exit_reason = if let Some(dev) = active.take() {
            let reason = run_inner_capture_loop(
                kind,
                ctrl,
                &enumerator,
                &dev,
                t0_100ns,
                &mut writer,
                &mut drift_ctrl,
                &mut resampler,
                &mut samples_written,
                &mut mono_buf,
                &mut pcm_out,
                &mut byte_buf,
                &mut last_flush,
                &mut last_diag,
                &mut last_default_check,
            )?;
            dev.stop_quietly();
            drop(dev);
            reason
        } else {
            InnerLoopExit::ReconnectNeeded
        };

        match exit_reason {
            InnerLoopExit::Stopped => break,
            InnerLoopExit::ReconnectNeeded => {
                // Persist buffered samples before waiting for the new default endpoint.
                flush_and_sync(&mut writer)?;
                last_flush = Instant::now();

                let mut reconnected = None;
                while !ctrl.stop.load(Ordering::Acquire) {
                    if last_flush.elapsed() >= FLUSH_INTERVAL {
                        flush_and_sync(&mut writer)?;
                        last_flush = Instant::now();
                    }

                    match open_default_device(&enumerator, kind) {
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

                reconnect_count += 1;
                resampler = Resampler::new(new_dev.sample_rate, TARGET_SAMPLE_RATE);
                println!(
                    "[{tag}] Reconnected (#{reconnect_count}): {}Hz {}ch {:?}",
                    new_dev.sample_rate, new_dev.channels, new_dev.sample_format
                );
                active = Some(new_dev);
                last_default_check = Instant::now();
            }
        }
    }

    // Pad trailing zeros up to `now_qpc_100ns()` on stop so silent loopback streams do not truncate.
    let stop_100ns = now_qpc_100ns(ctrl.qpc_freq);
    let target_samples = expected_samples_u64(t0_100ns, stop_100ns);
    if target_samples > samples_written {
        let pad = target_samples - samples_written;
        write_zero_samples(&mut writer, pad)
            .with_context(|| format!("[{tag}] Failed writing trailing zero padding"))?;
        samples_written += pad;
    }

    flush_and_sync(&mut writer)?;

    let dur_sec = (samples_written as f64) / TARGET_SAMPLE_RATE_F64;
    println!(
        "[{tag}] DONE: samples={samples_written} ({dur_sec:.2}s) gaps={} reconnects={reconnect_count}",
        drift_ctrl.gap_count()
    );

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_inner_capture_loop(
    kind: StreamKind,
    ctrl: &SharedControl,
    enumerator: &IMMDeviceEnumerator,
    active: &ActiveDevice,
    t0_100ns: u128,
    writer: &mut BufWriter<File>,
    drift_ctrl: &mut DriftController,
    resampler: &mut Resampler,
    samples_written: &mut u64,
    mono_buf: &mut Vec<f32>,
    pcm_out: &mut Vec<i16>,
    byte_buf: &mut Vec<u8>,
    last_flush: &mut Instant,
    last_diag: &mut Instant,
    last_default_check: &mut Instant,
) -> Result<InnerLoopExit> {
    let tag = kind.tag();
    let silent_flag = AUDCLNT_BUFFERFLAGS_SILENT.0 as u32;
    let ts_err_flag = AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32;

    loop {
        if ctrl.stop.load(Ordering::Acquire) {
            return Ok(InnerLoopExit::Stopped);
        }

        // Flush + sync_data every 5s AT TOP OF INNER LOOP (before `packet_len == 0`)
        // so silent periods never skip persisting already-captured audio.
        if last_flush.elapsed() >= FLUSH_INTERVAL {
            flush_and_sync(writer)?;
            *last_flush = Instant::now();
        }

        // Diagnostic heartbeat every 60s.
        if last_diag.elapsed() >= DIAG_INTERVAL {
            let now_100ns = now_qpc_100ns(ctrl.qpc_freq);
            let t_sec = elapsed_seconds(t0_100ns, now_100ns);
            let drift = drift_ctrl.last_drift();
            let drift_ms = samples_to_ms(drift);
            println!(
                "[{tag}] t={t_sec:.1}s drift={drift:+.1} samples ({drift_ms:+.2} ms) rate_adjust={:.6} gaps={}",
                drift_ctrl.last_rate_adjust(),
                drift_ctrl.gap_count()
            );
            *last_diag = Instant::now();
        }

        // Monitor System Default endpoint changes (e.g., plugging headphones back in).
        if last_default_check.elapsed() >= DEFAULT_DEVICE_CHECK_INTERVAL {
            *last_default_check = Instant::now();
            if let Ok(default_id) = get_default_device_id(enumerator, kind.data_flow()) {
                if default_id != active.device_id {
                    println!("[{tag}] Default audio endpoint changed, reconnecting...");
                    return Ok(InnerLoopExit::ReconnectNeeded);
                }
            }
        }

        // SAFETY: `capture_client` is a valid initialized COM interface.
        let packet_len = match unsafe { active.capture_client.GetNextPacketSize() } {
            Ok(len) => len,
            Err(err) if is_device_lost_error(&err) => {
                println!("[{tag}] Device invalidated ({err}), reconnecting...");
                return Ok(InnerLoopExit::ReconnectNeeded);
            }
            Err(err) => return Err(anyhow!("[{tag}] GetNextPacketSize failed: {err}")),
        };

        if packet_len == 0 {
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
                println!("[{tag}] Device invalidated in GetBuffer ({err}), reconnecting...");
                return Ok(InnerLoopExit::ReconnectNeeded);
            }
            return Err(anyhow!("[{tag}] GetBuffer failed: {err}"));
        }

        if num_frames == 0 {
            thread::sleep(EMPTY_POLL_SLEEP);
            continue;
        }

        let is_silent = (flags & silent_flag) != 0 || data_ptr.is_null();
        if is_silent {
            // SILENT packet still carries `num_frames`: feed exact zeros through resampler
            // without adding redundant wall-clock padding on top.
            mono_buf.clear();
            mono_buf.resize(num_frames as usize, 0.0);
        } else {
            let byte_len = (num_frames as usize)
                .checked_mul(active.channels)
                .and_then(|n| n.checked_mul(active.sample_format.bytes_per_sample()))
                .context("Audio packet byte length overflow")?;
            // SAFETY: `GetBuffer` succeeded without `SILENT`, `data_ptr` is non-null, and WASAPI
            // guarantees `num_frames` valid frames until `ReleaseBuffer` is called immediately below.
            let raw_bytes = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
            decode_pcm_to_mono(raw_bytes, active.channels, active.sample_format, mono_buf);
        }

        // Release WASAPI buffer immediately before drift/resampling/disk I/O.
        // SAFETY: Matches the successful `GetBuffer` call with the exact `num_frames` read.
        if let Err(err) = unsafe { active.capture_client.ReleaseBuffer(num_frames) } {
            if is_device_lost_error(&err) {
                println!("[{tag}] Device invalidated in ReleaseBuffer ({err}), reconnecting...");
                return Ok(InnerLoopExit::ReconnectNeeded);
            }
            return Err(anyhow!("[{tag}] ReleaseBuffer failed: {err}"));
        }

        let qpc_opt = if (flags & ts_err_flag) != 0 || qpc_pos == 0 {
            None
        } else {
            Some(u128::from(qpc_pos))
        };

        let decision = drift_ctrl.on_packet(t0_100ns, qpc_opt, *samples_written);

        if decision.pad_zeros > 0 {
            write_zero_samples(writer, decision.pad_zeros)
                .with_context(|| format!("[{tag}] Failed writing alignment/gap zero padding"))?;
            *samples_written += decision.pad_zeros;
        }
        if decision.reset_resampler {
            resampler.reset();
        }

        pcm_out.clear();
        resampler.process(mono_buf, decision.rate_adjust, pcm_out);

        if !pcm_out.is_empty() {
            write_i16_le(writer, pcm_out, byte_buf)
                .with_context(|| format!("[{tag}] Failed writing resampled PCM"))?;
            *samples_written += pcm_out.len() as u64;
        }
    }
}

fn parse_duration_arg() -> Result<Option<u64>> {
    let mut args = env::args().skip(1);
    let Some(first) = args.next() else {
        return Ok(None);
    };

    if first == "-h" || first == "--help" {
        println!("Usage: spike1-recorder [DURATION_SECS]");
        println!("  Records mic.pcm and sys.pcm (16 kHz, mono, i16 LE) using WASAPI + QPC sync.");
        println!("  Omit DURATION_SECS to record until Ctrl+C.");
        std::process::exit(0);
    }

    if args.next().is_some() {
        bail!("Expected at most one argument: [DURATION_SECS]");
    }

    let secs: u64 = first
        .parse()
        .with_context(|| format!("Invalid duration in seconds: '{first}'"))?;
    if secs == 0 {
        bail!("DURATION_SECS must be greater than 0");
    }
    Ok(Some(secs))
}

fn main() -> Result<()> {
    let duration_secs = parse_duration_arg()?;
    let qpc_freq = query_qpc_freq()?;
    let ctrl = Arc::new(SharedControl::new(qpc_freq));

    {
        let ctrl_sig = Arc::clone(&ctrl);
        ctrlc::set_handler(move || {
            if !ctrl_sig.stop.swap(true, Ordering::AcqRel) {
                eprintln!("\n[main] Ctrl+C received, stopping and padding streams...");
            }
        })
        .context("Failed to install Ctrl+C handler")?;
    }

    let mic_ctrl = Arc::clone(&ctrl);
    let mic_handle = thread::Builder::new()
        .name("wasapi-mic".to_string())
        .spawn(move || run_stream_worker(StreamKind::Mic, mic_ctrl))
        .context("Failed to spawn mic thread")?;

    let sys_ctrl = Arc::clone(&ctrl);
    let sys_handle = thread::Builder::new()
        .name("wasapi-sys".to_string())
        .spawn(move || run_stream_worker(StreamKind::Sys, sys_ctrl))
        .context("Failed to spawn sys thread")?;

    // Wait for both devices to open using Atomic flags (fail fast if either fails).
    let started = loop {
        let mic_state = ctrl.mic_state.load(Ordering::Acquire);
        let sys_state = ctrl.sys_state.load(Ordering::Acquire);

        if mic_state == STATE_FAILED || sys_state == STATE_FAILED {
            ctrl.stop.store(true, Ordering::Release);
            break false;
        }
        if ctrl.stop.load(Ordering::Acquire) {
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

    if started {
        let t0_100ns = qpc_ticks_to_100ns(ctrl.t0_ticks.load(Ordering::Acquire), qpc_freq);
        match duration_secs {
            Some(secs) => {
                println!("[main] Recording started (auto-stop after {secs}s, press Ctrl+C to stop early).");
                let target_100ns = t0_100ns + u128::from(secs) * HNS_PER_SEC;
                while !ctrl.stop.load(Ordering::Acquire) {
                    if now_qpc_100ns(qpc_freq) >= target_100ns {
                        ctrl.stop.store(true, Ordering::Release);
                        break;
                    }
                    thread::sleep(Duration::from_millis(25));
                }
            }
            None => {
                println!("[main] Recording started (unlimited duration, press Ctrl+C to stop).");
                while !ctrl.stop.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(50));
                }
            }
        }
    }

    let mic_res = mic_handle
        .join()
        .map_err(|_| anyhow!("[mic] worker thread panicked"))?;
    let sys_res = sys_handle
        .join()
        .map_err(|_| anyhow!("[sys] worker thread panicked"))?;

    match (mic_res, sys_res) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(mic_err), Ok(())) => Err(mic_err),
        (Ok(()), Err(sys_err)) => Err(sys_err),
        (Err(mic_err), Err(sys_err)) => Err(anyhow!(
            "Both streams failed:\n- {mic_err:#}\n- {sys_err:#}"
        )),
    }
}
