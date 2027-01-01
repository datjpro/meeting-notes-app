//! Application settings persistence and expired MP3 cleanup utilities.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use serde::Deserialize;

use crate::models::{AppSettings, DeviceSelection, TranscriptStyle};

const SETTINGS_FILE_NAME: &str = "settings.json";
const SETTINGS_TMP_FILE_NAME: &str = "settings.json.tmp";
const SESSION_META_FILE_NAME: &str = "session.meta.json";
const DEFAULT_GEMINI_MODEL: &str = "gemini-2.5-flash";
const DEFAULT_MP3_RETENTION_DAYS: u32 = 7;
const DEFAULT_GLASS_OPACITY: u8 = 52;
const DEFAULT_BG_OVERLAY_OPACITY: u8 = 8;
const DEFAULT_KEEP_FULL_RECORDING: bool = true;
const SECONDS_PER_DAY: u64 = 86_400;

#[derive(Debug, Default, Deserialize)]
struct PartialAppSettings {
    vault_dir: Option<String>,
    gemini_model: Option<String>,
    transcript_style: Option<TranscriptStyle>,
    mp3_retention_days: Option<u32>,
    mic_selection: Option<DeviceSelection>,
    sys_selection: Option<DeviceSelection>,
    glass_opacity: Option<u8>,
    bg_overlay_opacity: Option<u8>,
    custom_bg_path: Option<String>,
    custom_sidebar_path: Option<String>,
    keep_full_recording: Option<bool>,
}

fn default_vault_dir(app_data_dir: &Path) -> String {
    let candidate = env::var_os("USERPROFILE")
        .filter(|value| !value.is_empty())
        .map(|profile| {
            PathBuf::from(profile)
                .join("Documents")
                .join("MeetingNotes")
        })
        .unwrap_or_else(|| app_data_dir.join("vault"));

    candidate.to_string_lossy().into_owned()
}

/// Builds the default `AppSettings` for the given application data directory.
#[must_use]
pub fn default_settings(app_data_dir: &Path) -> AppSettings {
    AppSettings {
        vault_dir: default_vault_dir(app_data_dir),
        gemini_model: DEFAULT_GEMINI_MODEL.to_string(),
        transcript_style: TranscriptStyle::Standard,
        mp3_retention_days: DEFAULT_MP3_RETENTION_DAYS,
        mic_selection: DeviceSelection::SystemDefault,
        sys_selection: DeviceSelection::SystemDefault,
        glass_opacity: DEFAULT_GLASS_OPACITY,
        bg_overlay_opacity: DEFAULT_BG_OVERLAY_OPACITY,
        custom_bg_path: None,
        custom_sidebar_path: None,
        keep_full_recording: DEFAULT_KEEP_FULL_RECORDING,
    }
}

/// Loads `AppSettings` from `<app_data_dir>/settings.json`, falling back cleanly to
/// sensible defaults if the file does not exist or contains missing/corrupt fields.
#[must_use]
pub fn load_settings(app_data_dir: &Path) -> AppSettings {
    let defaults = default_settings(app_data_dir);
    let settings_path = app_data_dir.join(SETTINGS_FILE_NAME);

    let Ok(raw) = fs::read_to_string(&settings_path) else {
        return defaults;
    };

    let Ok(parsed) = serde_json::from_str::<PartialAppSettings>(&raw) else {
        return defaults;
    };

    AppSettings {
        vault_dir: parsed
            .vault_dir
            .filter(|dir| !dir.trim().is_empty())
            .unwrap_or(defaults.vault_dir),
        gemini_model: parsed
            .gemini_model
            .filter(|model| !model.trim().is_empty())
            .unwrap_or(defaults.gemini_model),
        transcript_style: parsed.transcript_style.unwrap_or(defaults.transcript_style),
        mp3_retention_days: parsed
            .mp3_retention_days
            .unwrap_or(defaults.mp3_retention_days),
        mic_selection: parsed.mic_selection.unwrap_or(defaults.mic_selection),
        sys_selection: parsed.sys_selection.unwrap_or(defaults.sys_selection),
        glass_opacity: parsed
            .glass_opacity
            .unwrap_or(defaults.glass_opacity)
            .clamp(30, 92),
        bg_overlay_opacity: parsed
            .bg_overlay_opacity
            .unwrap_or(defaults.bg_overlay_opacity)
            .clamp(0, 60),
        custom_bg_path: parsed.custom_bg_path.filter(|p| !p.trim().is_empty()),
        custom_sidebar_path: parsed.custom_sidebar_path.filter(|p| !p.trim().is_empty()),
        keep_full_recording: parsed
            .keep_full_recording
            .unwrap_or(defaults.keep_full_recording),
    }
}

/// Persists `AppSettings` to `<app_data_dir>/settings.json`, creating parent directories
/// automatically if they do not yet exist.
pub fn save_settings(app_data_dir: &Path, settings: &AppSettings) -> Result<()> {
    fs::create_dir_all(app_data_dir).with_context(|| {
        format!(
            "failed to create settings directory: {}",
            app_data_dir.display()
        )
    })?;

    let serialized =
        serde_json::to_string_pretty(settings).context("failed to serialize app settings")?;
    let target_path = app_data_dir.join(SETTINGS_FILE_NAME);
    let temp_path = app_data_dir.join(SETTINGS_TMP_FILE_NAME);

    fs::write(&temp_path, &serialized).with_context(|| {
        format!(
            "failed to write temporary settings file: {}",
            temp_path.display()
        )
    })?;

    if fs::rename(&temp_path, &target_path).is_err() {
        let _ = fs::remove_file(&temp_path);
        fs::write(&target_path, &serialized)
            .with_context(|| format!("failed to write settings file: {}", target_path.display()))?;
    }

    Ok(())
}

/// Deletes compressed `.mp3` files older than `retention_days` inside **completed**
/// session folders only. Never touches `.pcm` files or incomplete sessions.
pub fn cleanup_expired_mp3s(sessions_root: &Path, retention_days: u32) {
    let Ok(entries) = fs::read_dir(sessions_root) else {
        return;
    };

    let now = SystemTime::now();
    let max_age = Duration::from_secs(u64::from(retention_days).saturating_mul(SECONDS_PER_DAY));
    let delete_immediately = retention_days == 0;

    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }

        let session_dir = entry.path();
        if !is_completed_session_dir(&session_dir) {
            continue;
        }

        delete_expired_mp3s_in_dir(&session_dir, now, max_age, delete_immediately);
    }
}

/// A session folder is considered completed only when:
/// 1. If `session.meta.json` exists, it parses cleanly and any `status` field equals `"completed"`.
/// 2. No `.pcm` files remain anywhere inside the folder (raw PCMs are only removed after 100%
///    of chunks reach `completed`).
fn is_completed_session_dir(session_dir: &Path) -> bool {
    let meta_path = session_dir.join(SESSION_META_FILE_NAME);
    if meta_path.is_file() {
        let Ok(raw) = fs::read_to_string(&meta_path) else {
            return false;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return false;
        };
        if value
            .get("status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| status != "completed")
        {
            return false;
        }
    }

    !has_pcm_files(session_dir)
}

fn has_pcm_files(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        // Conservative: if directory cannot be inspected, assume PCM files may still exist.
        return true;
    };

    for entry in entries {
        let Ok(entry) = entry else {
            return true;
        };
        let Ok(file_type) = entry.file_type() else {
            return true;
        };
        if file_type.is_symlink() {
            continue;
        }

        let path = entry.path();
        if (file_type.is_dir() && has_pcm_files(&path))
            || (file_type.is_file() && has_extension(&path, "pcm"))
        {
            return true;
        }
    }

    false
}

fn delete_expired_mp3s_in_dir(
    dir: &Path,
    now: SystemTime,
    max_age: Duration,
    delete_immediately: bool,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }

        let path = entry.path();
        if file_type.is_dir() {
            delete_expired_mp3s_in_dir(&path, now, max_age, delete_immediately);
            continue;
        }

        if !file_type.is_file() || !has_extension(&path, "mp3") {
            continue;
        }
        // Preserve full session playback recordings (`full.mp3`); only expire chunk slices.
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("full.mp3"))
        {
            continue;
        }

        let expired = delete_immediately
            || entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= max_age);

        if expired {
            let _ = fs::remove_file(&path);
        }
    }
}

fn has_extension(path: &Path, expected_ext: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(expected_ext))
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn make_temp_dir(label: &str) -> Result<PathBuf> {
        let dir = env::temp_dir().join(format!("meeting-notes-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    #[test]
    fn load_settings_returns_defaults_when_missing() -> Result<()> {
        let temp_dir = make_temp_dir("settings-defaults")?;
        let settings = load_settings(&temp_dir);

        assert_eq!(settings.gemini_model, "gemini-2.5-flash");
        assert_eq!(settings.transcript_style, TranscriptStyle::Standard);
        assert_eq!(settings.mp3_retention_days, 7);
        assert_eq!(settings.mic_selection, DeviceSelection::SystemDefault);
        assert_eq!(settings.sys_selection, DeviceSelection::SystemDefault);
        assert_eq!(settings.glass_opacity, 52);
        assert_eq!(settings.bg_overlay_opacity, 8);
        assert!(settings.custom_bg_path.is_none());
        assert!(settings.custom_sidebar_path.is_none());
        assert!(!settings.vault_dir.trim().is_empty());

        let _ = fs::remove_dir_all(&temp_dir);
        Ok(())
    }

    #[test]
    fn save_and_load_settings_roundtrip() -> Result<()> {
        let temp_dir = make_temp_dir("settings-roundtrip")?;
        let nested_dir = temp_dir.join("nested").join("config");

        let custom = AppSettings {
            vault_dir: "D:\\CustomVault\\Notes".to_string(),
            gemini_model: "gemini-2.5-pro".to_string(),
            transcript_style: TranscriptStyle::ObsidianCallout,
            mp3_retention_days: 14,
            mic_selection: DeviceSelection::Pinned {
                device_id: "{mic-1}".to_string(),
                name: "USB Mic".to_string(),
            },
            sys_selection: DeviceSelection::Pinned {
                device_id: "{spk-1}".to_string(),
                name: "Headphones".to_string(),
            },
            glass_opacity: 44,
            bg_overlay_opacity: 16,
            custom_bg_path: Some("C:\\theme\\bg.png".to_string()),
            custom_sidebar_path: Some("C:\\theme\\sidebar.webp".to_string()),
            keep_full_recording: false,
        };

        save_settings(&nested_dir, &custom)?;
        let loaded = load_settings(&nested_dir);

        assert_eq!(loaded.vault_dir, custom.vault_dir);
        assert_eq!(loaded.gemini_model, custom.gemini_model);
        assert_eq!(loaded.transcript_style, custom.transcript_style);
        assert_eq!(loaded.mp3_retention_days, custom.mp3_retention_days);
        assert_eq!(loaded.mic_selection, custom.mic_selection);
        assert_eq!(loaded.sys_selection, custom.sys_selection);
        assert_eq!(loaded.glass_opacity, 44);
        assert_eq!(loaded.bg_overlay_opacity, 16);
        assert_eq!(loaded.custom_bg_path, custom.custom_bg_path);
        assert_eq!(loaded.custom_sidebar_path, custom.custom_sidebar_path);
        assert!(!loaded.keep_full_recording);

        let _ = fs::remove_dir_all(&temp_dir);
        Ok(())
    }

    #[test]
    fn cleanup_expired_mp3s_skips_incomplete_and_never_touches_pcm() -> Result<()> {
        let sessions_root = make_temp_dir("mp3-cleanup")?;

        // 1. Incomplete session because raw PCM still exists.
        let incomplete_pcm = sessions_root.join("sess-pcm");
        fs::create_dir_all(&incomplete_pcm)?;
        fs::write(incomplete_pcm.join("mic.pcm"), b"pcm-bytes")?;
        fs::write(incomplete_pcm.join("mic_001.mp3"), b"mp3-bytes")?;

        // 2. Incomplete session because metadata status is failed.
        let incomplete_meta = sessions_root.join("sess-failed");
        fs::create_dir_all(&incomplete_meta)?;
        fs::write(
            incomplete_meta.join("session.meta.json"),
            r#"{"status":"failed"}"#,
        )?;
        fs::write(incomplete_meta.join("sys_001.mp3"), b"mp3-bytes")?;

        // 3. Completed session (no PCM, status completed) with nested MP3.
        let completed_dir = sessions_root.join("sess-completed");
        let completed_segments = completed_dir.join("segments");
        fs::create_dir_all(&completed_segments)?;
        fs::write(
            completed_dir.join("session.meta.json"),
            r#"{"status":"completed"}"#,
        )?;
        fs::write(completed_segments.join("mic_001.mp3"), b"mp3-bytes")?;
        fs::write(completed_dir.join("full.mp3"), b"full-recording")?;
        fs::write(completed_dir.join("notes.md"), b"# Notes")?;

        // Retention of 7 days should keep freshly created completed MP3.
        cleanup_expired_mp3s(&sessions_root, 7);
        assert!(completed_segments.join("mic_001.mp3").exists());
        assert!(completed_dir.join("full.mp3").exists());

        // Retention of 0 days should delete only completed session's chunk MP3s (never full.mp3).
        cleanup_expired_mp3s(&sessions_root, 0);
        assert!(incomplete_pcm.join("mic.pcm").exists());
        assert!(incomplete_pcm.join("mic_001.mp3").exists());
        assert!(incomplete_meta.join("sys_001.mp3").exists());
        assert!(!completed_segments.join("mic_001.mp3").exists());
        assert!(completed_dir.join("full.mp3").exists());
        assert!(completed_dir.join("session.meta.json").exists());
        assert!(completed_dir.join("notes.md").exists());

        let _ = fs::remove_dir_all(&sessions_root);
        Ok(())
    }
}
