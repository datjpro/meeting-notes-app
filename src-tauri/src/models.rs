//! Shared data models serialized between Tauri Rust backend and React frontend.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionCategory {
    Meeting,
    Lecture,
    Interview,
}

impl SessionCategory {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Meeting => "meeting",
            Self::Lecture => "lecture",
            Self::Interview => "interview",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Self {
        match s {
            "lecture" => Self::Lecture,
            "interview" => Self::Interview,
            _ => Self::Meeting,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Recording,
    Processing,
    Completed,
    Failed,
}

impl SessionStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Recording => "recording",
            Self::Processing => "processing",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Self {
        match s {
            "recording" => Self::Recording,
            "processing" => Self::Processing,
            "completed" => Self::Completed,
            _ => Self::Failed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChunkStatus {
    Pending,
    Processing,
    Completed,
    Failed,
}

impl ChunkStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Processing => "processing",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Self {
        match s {
            "pending" => Self::Pending,
            "processing" => Self::Processing,
            "completed" => Self::Completed,
            _ => Self::Failed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptStyle {
    Standard,
    ObsidianCallout,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum DeviceSelection {
    SystemDefault,
    Pinned { device_id: String, name: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioDevicesSnapshot {
    pub mics: Vec<AudioDeviceInfo>,
    pub speakers: Vec<AudioDeviceInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingStatusEvent {
    pub state: String, // "idle" | "recording" | "paused"
    pub session_id: Option<String>,
    pub elapsed_secs: f64,
    pub mic_level: f32,
    pub sys_level: f32,
    pub mic_warning: Option<String>,
    pub sys_warning: Option<String>,
    pub mic_reconnects: u64,
    pub sys_reconnects: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderRecord {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub session_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRecord {
    pub id: String,
    pub title: String,
    pub category: String,
    pub created_at: String,
    pub duration_sec: i64,
    pub audio_dir: Option<String>,
    pub markdown_path: Option<String>,
    pub status: String,
    pub error_message: Option<String>,
    pub total_chunks: i64,
    pub completed_chunks: i64,
    pub failed_chunks: i64,
    #[serde(default)]
    pub folder_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkRecord {
    pub id: String,
    pub session_id: String,
    pub source: String, // "mic" | "sys"
    pub batch_index: i64,
    pub segment_map_json: String,
    pub result_json: Option<String>,
    pub status: String,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDetail {
    pub session: SessionRecord,
    pub chunks: Vec<ChunkRecord>,
    pub markdown_content: Option<String>,
    #[serde(default)]
    pub has_audio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SegmentMeta {
    pub id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub audio_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscribedSegment {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergedUtterance {
    pub id: String,
    pub speaker: String, // "Bạn" or "Người khác"
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

fn default_glass_opacity() -> u8 {
    52
}

fn default_bg_overlay_opacity() -> u8 {
    8
}

fn default_keep_full_recording() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub vault_dir: String,
    pub gemini_model: String,
    pub transcript_style: TranscriptStyle,
    pub mp3_retention_days: u32,
    pub mic_selection: DeviceSelection,
    pub sys_selection: DeviceSelection,
    #[serde(default = "default_glass_opacity")]
    pub glass_opacity: u8,
    #[serde(default = "default_bg_overlay_opacity")]
    pub bg_overlay_opacity: u8,
    #[serde(default)]
    pub custom_bg_path: Option<String>,
    #[serde(default)]
    pub custom_sidebar_path: Option<String>,
    #[serde(default = "default_keep_full_recording")]
    pub keep_full_recording: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomThemeImages {
    pub bg_data_url: Option<String>,
    pub sidebar_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiKeyStatus {
    pub configured: bool,
    pub masked_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemDiagnostics {
    pub ffmpeg_available: bool,
    pub ffmpeg_version: Option<String>,
    pub vault_dir: String,
    pub api_key_configured: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PipelineProgressEvent {
    pub session_id: String,
    pub stage: String,
    pub message: String,
    pub completed_chunks: usize,
    pub total_chunks: usize,
}
