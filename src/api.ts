import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  ApiKeyStatus,
  AppSettings,
  AudioDevicesSnapshot,
  BulkDeleteResult,
  CustomThemeImages,
  FolderRecord,
  PipelineProgressEvent,
  RecordingStatusEvent,
  SessionCategory,
  SessionDetail,
  SessionRecord,
  SystemDiagnostics,
} from "./types";

export const IDLE_RECORDING_STATUS: RecordingStatusEvent = {
  state: "idle",
  session_id: null,
  elapsed_secs: 0,
  mic_level: 0,
  sys_level: 0,
  mic_warning: null,
  sys_warning: null,
  mic_reconnects: 0,
  sys_reconnects: 0,
};

const PREVIEW_DEFAULT_SETTINGS: AppSettings = {
  vault_dir: "",
  gemini_model: "gemini-2.5-flash",
  transcript_style: "standard",
  mp3_retention_days: 7,
  mic_selection: { mode: "system_default" },
  sys_selection: { mode: "system_default" },
  glass_opacity: 52,
  bg_overlay_opacity: 8,
  custom_bg_path: null,
  custom_sidebar_path: null,
  keep_full_recording: true,
};

const TAURI_UNAVAILABLE_MSG =
  "Tính năng này yêu cầu chạy ứng dụng desktop Tauri (Windows 11) thay vì trình duyệt web.";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function formatApiError(error: unknown): string {
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return "Đã xảy ra lỗi không xác định khi giao tiếp với hệ thống.";
}

function assertTauriRuntime(): void {
  if (!isTauriRuntime()) {
    throw new Error(TAURI_UNAVAILABLE_MSG);
  }
}

export async function listAudioDevices(): Promise<AudioDevicesSnapshot> {
  if (!isTauriRuntime()) {
    return { mics: [], speakers: [] };
  }
  return invoke<AudioDevicesSnapshot>("list_audio_devices");
}

export async function getRecordingStatus(): Promise<RecordingStatusEvent> {
  if (!isTauriRuntime()) {
    return IDLE_RECORDING_STATUS;
  }
  return invoke<RecordingStatusEvent>("get_recording_status");
}

export async function startRecording(
  title: string,
  category: SessionCategory,
): Promise<SessionRecord> {
  assertTauriRuntime();
  return invoke<SessionRecord>("start_recording", { title, category });
}

export async function pauseRecording(): Promise<RecordingStatusEvent> {
  assertTauriRuntime();
  return invoke<RecordingStatusEvent>("pause_recording");
}

export async function resumeRecording(): Promise<RecordingStatusEvent> {
  assertTauriRuntime();
  return invoke<RecordingStatusEvent>("resume_recording");
}

export async function stopRecording(): Promise<SessionDetail> {
  assertTauriRuntime();
  return invoke<SessionDetail>("stop_recording");
}

export async function importAudioFile(
  filePath: string,
  title: string,
  category: SessionCategory,
): Promise<SessionDetail> {
  assertTauriRuntime();
  return invoke<SessionDetail>("import_audio_file", {
    filePath,
    title,
    category,
  });
}

export async function listSessions(
  query?: string,
  category?: string,
): Promise<SessionRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  const normalizedQuery = query && query.trim().length > 0 ? query.trim() : null;
  const normalizedCategory =
    category && category.trim().length > 0 && category !== "all"
      ? category.trim()
      : null;
  return invoke<SessionRecord[]>("list_sessions", {
    query: normalizedQuery,
    category: normalizedCategory,
  });
}

export async function getSessionDetail(sessionId: string): Promise<SessionDetail> {
  assertTauriRuntime();
  return invoke<SessionDetail>("get_session_detail", { sessionId });
}

/**
 * Lazily fetches raw MP3 bytes as an `ArrayBuffer` (zero base64 overhead) and
 * returns a lightweight `blob:` URL ready for `<audio src={url} />`.
 */
export async function getSessionAudioUrl(sessionId: string): Promise<string> {
  assertTauriRuntime();
  const data = await invoke<ArrayBuffer>("get_session_audio", { sessionId });
  const blob = new Blob([data], { type: "audio/mpeg" });
  return URL.createObjectURL(blob);
}

export async function renameSession(
  sessionId: string,
  title: string,
): Promise<SessionDetail> {
  assertTauriRuntime();
  return invoke<SessionDetail>("rename_session", { sessionId, title });
}

export async function retryChunk(
  sessionId: string,
  chunkId: string,
): Promise<SessionDetail> {
  assertTauriRuntime();
  return invoke<SessionDetail>("retry_chunk", { sessionId, chunkId });
}

export async function reprocessSession(
  sessionId: string,
): Promise<SessionDetail> {
  assertTauriRuntime();
  return invoke<SessionDetail>("reprocess_session", { sessionId });
}

export async function deleteSession(sessionId: string): Promise<void> {
  assertTauriRuntime();
  return invoke<void>("delete_session", { sessionId });
}

export async function deleteSessionsBulk(
  sessionIds: string[],
): Promise<BulkDeleteResult> {
  assertTauriRuntime();
  return invoke<BulkDeleteResult>("delete_sessions_bulk", { sessionIds });
}

export async function listFolders(): Promise<FolderRecord[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<FolderRecord[]>("list_folders");
}

export async function createFolder(name: string): Promise<FolderRecord> {
  assertTauriRuntime();
  return invoke<FolderRecord>("create_folder", { name });
}

export async function renameFolder(
  folderId: string,
  name: string,
): Promise<void> {
  assertTauriRuntime();
  return invoke<void>("rename_folder", { folderId, name });
}

export async function deleteFolder(folderId: string): Promise<void> {
  assertTauriRuntime();
  return invoke<void>("delete_folder", { folderId });
}

export async function moveSessionsToFolder(
  sessionIds: string[],
  folderId: string | null,
): Promise<number> {
  assertTauriRuntime();
  return invoke<number>("move_sessions_to_folder", { sessionIds, folderId });
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauriRuntime()) {
    return PREVIEW_DEFAULT_SETTINGS;
  }
  return invoke<AppSettings>("get_settings");
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  assertTauriRuntime();
  return invoke<AppSettings>("save_settings", { settings });
}

export async function getCustomThemeImages(): Promise<CustomThemeImages> {
  if (!isTauriRuntime()) {
    return { bg_data_url: null, sidebar_data_url: null };
  }
  return invoke<CustomThemeImages>("get_custom_theme_images");
}

export async function setCustomThemeImage(
  slot: "bg" | "sidebar",
  sourcePath: string,
): Promise<string> {
  assertTauriRuntime();
  return invoke<string>("set_custom_theme_image", { slot, sourcePath });
}

export async function clearCustomThemeImage(
  slot: "bg" | "sidebar",
): Promise<void> {
  assertTauriRuntime();
  return invoke<void>("clear_custom_theme_image", { slot });
}

export async function pickImageFile(): Promise<string | null> {
  assertTauriRuntime();
  const selected = await open({
    multiple: false,
    filters: [
      {
        name: "Hình ảnh",
        extensions: ["png", "jpg", "jpeg", "webp", "bmp"],
      },
    ],
  });
  if (typeof selected === "string") {
    return selected;
  }
  if (Array.isArray(selected)) {
    return selected[0] ?? null;
  }
  return null;
}

export async function getApiKeyStatus(): Promise<ApiKeyStatus> {
  if (!isTauriRuntime()) {
    return { configured: false, masked_hint: null };
  }
  return invoke<ApiKeyStatus>("get_api_key_status");
}

export async function saveApiKey(apiKey: string): Promise<ApiKeyStatus> {
  assertTauriRuntime();
  return invoke<ApiKeyStatus>("save_api_key", { apiKey });
}

export async function deleteApiKey(): Promise<ApiKeyStatus> {
  assertTauriRuntime();
  return invoke<ApiKeyStatus>("delete_api_key");
}

export async function testApiKey(): Promise<string> {
  assertTauriRuntime();
  return invoke<string>("test_api_key");
}

export async function getDiagnostics(): Promise<SystemDiagnostics> {
  if (!isTauriRuntime()) {
    return {
      ffmpeg_available: false,
      ffmpeg_version: null,
      vault_dir: "",
      api_key_configured: false,
    };
  }
  return invoke<SystemDiagnostics>("get_diagnostics");
}

export async function openPathInOs(path: string): Promise<void> {
  assertTauriRuntime();
  return invoke<void>("open_path_in_os", { path });
}

export async function openWindowsMicSettings(): Promise<void> {
  assertTauriRuntime();
  return invoke<void>("open_windows_mic_settings");
}

export async function pickAudioFile(): Promise<string | null> {
  assertTauriRuntime();
  const selected = await open({
    multiple: false,
    filters: [
      {
        name: "Âm thanh & Video",
        extensions: [
          "mp3",
          "wav",
          "m4a",
          "mp4",
          "mkv",
          "ogg",
          "flac",
          "webm",
          "pcm",
        ],
      },
    ],
  });
  if (typeof selected === "string") {
    return selected;
  }
  if (Array.isArray(selected)) {
    return selected[0] ?? null;
  }
  return null;
}

export async function pickVaultFolder(): Promise<string | null> {
  assertTauriRuntime();
  const selected = await open({
    directory: true,
    multiple: false,
  });
  if (typeof selected === "string") {
    return selected;
  }
  if (Array.isArray(selected)) {
    return selected[0] ?? null;
  }
  return null;
}

async function listenAliases<T>(
  eventNames: readonly string[],
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const unlisteners = await Promise.all(
    eventNames.map((name) =>
      listen<T>(name, (event) => {
        handler(event.payload);
      }),
    ),
  );
  return () => {
    for (const unlisten of unlisteners) {
      unlisten();
    }
  };
}

export function onRecordingStatus(
  handler: (event: RecordingStatusEvent) => void,
): Promise<UnlistenFn> {
  return listenAliases<RecordingStatusEvent>(
    ["recording-status", "recording_status"],
    handler,
  );
}

export function onPipelineProgress(
  handler: (event: PipelineProgressEvent) => void,
): Promise<UnlistenFn> {
  return listenAliases<PipelineProgressEvent>(
    ["pipeline-progress", "pipeline_progress"],
    handler,
  );
}

export function onSessionsUpdated(
  handler: (sessionId?: string) => void,
): Promise<UnlistenFn> {
  return listenAliases<unknown>(
    ["sessions-updated", "sessions_updated"],
    (payload) => {
      handler(typeof payload === "string" ? payload : undefined);
    },
  );
}

export function onFoldersUpdated(handler: () => void): Promise<UnlistenFn> {
  return listenAliases<unknown>(
    ["folders-updated", "folders_updated"],
    () => {
      handler();
    },
  );
}

export function onRecordingStopped(
  handler: (sessionId: string) => void,
): Promise<UnlistenFn> {
  return listenAliases<unknown>(
    ["recording-stopped", "recording_stopped"],
    (payload) => {
      if (typeof payload === "string" && payload.trim().length > 0) {
        handler(payload);
      }
    },
  );
}

export async function onNativeFileDrop(handlers: {
  onHoverChange?: (hovering: boolean) => void;
  onDrop: (paths: string[]) => void;
}): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  const webview = getCurrentWebview();
  return webview.onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === "enter" || payload.type === "over") {
      handlers.onHoverChange?.(true);
    } else if (payload.type === "leave") {
      handlers.onHoverChange?.(false);
    } else if (payload.type === "drop") {
      handlers.onHoverChange?.(false);
      if (payload.paths.length > 0) {
        handlers.onDrop(payload.paths);
      }
    }
  });
}
