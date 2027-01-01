export type SessionCategory = "meeting" | "lecture" | "interview";
export type SessionStatus = "recording" | "processing" | "completed" | "failed";
export type ChunkStatus = "pending" | "processing" | "completed" | "failed";
export type TranscriptStyle = "standard" | "obsidian_callout";

export type DeviceSelection =
  | { mode: "system_default" }
  | { mode: "pinned"; device_id: string; name: string };

export interface AudioDeviceInfo {
  id: string;
  name: string;
  is_default: boolean;
}

export interface AudioDevicesSnapshot {
  mics: AudioDeviceInfo[];
  speakers: AudioDeviceInfo[];
}

export interface RecordingStatusEvent {
  state: "idle" | "recording" | "paused";
  session_id: string | null;
  elapsed_secs: number;
  mic_level: number;
  sys_level: number;
  mic_warning: string | null;
  sys_warning: string | null;
  mic_reconnects: number;
  sys_reconnects: number;
}

export interface SessionRecord {
  id: string;
  title: string;
  category: SessionCategory;
  created_at: string;
  duration_sec: number;
  audio_dir: string | null;
  markdown_path: string | null;
  status: SessionStatus;
  error_message: string | null;
  total_chunks: number;
  completed_chunks: number;
  failed_chunks: number;
}

export interface ChunkRecord {
  id: string;
  session_id: string;
  source: "mic" | "sys";
  batch_index: number;
  segment_map_json: string;
  result_json: string | null;
  status: ChunkStatus;
  error_message: string | null;
}

export interface SessionDetail {
  session: SessionRecord;
  chunks: ChunkRecord[];
  markdown_content: string | null;
}

export interface AppSettings {
  vault_dir: string;
  gemini_model: string;
  transcript_style: TranscriptStyle;
  mp3_retention_days: number;
  mic_selection: DeviceSelection;
  sys_selection: DeviceSelection;
}

export interface ApiKeyStatus {
  configured: boolean;
  masked_hint: string | null;
}

export interface SystemDiagnostics {
  ffmpeg_available: boolean;
  ffmpeg_version: string | null;
  vault_dir: string;
  api_key_configured: boolean;
}

export interface PipelineProgressEvent {
  session_id: string;
  stage: string;
  message: string;
  completed_chunks: number;
  total_chunks: number;
}
