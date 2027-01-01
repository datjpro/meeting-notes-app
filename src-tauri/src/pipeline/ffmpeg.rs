//! FFmpeg subprocess wrapper for slicing raw PCM into MP3 Mono 16kHz 32kbps
//! and importing arbitrary media files into raw 16kHz Mono `s16le` PCM.

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

use anyhow::{anyhow, Context, Result};

/// Resolve bundled sidecar `ffmpeg` next to the executable if present,
/// otherwise rely on `ffmpeg` in `PATH`.
fn resolve_ffmpeg_binary() -> OsString {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join(if cfg!(windows) {
                "ffmpeg.exe"
            } else {
                "ffmpeg"
            });
            if candidate.is_file() {
                return candidate.into_os_string();
            }
        }
    }
    OsString::from("ffmpeg")
}

/// Build an FFmpeg `Command` configured to hide console windows on Windows.
fn new_ffmpeg_command() -> Command {
    let mut cmd = Command::new(resolve_ffmpeg_binary());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Check whether FFmpeg is executable and return `(available, first_version_line)`.
#[must_use]
pub fn check_ffmpeg() -> (bool, Option<String>) {
    let output = match new_ffmpeg_command().arg("-version").output() {
        Ok(out) => out,
        Err(_) => return (false, None),
    };

    if !output.status.success() {
        return (false, None);
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let version_line = stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToOwned::to_owned);

    (true, version_line)
}

/// Slice `[start_ms..end_ms]` from a 16kHz Mono `s16le` PCM file and encode to
/// **MP3 Mono 16kHz 32kbps** (Architecture Invariant #9).
pub fn slice_pcm_to_mp3(pcm_path: &Path, start_ms: u64, end_ms: u64, out_mp3: &Path) -> Result<()> {
    if end_ms <= start_ms {
        return Err(anyhow!(
            "Invalid audio slice range: start_ms={start_ms}, end_ms={end_ms}"
        ));
    }
    if !pcm_path.exists() {
        return Err(anyhow!("Source PCM file not found: {}", pcm_path.display()));
    }
    if let Some(parent) = out_mp3.parent() {
        std::fs::create_dir_all(parent).with_context(|| {
            format!("Failed creating output MP3 directory: {}", parent.display())
        })?;
    }

    let start_s = format!("{:.3}", start_ms as f64 / 1000.0);
    let dur_s = format!("{:.3}", (end_ms - start_ms) as f64 / 1000.0);

    let output = new_ffmpeg_command()
        .args([
            "-y", "-f", "s16le", "-ar", "16000", "-ac", "1", "-ss", &start_s, "-t", &dur_s, "-i",
        ])
        .arg(pcm_path)
        .args([
            "-ac",
            "1",
            "-ar",
            "16000",
            "-b:a",
            "32k",
            "-codec:a",
            "libmp3lame",
        ])
        .arg(out_mp3)
        .output()
        .context("Failed to execute FFmpeg while slicing PCM to MP3")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!(
            "FFmpeg failed encoding {} (exit {:?}): {}",
            out_mp3.display(),
            output.status.code(),
            stderr.trim()
        ));
    }

    Ok(())
}

/// Import an audio/video file (`.mp3`, `.wav`, `.m4a`, `.mp4`, `.mkv`, `.ogg`,
/// `.flac`, `.webm`, or raw `.pcm`) into a 16kHz Mono `s16le` PCM file (`out_pcm`),
/// returning the resulting duration in seconds.
pub fn import_media_to_sys_pcm(input_path: &Path, out_pcm: &Path) -> Result<i64> {
    if !input_path.exists() {
        return Err(anyhow!(
            "Input media file not found: {}",
            input_path.display()
        ));
    }
    if let Some(parent) = out_pcm.parent() {
        std::fs::create_dir_all(parent).with_context(|| {
            format!("Failed creating output PCM directory: {}", parent.display())
        })?;
    }

    let is_raw_pcm = input_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pcm"));

    if is_raw_pcm {
        std::fs::copy(input_path, out_pcm).with_context(|| {
            format!(
                "Failed copying raw PCM {} -> {}",
                input_path.display(),
                out_pcm.display()
            )
        })?;
    } else {
        let output = new_ffmpeg_command()
            .args(["-y", "-i"])
            .arg(input_path)
            .args([
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "s16le",
                "-acodec",
                "pcm_s16le",
            ])
            .arg(out_pcm)
            .output()
            .context("Failed to execute FFmpeg while importing media file")?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(anyhow!(
                "FFmpeg failed converting {} to PCM (exit {:?}): {}",
                input_path.display(),
                output.status.code(),
                stderr.trim()
            ));
        }
    }

    let byte_len = std::fs::metadata(out_pcm)
        .with_context(|| format!("Failed reading metadata of {}", out_pcm.display()))?
        .len();
    let duration_sec = pcm_bytes_to_duration_sec(byte_len);
    Ok(duration_sec)
}

/// Mix non-empty `mic.pcm` and `sys.pcm` (16kHz Mono `s16le`) into a single compact
/// playback recording `full.mp3` (**16kHz Mono 32kbps**, ~14.4 MB/hour).
/// Returns `Ok(true)` if an MP3 was created, or `Ok(false)` if both sources are empty.
pub fn encode_full_recording_mp3(audio_dir: &Path, out_mp3: &Path) -> Result<bool> {
    let mic_pcm = audio_dir.join("mic.pcm");
    let sys_pcm = audio_dir.join("sys.pcm");

    let has_mic = std::fs::metadata(&mic_pcm).is_ok_and(|m| m.is_file() && m.len() > 0);
    let has_sys = std::fs::metadata(&sys_pcm).is_ok_and(|m| m.is_file() && m.len() > 0);

    if !has_mic && !has_sys {
        return Ok(false);
    }

    if let Some(parent) = out_mp3.parent() {
        std::fs::create_dir_all(parent).with_context(|| {
            format!("Failed creating output MP3 directory: {}", parent.display())
        })?;
    }

    let tmp_mp3 = out_mp3.with_extension("mp3.tmp");
    let mut cmd = new_ffmpeg_command();
    cmd.arg("-y");

    match (has_mic, has_sys) {
        (true, true) => {
            cmd.args(["-f", "s16le", "-ar", "16000", "-ac", "1", "-i"])
                .arg(&mic_pcm)
                .args(["-f", "s16le", "-ar", "16000", "-ac", "1", "-i"])
                .arg(&sys_pcm)
                .args([
                    "-filter_complex",
                    "amix=inputs=2:duration=longest:dropout_transition=0:normalize=0",
                ]);
        }
        (true, false) => {
            cmd.args(["-f", "s16le", "-ar", "16000", "-ac", "1", "-i"])
                .arg(&mic_pcm);
        }
        (false, true) => {
            cmd.args(["-f", "s16le", "-ar", "16000", "-ac", "1", "-i"])
                .arg(&sys_pcm);
        }
        (false, false) => return Ok(false),
    }

    let output = cmd
        .args([
            "-ac",
            "1",
            "-ar",
            "16000",
            "-b:a",
            "32k",
            "-codec:a",
            "libmp3lame",
            "-f",
            "mp3",
        ])
        .arg(&tmp_mp3)
        .output()
        .context("Failed to execute FFmpeg while encoding full recording MP3")?;

    if !output.status.success() {
        let _ = std::fs::remove_file(&tmp_mp3);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!(
            "FFmpeg failed encoding full recording {} (exit {:?}): {}",
            out_mp3.display(),
            output.status.code(),
            stderr.trim()
        ));
    }

    if std::fs::rename(&tmp_mp3, out_mp3).is_err() {
        let _ = std::fs::copy(&tmp_mp3, out_mp3);
        let _ = std::fs::remove_file(&tmp_mp3);
    }

    Ok(true)
}

#[must_use]
fn pcm_bytes_to_duration_sec(byte_len: u64) -> i64 {
    if byte_len == 0 {
        return 0;
    }
    // 16kHz * 1 channel * 2 bytes/sample = 32,000 bytes/sec.
    let rounded = (byte_len as f64 / 32_000.0).round() as i64;
    rounded.max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_slice_range() {
        let err = slice_pcm_to_mp3(
            Path::new("nonexistent.pcm"),
            5_000,
            5_000,
            Path::new("out.mp3"),
        );
        assert!(err.is_err());
    }

    #[test]
    fn computes_duration_from_pcm_byte_len() {
        assert_eq!(pcm_bytes_to_duration_sec(0), 0);
        assert_eq!(pcm_bytes_to_duration_sec(32_000), 1);
        assert_eq!(pcm_bytes_to_duration_sec(32_000 * 125), 125);
    }
}
