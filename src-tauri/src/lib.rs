//! Sổ Họp AI — Tauri v2 backend entry point, IPC commands, and System Tray integration.

pub mod audio;
pub mod db;
pub mod models;
pub mod pipeline;
pub mod secrets;
pub mod settings;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Local;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use crate::audio::{list_audio_devices as enumerate_audio_devices, AudioRecorder};
use crate::db::Database;
use crate::models::{
    ApiKeyStatus, AppSettings, AudioDevicesSnapshot, PipelineProgressEvent, RecordingStatusEvent,
    SessionCategory, SessionDetail, SessionRecord, SessionStatus, SystemDiagnostics,
};

const TRAY_ID: &str = "main-tray";
const TRAY_ICON_IDLE_PNG: &[u8] = include_bytes!("../icons/tray-idle.png");
const TRAY_ICON_RECORDING_PNG: &[u8] = include_bytes!("../icons/tray-recording.png");

struct ActiveRecording {
    session_id: String,
    title: String,
    category: SessionCategory,
    audio_dir: PathBuf,
    recorder: AudioRecorder,
}

struct AppState {
    db: Arc<Database>,
    app_data_dir: PathBuf,
    sessions_dir: PathBuf,
    settings: Mutex<AppSettings>,
    recording: Mutex<Option<ActiveRecording>>,
    starting_recording: AtomicBool,
    active_pipelines: Arc<Mutex<HashSet<String>>>,
}

struct PipelineLockGuard {
    app: AppHandle,
    active: Arc<Mutex<HashSet<String>>>,
    session_id: String,
}

impl Drop for PipelineLockGuard {
    fn drop(&mut self) {
        let mut guard = match self.active.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.remove(&self.session_id);
        drop(guard);
        refresh_tray_status(&self.app);
    }
}

struct RecordingStartGuard<'a>(&'a AtomicBool);

impl Drop for RecordingStartGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl AppState {
    fn try_acquire_pipeline(
        &self,
        app: &AppHandle,
        session_id: &str,
    ) -> Result<PipelineLockGuard, String> {
        let mut guard = match self.active_pipelines.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if !guard.insert(session_id.to_string()) {
            return Err("Phiên này đang được xử lý AI, vui lòng đợi hoàn tất.".to_string());
        }
        drop(guard);
        refresh_tray_status(app);
        Ok(PipelineLockGuard {
            app: app.clone(),
            active: Arc::clone(&self.active_pipelines),
            session_id: session_id.to_string(),
        })
    }

    fn is_pipeline_active(&self, session_id: &str) -> bool {
        let guard = match self.active_pipelines.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.contains(session_id)
    }

    fn has_any_active_pipeline(&self) -> bool {
        let guard = match self.active_pipelines.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        !guard.is_empty()
    }

    fn snapshot_settings(&self) -> AppSettings {
        self.settings
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }

    fn recording_status(&self) -> RecordingStatusEvent {
        let guard = match self.recording.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(active) = guard.as_ref() {
            active.recorder.status()
        } else {
            idle_recording_status()
        }
    }

    fn is_recording_active(&self) -> bool {
        let guard = match self.recording.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.is_some()
    }
}

fn idle_recording_status() -> RecordingStatusEvent {
    RecordingStatusEvent {
        state: "idle".to_string(),
        session_id: None,
        elapsed_secs: 0.0,
        mic_level: 0.0,
        sys_level: 0.0,
        mic_warning: None,
        sys_warning: None,
        mic_reconnects: 0,
        sys_reconnects: 0,
    }
}

fn update_tray_appearance(app: &AppHandle, state: &str) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };

    let (icon_bytes, tooltip) = match state {
        "recording" => (TRAY_ICON_RECORDING_PNG, "Sổ Họp AI — Đang ghi âm"),
        "paused" => (TRAY_ICON_RECORDING_PNG, "Sổ Họp AI — Đã tạm dừng ghi"),
        "processing" => (TRAY_ICON_IDLE_PNG, "Sổ Họp AI — Đang xử lý AI"),
        _ => (TRAY_ICON_IDLE_PNG, "Sổ Họp AI — Sẵn sàng"),
    };

    if let Ok(image) = Image::from_bytes(icon_bytes) {
        let _ = tray.set_icon(Some(image));
    }
    let _ = tray.set_tooltip(Some(tooltip));
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn load_session_detail(db: &Database, session_id: &str) -> Result<SessionDetail, String> {
    let session = db
        .get_session(session_id)
        .map_err(|e| format!("{e:#}"))?
        .ok_or_else(|| format!("Không tìm thấy phiên ghi âm '{session_id}'"))?;
    let chunks = db.list_chunks(session_id).map_err(|e| format!("{e:#}"))?;
    let markdown_content = session
        .markdown_path
        .as_deref()
        .filter(|p| !p.trim().is_empty())
        .and_then(|p| fs::read_to_string(p).ok());

    Ok(SessionDetail {
        session,
        chunks,
        markdown_content,
    })
}

fn refresh_tray_status(app: &AppHandle) {
    let state = app.state::<AppState>();
    let rec = state.recording_status();
    if rec.state == "recording" || rec.state == "paused" {
        update_tray_appearance(app, &rec.state);
    } else if state.has_any_active_pipeline() {
        update_tray_appearance(app, "processing");
    } else {
        update_tray_appearance(app, "idle");
    }
}

fn emit_sessions_updated(app: &AppHandle, session_id: &str) {
    let _ = app.emit("sessions-updated", session_id.to_string());
}

#[allow(clippy::too_many_arguments)]
fn spawn_prepare_pipeline_task(
    app: AppHandle,
    db: Arc<Database>,
    pipeline_guard: PipelineLockGuard,
    audio_dir: PathBuf,
    session_id: String,
    title: String,
    category: SessionCategory,
    duration_sec: i64,
    settings: AppSettings,
) {
    tauri::async_runtime::spawn(async move {
        let _pipeline_guard = pipeline_guard;
        let api_key = match secrets::get_gemini_api_key() {
            Ok(Some(key)) => key,
            Ok(None) => {
                let msg = "Chưa cấu hình Gemini API Key trong Cài đặt (Windows Credential Manager). Dữ liệu âm thanh vẫn được giữ an toàn để bạn xử lý lại sau khi nhập Key.";
                let _ = db.update_session_status(
                    &session_id,
                    SessionStatus::Failed.as_str(),
                    Some(duration_sec),
                    None,
                    Some(msg),
                );
                let _ = app.emit(
                    "pipeline-progress",
                    PipelineProgressEvent {
                        session_id: session_id.clone(),
                        stage: "failed".to_string(),
                        message: msg.to_string(),
                        completed_chunks: 0,
                        total_chunks: 0,
                    },
                );
                emit_sessions_updated(&app, &session_id);
                return;
            }
            Err(err) => {
                let msg = format!("Không thể đọc Gemini API Key từ Credential Manager: {err:#}");
                let _ = db.update_session_status(
                    &session_id,
                    SessionStatus::Failed.as_str(),
                    Some(duration_sec),
                    None,
                    Some(&msg),
                );
                let _ = app.emit(
                    "pipeline-progress",
                    PipelineProgressEvent {
                        session_id: session_id.clone(),
                        stage: "failed".to_string(),
                        message: msg,
                        completed_chunks: 0,
                        total_chunks: 0,
                    },
                );
                emit_sessions_updated(&app, &session_id);
                return;
            }
        };

        let app_for_cb = app.clone();
        let sid_for_cb = session_id.clone();
        let _ = pipeline::prepare_and_run_session_pipeline(
            db,
            audio_dir,
            session_id.clone(),
            title,
            category,
            duration_sec,
            settings,
            api_key,
            move |ev| {
                let _ = app_for_cb.emit("pipeline-progress", ev);
                emit_sessions_updated(&app_for_cb, &sid_for_cb);
            },
        )
        .await;

        emit_sessions_updated(&app, &session_id);
    });
}

fn spawn_retry_pipeline_task(
    app: AppHandle,
    db: Arc<Database>,
    pipeline_guard: PipelineLockGuard,
    session_id: String,
    only_chunk_id: Option<String>,
    settings: AppSettings,
) {
    tauri::async_runtime::spawn(async move {
        let _pipeline_guard = pipeline_guard;
        let api_key = match secrets::get_gemini_api_key() {
            Ok(Some(key)) => key,
            Ok(None) => {
                let msg =
                    "Chưa cấu hình Gemini API Key trong Cài đặt. Vui lòng lưu API Key rồi bấm Thử lại.";
                let _ = db.update_session_status(
                    &session_id,
                    SessionStatus::Failed.as_str(),
                    None,
                    None,
                    Some(msg),
                );
                let _ = app.emit(
                    "pipeline-progress",
                    PipelineProgressEvent {
                        session_id: session_id.clone(),
                        stage: "failed".to_string(),
                        message: msg.to_string(),
                        completed_chunks: 0,
                        total_chunks: 0,
                    },
                );
                emit_sessions_updated(&app, &session_id);
                return;
            }
            Err(err) => {
                let msg = format!("Lỗi đọc Gemini API Key: {err:#}");
                let _ = db.update_session_status(
                    &session_id,
                    SessionStatus::Failed.as_str(),
                    None,
                    None,
                    Some(&msg),
                );
                emit_sessions_updated(&app, &session_id);
                return;
            }
        };

        let app_for_cb = app.clone();
        let sid_for_cb = session_id.clone();
        let _ = pipeline::run_pending_or_retry_chunk(
            db,
            session_id.clone(),
            only_chunk_id,
            settings,
            api_key,
            move |ev| {
                let _ = app_for_cb.emit("pipeline-progress", ev);
                emit_sessions_updated(&app_for_cb, &sid_for_cb);
            },
        )
        .await;

        emit_sessions_updated(&app, &session_id);
    });
}

#[allow(clippy::too_many_arguments)]
fn finalize_stopped_recording(
    app: &AppHandle,
    state: &AppState,
    session_id: String,
    title: String,
    category: SessionCategory,
    audio_dir: PathBuf,
    duration_sec: i64,
    run_pipeline: bool,
) -> Result<SessionDetail, String> {
    update_tray_appearance(app, "idle");
    let _ = app.emit("recording-status", idle_recording_status());

    if run_pipeline {
        let pipeline_guard = state.try_acquire_pipeline(app, &session_id)?;
        state
            .db
            .update_session_status(
                &session_id,
                SessionStatus::Processing.as_str(),
                Some(duration_sec),
                None,
                None,
            )
            .map_err(|e| format!("{e:#}"))?;

        emit_sessions_updated(app, &session_id);
        let _ = app.emit("recording-stopped", session_id.clone());

        let settings_snapshot = state.snapshot_settings();
        spawn_prepare_pipeline_task(
            app.clone(),
            Arc::clone(&state.db),
            pipeline_guard,
            audio_dir,
            session_id.clone(),
            title,
            category,
            duration_sec,
            settings_snapshot,
        );
    } else {
        let msg = "Đã dừng ghi âm và lưu an toàn file PCM khi thoát ứng dụng. Bấm \"Chạy lại AI\" để xử lý biên bản.";
        state
            .db
            .update_session_status(
                &session_id,
                SessionStatus::Failed.as_str(),
                Some(duration_sec),
                None,
                Some(msg),
            )
            .map_err(|e| format!("{e:#}"))?;
        emit_sessions_updated(app, &session_id);
    }

    load_session_detail(&state.db, &session_id)
}

fn stop_recording_sync(
    app: &AppHandle,
    state: &AppState,
    run_pipeline: bool,
) -> Result<SessionDetail, String> {
    let active = {
        let mut guard = state
            .recording
            .lock()
            .map_err(|_| "Recording state mutex poisoned".to_string())?;
        guard
            .take()
            .ok_or_else(|| "Hiện không có phiên ghi âm nào đang chạy".to_string())?
    };

    let summary = active.recorder.stop().map_err(|e| format!("{e:#}"))?;
    finalize_stopped_recording(
        app,
        state,
        active.session_id,
        active.title,
        active.category,
        active.audio_dir,
        summary.duration_sec,
        run_pipeline,
    )
}

#[tauri::command]
async fn list_audio_devices() -> Result<AudioDevicesSnapshot, String> {
    tauri::async_runtime::spawn_blocking(enumerate_audio_devices)
        .await
        .map_err(|e| format!("Audio enumeration task failed: {e}"))?
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn get_recording_status(state: State<'_, AppState>) -> RecordingStatusEvent {
    state.recording_status()
}

#[tauri::command]
async fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    category: SessionCategory,
) -> Result<SessionRecord, String> {
    if state.is_recording_active()
        || state
            .starting_recording
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
    {
        return Err(
            "Đang có một phiên ghi âm hoạt động. Hãy dừng trước khi bắt đầu mới.".to_string(),
        );
    }
    let _start_guard = RecordingStartGuard(&state.starting_recording);

    let clean_title = if title.trim().is_empty() {
        let prefix = match category {
            SessionCategory::Lecture => "Bài giảng",
            SessionCategory::Interview => "Phỏng vấn",
            SessionCategory::Meeting => "Cuộc họp",
        };
        format!("{prefix} {}", Local::now().format("%d/%m %H:%M"))
    } else {
        title.trim().to_string()
    };

    let session_id = Uuid::new_v4().to_string();
    let audio_dir = state.sessions_dir.join(&session_id);
    let settings_snapshot = state.snapshot_settings();

    let rec_sid = session_id.clone();
    let rec_dir = audio_dir.clone();
    let rec_title = clean_title.clone();
    let mic_sel = settings_snapshot.mic_selection.clone();
    let sys_sel = settings_snapshot.sys_selection.clone();

    let mut recorder = tauri::async_runtime::spawn_blocking(move || {
        AudioRecorder::start(rec_sid, rec_dir, mic_sel, sys_sel)
    })
    .await
    .map_err(|e| format!("Audio startup task failed: {e}"))?
    .map_err(|e| format!("Không thể khởi động ghi âm WASAPI: {e:#}"))?;
    recorder.set_title(rec_title);

    let audio_dir_str = audio_dir.to_string_lossy().into_owned();
    state
        .db
        .create_session(
            &session_id,
            &clean_title,
            category.as_str(),
            0,
            Some(&audio_dir_str),
            SessionStatus::Recording.as_str(),
        )
        .map_err(|e| format!("{e:#}"))?;

    let initial_status = recorder.status();
    {
        let mut guard = state
            .recording
            .lock()
            .map_err(|_| "Recording state mutex poisoned".to_string())?;
        *guard = Some(ActiveRecording {
            session_id: session_id.clone(),
            title: clean_title,
            category,
            audio_dir,
            recorder,
        });
    }

    update_tray_appearance(&app, "recording");
    let _ = app.emit("recording-status", initial_status);
    emit_sessions_updated(&app, &session_id);

    state
        .db
        .get_session(&session_id)
        .map_err(|e| format!("{e:#}"))?
        .ok_or_else(|| "Không thể đọc phiên vừa tạo".to_string())
}

#[tauri::command]
fn pause_recording(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<RecordingStatusEvent, String> {
    let status = {
        let guard = state
            .recording
            .lock()
            .map_err(|_| "Recording state mutex poisoned".to_string())?;
        let active = guard
            .as_ref()
            .ok_or_else(|| "Không có phiên ghi âm nào đang chạy".to_string())?;
        active.recorder.pause().map_err(|e| format!("{e:#}"))?;
        active.recorder.status()
    };
    update_tray_appearance(&app, "paused");
    let _ = app.emit("recording-status", status.clone());
    Ok(status)
}

#[tauri::command]
fn resume_recording(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<RecordingStatusEvent, String> {
    let status = {
        let guard = state
            .recording
            .lock()
            .map_err(|_| "Recording state mutex poisoned".to_string())?;
        let active = guard
            .as_ref()
            .ok_or_else(|| "Không có phiên ghi âm nào đang chạy".to_string())?;
        active.recorder.resume().map_err(|e| format!("{e:#}"))?;
        active.recorder.status()
    };
    update_tray_appearance(&app, "recording");
    let _ = app.emit("recording-status", status.clone());
    Ok(status)
}

#[tauri::command]
async fn stop_recording(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SessionDetail, String> {
    let active = {
        let mut guard = state
            .recording
            .lock()
            .map_err(|_| "Recording state mutex poisoned".to_string())?;
        guard
            .take()
            .ok_or_else(|| "Hiện không có phiên ghi âm nào đang chạy".to_string())?
    };

    let ActiveRecording {
        session_id,
        title,
        category,
        audio_dir,
        recorder,
    } = active;

    let summary = tauri::async_runtime::spawn_blocking(move || recorder.stop())
        .await
        .map_err(|e| format!("Audio stop task failed: {e}"))?
        .map_err(|e| format!("{e:#}"))?;

    finalize_stopped_recording(
        &app,
        &state,
        session_id,
        title,
        category,
        audio_dir,
        summary.duration_sec,
        true,
    )
}

#[tauri::command]
async fn import_audio_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_path: String,
    title: String,
    category: SessionCategory,
) -> Result<SessionDetail, String> {
    let input_path = PathBuf::from(&file_path);
    if !input_path.is_file() {
        return Err(format!("Không tìm thấy tệp âm thanh: {file_path}"));
    }

    let clean_title = if title.trim().is_empty() {
        input_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("Bài giảng {}", Local::now().format("%d/%m %H:%M")))
    } else {
        title.trim().to_string()
    };

    let session_id = Uuid::new_v4().to_string();
    let audio_dir = state.sessions_dir.join(&session_id);
    fs::create_dir_all(&audio_dir).map_err(|e| format!("Không thể tạo thư mục phiên: {e}"))?;

    let sys_pcm = audio_dir.join("sys.pcm");
    let mic_pcm = audio_dir.join("mic.pcm");
    // Create empty mic.pcm so the dual-stream pipeline processes sys.pcm seamlessly.
    fs::write(&mic_pcm, []).map_err(|e| format!("Không thể khởi tạo mic.pcm: {e}"))?;

    let decode_in = input_path.clone();
    let decode_out = sys_pcm.clone();
    let duration_sec = tauri::async_runtime::spawn_blocking(move || {
        pipeline::ffmpeg::import_media_to_sys_pcm(&decode_in, &decode_out)
    })
    .await
    .map_err(|e| format!("FFmpeg import task failed: {e}"))?
    .map_err(|e| format!("Không thể giải mã tệp bài giảng qua FFmpeg: {e:#}"))?;

    let audio_dir_str = audio_dir.to_string_lossy().into_owned();
    state
        .db
        .create_session(
            &session_id,
            &clean_title,
            category.as_str(),
            duration_sec,
            Some(&audio_dir_str),
            SessionStatus::Processing.as_str(),
        )
        .map_err(|e| format!("{e:#}"))?;

    emit_sessions_updated(&app, &session_id);

    let pipeline_guard = state.try_acquire_pipeline(&app, &session_id)?;
    let settings_snapshot = state.snapshot_settings();
    spawn_prepare_pipeline_task(
        app,
        Arc::clone(&state.db),
        pipeline_guard,
        audio_dir,
        session_id.clone(),
        clean_title,
        category,
        duration_sec,
        settings_snapshot,
    );

    load_session_detail(&state.db, &session_id)
}

#[tauri::command]
fn list_sessions(
    state: State<'_, AppState>,
    query: Option<String>,
    category: Option<String>,
) -> Result<Vec<SessionRecord>, String> {
    state
        .db
        .list_sessions(query.as_deref(), category.as_deref())
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn get_session_detail(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SessionDetail, String> {
    load_session_detail(&state.db, &session_id)
}

#[tauri::command]
fn rename_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    title: String,
) -> Result<SessionDetail, String> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Err("Tiêu đề phiên không được để trống.".to_string());
    }

    state
        .db
        .update_session_title(&session_id, clean_title)
        .map_err(|e| format!("{e:#}"))?;

    if let Ok(mut guard) = state.recording.lock() {
        if let Some(active) = guard.as_mut().filter(|r| r.session_id == session_id) {
            active.title = clean_title.to_string();
            active.recorder.set_title(clean_title.to_string());
        }
    }

    emit_sessions_updated(&app, &session_id);
    load_session_detail(&state.db, &session_id)
}

#[tauri::command]
fn retry_chunk(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    chunk_id: String,
) -> Result<SessionDetail, String> {
    let pipeline_guard = state.try_acquire_pipeline(&app, &session_id)?;
    let settings_snapshot = state.snapshot_settings();
    state
        .db
        .update_session_status(
            &session_id,
            SessionStatus::Processing.as_str(),
            None,
            None,
            None,
        )
        .map_err(|e| format!("{e:#}"))?;
    emit_sessions_updated(&app, &session_id);

    spawn_retry_pipeline_task(
        app,
        Arc::clone(&state.db),
        pipeline_guard,
        session_id.clone(),
        Some(chunk_id),
        settings_snapshot,
    );

    load_session_detail(&state.db, &session_id)
}

#[tauri::command]
fn reprocess_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SessionDetail, String> {
    let pipeline_guard = state.try_acquire_pipeline(&app, &session_id)?;
    let session = state
        .db
        .get_session(&session_id)
        .map_err(|e| format!("{e:#}"))?
        .ok_or_else(|| format!("Không tìm thấy phiên '{session_id}'"))?;
    let chunks = state
        .db
        .list_chunks(&session_id)
        .map_err(|e| format!("{e:#}"))?;
    let settings_snapshot = state.snapshot_settings();

    state
        .db
        .update_session_status(
            &session_id,
            SessionStatus::Processing.as_str(),
            None,
            None,
            None,
        )
        .map_err(|e| format!("{e:#}"))?;
    emit_sessions_updated(&app, &session_id);

    if chunks.is_empty() {
        let audio_dir = session
            .audio_dir
            .as_deref()
            .map(PathBuf::from)
            .ok_or_else(|| "Phiên này không còn thư mục dữ liệu âm thanh gốc".to_string())?;
        spawn_prepare_pipeline_task(
            app,
            Arc::clone(&state.db),
            pipeline_guard,
            audio_dir,
            session_id.clone(),
            session.title,
            SessionCategory::parse(&session.category),
            session.duration_sec,
            settings_snapshot,
        );
    } else {
        spawn_retry_pipeline_task(
            app,
            Arc::clone(&state.db),
            pipeline_guard,
            session_id.clone(),
            None,
            settings_snapshot,
        );
    }

    load_session_detail(&state.db, &session_id)
}

#[tauri::command]
fn delete_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let is_active = state
        .recording
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|r| r.session_id == session_id))
        .unwrap_or(false);
    if is_active {
        return Err("Không thể xóa phiên đang ghi âm. Hãy dừng ghi trước.".to_string());
    }
    if state.is_pipeline_active(&session_id) {
        return Err(
            "Không thể xóa phiên đang chạy pipeline AI. Vui lòng đợi hoàn tất.".to_string(),
        );
    }

    let removed = state
        .db
        .delete_session(&session_id)
        .map_err(|e| format!("{e:#}"))?;

    if let Some(record) = removed {
        if let Some(audio_dir) = record.audio_dir {
            let path = PathBuf::from(audio_dir);
            if path.starts_with(&state.sessions_dir) {
                let _ = fs::remove_dir_all(path);
            }
        }
    }

    emit_sessions_updated(&app, &session_id);
    Ok(())
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.snapshot_settings()
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<AppSettings, String> {
    if !settings.vault_dir.trim().is_empty() {
        let _ = fs::create_dir_all(settings.vault_dir.trim());
    }
    settings::save_settings(&state.app_data_dir, &settings).map_err(|e| format!("{e:#}"))?;
    let mut guard = state
        .settings
        .lock()
        .map_err(|_| "Settings mutex poisoned".to_string())?;
    *guard = settings.clone();
    Ok(settings)
}

#[tauri::command]
fn get_api_key_status() -> Result<ApiKeyStatus, String> {
    secrets::get_api_key_status().map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn save_api_key(api_key: String) -> Result<ApiKeyStatus, String> {
    secrets::save_gemini_api_key(&api_key).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn delete_api_key() -> Result<ApiKeyStatus, String> {
    secrets::delete_gemini_api_key().map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn test_api_key(state: State<'_, AppState>) -> Result<String, String> {
    let api_key = secrets::get_gemini_api_key()
        .map_err(|e| format!("{e:#}"))?
        .ok_or_else(|| "Chưa lưu Gemini API Key trong Windows Credential Manager.".to_string())?;
    let model = state.snapshot_settings().gemini_model;
    pipeline::gemini::test_api_key(&api_key, &model)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn get_diagnostics(state: State<'_, AppState>) -> Result<SystemDiagnostics, String> {
    let vault_dir = state.snapshot_settings().vault_dir;
    let api_key_configured = secrets::get_api_key_status()
        .map(|s| s.configured)
        .unwrap_or(false);
    let (ffmpeg_available, ffmpeg_version) =
        tauri::async_runtime::spawn_blocking(pipeline::ffmpeg::check_ffmpeg)
            .await
            .unwrap_or((false, None));

    Ok(SystemDiagnostics {
        ffmpeg_available,
        ffmpeg_version,
        vault_dir,
        api_key_configured,
    })
}

#[tauri::command]
fn open_path_in_os(app: AppHandle, path: String) -> Result<(), String> {
    let target = Path::new(&path);
    if !target.exists() {
        return Err(format!("Đường dẫn không tồn tại: {path}"));
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("Không thể mở tệp/thư mục: {e}"))
}

#[tauri::command]
fn open_windows_mic_settings(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url("ms-settings:privacy-microphone", None::<&str>)
        .map_err(|e| format!("Không thể mở Cài đặt quyền Micro của Windows: {e}"))
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "Mở Sổ Họp AI", true, None::<&str>)?;
    let pause_item = MenuItem::with_id(
        app,
        "pause_resume",
        "Tạm dừng / Tiếp tục ghi",
        true,
        None::<&str>,
    )?;
    let stop_item = MenuItem::with_id(app, "stop", "Dừng ghi & Xử lý AI", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "Thoát ứng dụng", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show_item, &pause_item, &stop_item, &sep, &quit_item],
    )?;
    let icon = Image::from_bytes(TRAY_ICON_IDLE_PNG)?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Sổ Họp AI — Sẵn sàng")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            "pause_resume" => {
                let state = app.state::<AppState>();
                let status = state.recording_status();
                if status.state == "recording" {
                    let _ = pause_recording(app.clone(), state);
                } else if status.state == "paused" {
                    let _ = resume_recording(app.clone(), state);
                }
            }
            "stop" => {
                let state = app.state::<AppState>();
                if state.is_recording_active() {
                    let _ = stop_recording_sync(app, &state, true);
                    show_main_window(app);
                }
            }
            "quit" => {
                let state = app.state::<AppState>();
                if state.is_recording_active() {
                    let _ = stop_recording_sync(app, &state, false);
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from(".meeting-notes-data"));
            let sessions_dir = app_data_dir.join("sessions");
            let db_path = app_data_dir.join("meeting-notes.db");

            let _ = fs::create_dir_all(&sessions_dir);
            let loaded_settings = settings::load_settings(&app_data_dir);
            if !loaded_settings.vault_dir.trim().is_empty() {
                let _ = fs::create_dir_all(loaded_settings.vault_dir.trim());
            }
            let db = Arc::new(Database::open(&db_path).map_err(|e| {
                std::io::Error::other(format!("Failed opening SQLite database: {e:#}"))
            })?);
            let _ = db.recover_interrupted_sessions();

            // Background startup cleanup of expired MP3s inside completed sessions only.
            let cleanup_dir = sessions_dir.clone();
            let retention_days = loaded_settings.mp3_retention_days;
            std::thread::spawn(move || {
                settings::cleanup_expired_mp3s(&cleanup_dir, retention_days);
            });

            app.manage(AppState {
                db,
                app_data_dir,
                sessions_dir,
                settings: Mutex::new(loaded_settings),
                recording: Mutex::new(None),
                starting_recording: AtomicBool::new(false),
                active_pipelines: Arc::new(Mutex::new(HashSet::new())),
            });

            setup_tray(app.handle())?;

            // Periodic 65ms VU meter + clock emitter (active only while recording/paused).
            let emitter_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(65));
                loop {
                    ticker.tick().await;
                    let state = emitter_handle.state::<AppState>();
                    if state.is_recording_active() {
                        let status = state.recording_status();
                        let _ = emitter_handle.emit("recording-status", status);
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<AppState>();
                if state.is_recording_active() || state.has_any_active_pipeline() {
                    // Minimize to System Tray instead of aborting an active recording or AI pipeline.
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_audio_devices,
            get_recording_status,
            start_recording,
            pause_recording,
            resume_recording,
            stop_recording,
            import_audio_file,
            list_sessions,
            get_session_detail,
            rename_session,
            retry_chunk,
            reprocess_session,
            delete_session,
            get_settings,
            save_settings,
            get_api_key_status,
            save_api_key,
            delete_api_key,
            test_api_key,
            get_diagnostics,
            open_path_in_os,
            open_windows_mic_settings,
        ]);

    if let Err(err) = builder.run(tauri::generate_context!()) {
        eprintln!("Failed to run Sổ Họp AI: {err}");
    }
}
