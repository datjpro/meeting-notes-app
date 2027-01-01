//! Post-processing AI pipeline orchestrator:
//! VAD segmentation -> FFmpeg MP3 32kbps slicing -> concurrent Gemini Stage 1
//! transcription (max 2 in-flight) -> Echo Bleed merge -> Gemini Stage 2
//! text-only summarization -> Markdown export -> FTS5 indexing -> raw PCM cleanup.

pub mod ffmpeg;
pub mod gemini;
pub mod markdown;
pub mod merge;
pub mod vad;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::db::Database;
use crate::models::{
    AppSettings, ChunkRecord, ChunkStatus, PipelineProgressEvent, SegmentMeta, SessionCategory,
    SessionStatus, TranscribedSegment,
};

/// Maximum parallel Gemini Stage 1 requests (Architecture Invariant #9: 2–3 max).
const MAX_CONCURRENT_GEMINI_REQUESTS: usize = 2;

/// Prepare VAD segments and MP3 slices from `mic.pcm` / `sys.pcm`, persist Stage 1
/// batches as SQLite `chunks`, and run the full AI pipeline to produce a Markdown file.
#[allow(clippy::too_many_arguments)]
pub async fn prepare_and_run_session_pipeline(
    db: Arc<Database>,
    audio_dir: PathBuf,
    session_id: String,
    title: String,
    category: SessionCategory,
    duration_sec: i64,
    settings: AppSettings,
    api_key: String,
    progress_cb: impl Fn(PipelineProgressEvent) + Send + Sync + 'static,
) -> Result<PathBuf> {
    let progress_cb = Arc::new(progress_cb);

    if db.get_session(&session_id)?.is_none() {
        db.create_session(
            &session_id,
            &title,
            category.as_str(),
            duration_sec,
            audio_dir.to_str(),
            SessionStatus::Processing.as_str(),
        )?;
    } else {
        db.update_session_status(
            &session_id,
            SessionStatus::Processing.as_str(),
            Some(duration_sec),
            None,
            None,
        )?;
    }

    emit_progress(
        &progress_cb,
        &session_id,
        "vad",
        "Đang phân tích giọng nói (VAD) trên 2 luồng mic & hệ thống...",
        0,
        0,
    );

    let prep_audio_dir = audio_dir.clone();
    let prep_session_id = session_id.clone();
    let prep_cb = Arc::clone(&progress_cb);

    let prep_result = tokio::task::spawn_blocking(move || {
        prepare_chunks_blocking(&prep_audio_dir, &prep_session_id, &prep_cb)
    })
    .await
    .context("VAD/FFmpeg preparation task panicked or was cancelled")?;

    let chunks = match prep_result {
        Ok(chunks) => chunks,
        Err(err) => {
            let err_msg = format!("{err:#}");
            let _ = db.update_session_status(
                &session_id,
                SessionStatus::Failed.as_str(),
                None,
                None,
                Some(&err_msg),
            );
            emit_progress(&progress_cb, &session_id, "failed", &err_msg, 0, 0);
            return Err(err);
        }
    };

    db.replace_chunks(&session_id, &chunks)?;

    // If neither `mic.pcm` nor `sys.pcm` contained speech, export an empty-speech note
    // cleanly without deleting raw PCM files (safety in case mic gain was very low).
    if chunks.is_empty() {
        let now_local = Local::now();
        let created_at_display = now_local.format("%Y-%m-%d %H:%M").to_string();
        let empty_summary = gemini::SummaryOutput {
            tldr: vec!["Không phát hiện đoạn thoại nào trong bản ghi.".to_string()],
            action_items: Vec::new(),
            detailed_markdown: String::new(),
            tags: vec![category.as_str().to_string()],
        };
        let md_content = markdown::render_markdown(
            &title,
            &created_at_display,
            duration_sec,
            category,
            &empty_summary,
            &[],
            settings.transcript_style,
        );
        let md_path = write_markdown_to_vault(
            Path::new(&settings.vault_dir),
            None,
            &now_local,
            &title,
            &session_id,
            &md_content,
        )
        .await?;
        db.upsert_session_fts(&session_id, &title, &md_content)?;
        let md_path_str = md_path.to_string_lossy().into_owned();
        db.update_session_status(
            &session_id,
            SessionStatus::Completed.as_str(),
            None,
            Some(&md_path_str),
            None,
        )?;
        emit_progress(
            &progress_cb,
            &session_id,
            "completed",
            "Hoàn tất (không phát hiện lời thoại trong bản ghi).",
            0,
            0,
        );
        return Ok(md_path);
    }

    let cb_clone = Arc::clone(&progress_cb);
    let maybe_md = run_pending_or_retry_chunk(db, session_id, None, settings, api_key, move |ev| {
        (cb_clone)(ev)
    })
    .await?;

    maybe_md.ok_or_else(|| {
        anyhow!(
            "Một hoặc nhiều chunk bóc băng bị lỗi. Raw PCM vẫn được giữ nguyên để bạn bấm Retry từng chunk."
        )
    })
}

/// Run all non-completed chunks for a session (`only_chunk_id == None`), or retry a single
/// specific chunk (`only_chunk_id == Some(chunk_id)`).
///
/// Concurrency for Gemini Stage 1 calls is strictly capped at 2 via `tokio::sync::Semaphore`.
/// Only after **100% of chunks** reach `completed` does this function merge, run Stage 2
/// text-only summarization, export `.md`, update FTS5, and finally delete raw `mic.pcm`/`sys.pcm`.
pub async fn run_pending_or_retry_chunk(
    db: Arc<Database>,
    session_id: String,
    only_chunk_id: Option<String>,
    settings: AppSettings,
    api_key: String,
    progress_cb: impl Fn(PipelineProgressEvent) + Send + Sync + 'static,
) -> Result<Option<PathBuf>> {
    let progress_cb = Arc::new(progress_cb);

    let session = db
        .get_session(&session_id)?
        .ok_or_else(|| anyhow!("Session not found: {session_id}"))?;

    db.update_session_status(
        &session_id,
        SessionStatus::Processing.as_str(),
        None,
        None,
        None,
    )?;

    let all_chunks = db.list_chunks(&session_id)?;
    let total_chunks = all_chunks.len();
    if total_chunks == 0 {
        return Err(anyhow!(
            "Session '{session_id}' has no prepared chunks to process"
        ));
    }

    let chunks_to_run: Vec<ChunkRecord> = if let Some(ref target_id) = only_chunk_id {
        let found: Vec<ChunkRecord> = all_chunks
            .iter()
            .filter(|c| c.id == *target_id)
            .cloned()
            .collect();
        if found.is_empty() {
            return Err(anyhow!(
                "Chunk '{target_id}' not found in session '{session_id}'"
            ));
        }
        found
    } else {
        all_chunks
            .iter()
            .filter(|c| c.status != ChunkStatus::Completed.as_str())
            .cloned()
            .collect()
    };

    let initial_completed = {
        let target_ids: std::collections::HashSet<&str> =
            chunks_to_run.iter().map(|c| c.id.as_str()).collect();
        all_chunks
            .iter()
            .filter(|c| {
                c.status == ChunkStatus::Completed.as_str() && !target_ids.contains(c.id.as_str())
            })
            .count()
    };

    let completed_counter = Arc::new(AtomicUsize::new(initial_completed));
    let client = Arc::new(gemini::build_gemini_client()?);

    if !chunks_to_run.is_empty() {
        emit_progress(
            &progress_cb,
            &session_id,
            "transcribing",
            &format!(
                "Đang bóc băng Stage 1 ({initial_completed}/{total_chunks} batch hoàn tất)..."
            ),
            initial_completed,
            total_chunks,
        );

        let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_GEMINI_REQUESTS));
        let mut join_set: JoinSet<()> = JoinSet::new();

        for chunk in chunks_to_run {
            let permit_sem = Arc::clone(&semaphore);
            let task_db = Arc::clone(&db);
            let task_client = Arc::clone(&client);
            let task_api_key = api_key.clone();
            let task_model = settings.gemini_model.clone();
            let task_session_id = session_id.clone();
            let task_completed = Arc::clone(&completed_counter);
            let task_cb = Arc::clone(&progress_cb);

            join_set.spawn(async move {
                let Ok(_permit) = permit_sem.acquire_owned().await else {
                    let _ = task_db.update_chunk_status(
                        &chunk.id,
                        ChunkStatus::Failed.as_str(),
                        None,
                        Some("Pipeline concurrency semaphore closed"),
                    );
                    return;
                };

                if let Err(err) = task_db.update_chunk_status(
                    &chunk.id,
                    ChunkStatus::Processing.as_str(),
                    None,
                    None,
                ) {
                    let msg = format!("DB error marking chunk processing: {err:#}");
                    emit_progress(
                        &task_cb,
                        &task_session_id,
                        "chunk_failed",
                        &msg,
                        task_completed.load(Ordering::Relaxed),
                        total_chunks,
                    );
                    return;
                }

                let segments: Vec<SegmentMeta> = match serde_json::from_str(&chunk.segment_map_json)
                {
                    Ok(segs) => segs,
                    Err(err) => {
                        let msg = format!("Corrupt segment_map_json: {err}");
                        let _ = task_db.update_chunk_status(
                            &chunk.id,
                            ChunkStatus::Failed.as_str(),
                            None,
                            Some(&msg),
                        );
                        emit_progress(
                            &task_cb,
                            &task_session_id,
                            "chunk_failed",
                            &format!("Chunk {} lỗi metadata: {msg}", chunk.id),
                            task_completed.load(Ordering::Relaxed),
                            total_chunks,
                        );
                        return;
                    }
                };

                match gemini::transcribe_batch(
                    &task_client,
                    &task_api_key,
                    &task_model,
                    &chunk.source,
                    &segments,
                )
                .await
                {
                    Ok(transcribed) => match serde_json::to_string(&transcribed) {
                        Ok(result_json) => {
                            let _ = task_db.update_chunk_status(
                                &chunk.id,
                                ChunkStatus::Completed.as_str(),
                                Some(&result_json),
                                None,
                            );
                            let done = task_completed.fetch_add(1, Ordering::Relaxed) + 1;
                            emit_progress(
                                &task_cb,
                                &task_session_id,
                                "transcribing",
                                &format!(
                                    "Hoàn tất batch {} ({}) — {done}/{total_chunks}",
                                    chunk.batch_index + 1,
                                    chunk.source
                                ),
                                done,
                                total_chunks,
                            );
                        }
                        Err(err) => {
                            let msg = format!("Failed serializing transcription result: {err}");
                            let _ = task_db.update_chunk_status(
                                &chunk.id,
                                ChunkStatus::Failed.as_str(),
                                None,
                                Some(&msg),
                            );
                        }
                    },
                    Err(err) => {
                        let err_msg = format!("{err:#}");
                        let _ = task_db.update_chunk_status(
                            &chunk.id,
                            ChunkStatus::Failed.as_str(),
                            None,
                            Some(&err_msg),
                        );
                        emit_progress(
                            &task_cb,
                            &task_session_id,
                            "chunk_failed",
                            &format!(
                                "Batch {} ({}) lỗi: {err_msg}",
                                chunk.batch_index + 1,
                                chunk.source
                            ),
                            task_completed.load(Ordering::Relaxed),
                            total_chunks,
                        );
                    }
                }
            });
        }

        while join_set.join_next().await.is_some() {}
    }

    // Gate: ONLY finalize & delete raw PCM when EVERY chunk of the session is `completed`.
    if !db.are_all_chunks_completed(&session_id)? {
        let updated_chunks = db.list_chunks(&session_id)?;
        let failed_msgs: Vec<String> = updated_chunks
            .iter()
            .filter(|c| c.status == ChunkStatus::Failed.as_str())
            .map(|c| {
                let reason = c.error_message.as_deref().unwrap_or("Unknown error");
                format!("{} #{}: {reason}", c.source, c.batch_index + 1)
            })
            .collect();
        let summary_error = if failed_msgs.is_empty() {
            "Còn chunk chưa hoàn tất. Vui lòng thử lại.".to_string()
        } else {
            failed_msgs.join(" | ")
        };

        db.update_session_status(
            &session_id,
            SessionStatus::Failed.as_str(),
            None,
            None,
            Some(&summary_error),
        )?;
        emit_progress(
            &progress_cb,
            &session_id,
            "failed",
            &summary_error,
            completed_counter.load(Ordering::Relaxed),
            total_chunks,
        );
        return Ok(None);
    }

    // 1. Merge & Echo Bleed deduplication across all completed chunks.
    emit_progress(
        &progress_cb,
        &session_id,
        "merging",
        "Đang trộn 2 luồng mic/sys theo timestamp và khử lặp Echo Bleed...",
        total_chunks,
        total_chunks,
    );

    let completed_chunks = db.list_chunks(&session_id)?;
    let (mic_pairs, sys_pairs) = collect_segment_transcripts(&completed_chunks)?;
    let utterances = merge::merge_and_deduplicate(&mic_pairs, &sys_pairs);
    let full_transcript = markdown::format_transcript_for_llm(&utterances);

    // 2. Stage 2 — Text-only summarization.
    emit_progress(
        &progress_cb,
        &session_id,
        "summarizing",
        "Đang chạy Stage 2 (Text-only) tóm tắt biên bản với Gemini...",
        total_chunks,
        total_chunks,
    );

    let category = SessionCategory::parse(&session.category);
    let summary = match gemini::summarize_transcript(
        &client,
        &api_key,
        &settings.gemini_model,
        &session.title,
        category,
        &full_transcript,
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            let err_msg = format!("Stage 2 tóm tắt lỗi: {err:#}");
            let _ = db.update_session_status(
                &session_id,
                SessionStatus::Failed.as_str(),
                None,
                None,
                Some(&err_msg),
            );
            emit_progress(
                &progress_cb,
                &session_id,
                "failed",
                &err_msg,
                total_chunks,
                total_chunks,
            );
            return Err(err);
        }
    };

    // 3. Render & write Markdown into vault directory.
    emit_progress(
        &progress_cb,
        &session_id,
        "exporting",
        "Đang xuất file Markdown và cập nhật chỉ mục FTS5...",
        total_chunks,
        total_chunks,
    );

    let session_time = parse_session_local_time(&session.created_at);
    let created_at_display = session_time.format("%Y-%m-%d %H:%M").to_string();
    let md_content = markdown::render_markdown(
        &session.title,
        &created_at_display,
        session.duration_sec,
        category,
        &summary,
        &utterances,
        settings.transcript_style,
    );

    let md_path = write_markdown_to_vault(
        Path::new(&settings.vault_dir),
        session.markdown_path.as_deref(),
        &session_time,
        &session.title,
        &session_id,
        &md_content,
    )
    .await?;

    // 4. Upsert normalized Vietnamese FTS5 index.
    db.upsert_session_fts(&session_id, &session.title, &md_content)?;

    // 5. Mark session `completed` with final `markdown_path`.
    let md_path_str = md_path.to_string_lossy().into_owned();
    db.update_session_status(
        &session_id,
        SessionStatus::Completed.as_str(),
        None,
        Some(&md_path_str),
        None,
    )?;

    // 6. Optional compact playback archive (`full.mp3`, ~14.4 MB/hour) before deleting raw PCMs.
    if settings.keep_full_recording {
        if let Some(ref audio_dir_str) = session.audio_dir {
            let dir_for_encode = PathBuf::from(audio_dir_str);
            let full_mp3 = dir_for_encode.join("full.mp3");
            if !full_mp3.is_file() {
                emit_progress(
                    &progress_cb,
                    &session_id,
                    "archive_audio",
                    "Đang nén bản ghi âm đầy đủ (full.mp3) để nghe lại...",
                    total_chunks,
                    total_chunks,
                );
                let _ = tokio::task::spawn_blocking(move || {
                    ffmpeg::encode_full_recording_mp3(&dir_for_encode, &full_mp3)
                })
                .await;
            }
        }
    }

    // 7. Delete raw `mic.pcm` & `sys.pcm` ONLY now after 100% completion (Invariant #6).
    if let Some(ref audio_dir_str) = session.audio_dir {
        markdown::delete_raw_pcm_files(Path::new(audio_dir_str));
    }

    emit_progress(
        &progress_cb,
        &session_id,
        "completed",
        &format!("Hoàn tất! Đã xuất {}", md_path.display()),
        total_chunks,
        total_chunks,
    );

    Ok(Some(md_path))
}

fn prepare_chunks_blocking(
    audio_dir: &Path,
    session_id: &str,
    progress_cb: &Arc<impl Fn(PipelineProgressEvent) + Send + Sync + 'static>,
) -> Result<Vec<ChunkRecord>> {
    let mic_pcm = audio_dir.join("mic.pcm");
    let sys_pcm = audio_dir.join("sys.pcm");
    let mp3_dir = audio_dir.join("mp3");

    let mic_segs = vad::segment_pcm_file(&mic_pcm, "mic")?;
    let sys_segs = vad::segment_pcm_file(&sys_pcm, "sys")?;

    let total_segs = mic_segs.len() + sys_segs.len();
    if total_segs == 0 {
        return Ok(Vec::new());
    }

    std::fs::create_dir_all(&mp3_dir)
        .with_context(|| format!("Failed creating MP3 directory: {}", mp3_dir.display()))?;

    emit_progress(
        progress_cb,
        session_id,
        "encoding",
        &format!(
            "Đang nén {total_segs} đoạn thoại (mic: {}, sys: {}) sang MP3 16kHz 32kbps...",
            mic_segs.len(),
            sys_segs.len()
        ),
        0,
        0,
    );

    let mic_metas = slice_segments_to_mp3(&mic_pcm, &mic_segs, &mp3_dir)?;
    let sys_metas = slice_segments_to_mp3(&sys_pcm, &sys_segs, &mp3_dir)?;

    let mic_batches = vad::group_segments_into_batches(mic_metas, vad::DEFAULT_MAX_BATCH_MS);
    let sys_batches = vad::group_segments_into_batches(sys_metas, vad::DEFAULT_MAX_BATCH_MS);

    let mut chunks = Vec::with_capacity(mic_batches.len() + sys_batches.len());
    for (idx, batch) in mic_batches.into_iter().enumerate() {
        chunks.push(ChunkRecord {
            id: format!("{session_id}_mic_{idx:03}"),
            session_id: session_id.to_string(),
            source: "mic".to_string(),
            batch_index: idx as i64,
            segment_map_json: serde_json::to_string(&batch)
                .context("Failed serializing mic batch segment_map_json")?,
            result_json: None,
            status: ChunkStatus::Pending.as_str().to_string(),
            error_message: None,
        });
    }
    for (idx, batch) in sys_batches.into_iter().enumerate() {
        chunks.push(ChunkRecord {
            id: format!("{session_id}_sys_{idx:03}"),
            session_id: session_id.to_string(),
            source: "sys".to_string(),
            batch_index: idx as i64,
            segment_map_json: serde_json::to_string(&batch)
                .context("Failed serializing sys batch segment_map_json")?,
            result_json: None,
            status: ChunkStatus::Pending.as_str().to_string(),
            error_message: None,
        });
    }

    Ok(chunks)
}

fn slice_segments_to_mp3(
    pcm_path: &Path,
    segments: &[vad::VadSegment],
    mp3_dir: &Path,
) -> Result<Vec<SegmentMeta>> {
    let mut metas = Vec::with_capacity(segments.len());
    for seg in segments {
        let out_mp3 = mp3_dir.join(format!("{}.mp3", seg.id));
        ffmpeg::slice_pcm_to_mp3(pcm_path, seg.start_ms, seg.end_ms, &out_mp3)?;
        metas.push(SegmentMeta {
            id: seg.id.clone(),
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            audio_path: out_mp3.to_string_lossy().into_owned(),
        });
    }
    Ok(metas)
}

type StreamTranscriptPairs = (Vec<(SegmentMeta, String)>, Vec<(SegmentMeta, String)>);

fn collect_segment_transcripts(chunks: &[ChunkRecord]) -> Result<StreamTranscriptPairs> {
    let mut mic_pairs: Vec<(SegmentMeta, String)> = Vec::new();
    let mut sys_pairs: Vec<(SegmentMeta, String)> = Vec::new();

    for chunk in chunks {
        let metas: Vec<SegmentMeta> = serde_json::from_str(&chunk.segment_map_json)
            .with_context(|| format!("Invalid segment_map_json in chunk '{}'", chunk.id))?;
        let raw_result = chunk
            .result_json
            .as_deref()
            .ok_or_else(|| anyhow!("Completed chunk '{}' is missing result_json", chunk.id))?;
        let results: Vec<TranscribedSegment> = serde_json::from_str(raw_result)
            .with_context(|| format!("Invalid result_json in chunk '{}'", chunk.id))?;

        let text_by_id: HashMap<String, String> = results
            .into_iter()
            .map(|r| (r.id, gemini::repair_latex_json_escapes(&r.text)))
            .collect();

        for meta in metas {
            let text = text_by_id.get(&meta.id).cloned().unwrap_or_default();
            if chunk.source == "mic" {
                mic_pairs.push((meta, text));
            } else {
                sys_pairs.push((meta, text));
            }
        }
    }

    Ok((mic_pairs, sys_pairs))
}

async fn write_markdown_to_vault(
    vault_dir: &Path,
    existing_path: Option<&str>,
    now_local: &chrono::DateTime<Local>,
    title: &str,
    session_id: &str,
    content: &str,
) -> Result<PathBuf> {
    let target_path = if let Some(prev) = existing_path.filter(|p| !p.trim().is_empty()) {
        let path = PathBuf::from(prev);
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await.with_context(|| {
                format!(
                    "Failed creating Markdown parent directory: {}",
                    parent.display()
                )
            })?;
        }
        path
    } else {
        tokio::fs::create_dir_all(vault_dir)
            .await
            .with_context(|| format!("Failed creating vault directory: {}", vault_dir.display()))?;
        let filename = markdown::build_markdown_filename(now_local, title);
        let candidate = vault_dir.join(&filename);
        if candidate.exists() {
            let short_id: String = session_id
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .take(6)
                .collect();
            let stem = filename.trim_end_matches(".md");
            vault_dir.join(format!("{stem}_{short_id}.md"))
        } else {
            candidate
        }
    };

    let tmp_path = target_path.with_extension("md.tmp");
    tokio::fs::write(&tmp_path, content.as_bytes())
        .await
        .with_context(|| format!("Failed writing temp Markdown file: {}", tmp_path.display()))?;
    if tokio::fs::rename(&tmp_path, &target_path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        tokio::fs::write(&target_path, content.as_bytes())
            .await
            .with_context(|| {
                format!(
                    "Failed writing Markdown file into place: {}",
                    target_path.display()
                )
            })?;
    }

    Ok(target_path)
}

fn parse_session_local_time(raw_created_at: &str) -> DateTime<Local> {
    let trimmed = raw_created_at.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return dt.with_timezone(&Local);
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
        return Utc.from_utc_datetime(&naive).with_timezone(&Local);
    }
    Local::now()
}

fn emit_progress(
    progress_cb: &Arc<impl Fn(PipelineProgressEvent) + Send + Sync + 'static>,
    session_id: &str,
    stage: &str,
    message: &str,
    completed_chunks: usize,
    total_chunks: usize,
) {
    (progress_cb)(PipelineProgressEvent {
        session_id: session_id.to_string(),
        stage: stage.to_string(),
        message: message.to_string(),
        completed_chunks,
        total_chunks,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Timelike;

    #[test]
    fn parse_session_local_time_accepts_sqlite_utc_and_rfc3339() {
        let dt_sqlite = parse_session_local_time("2027-01-01 07:30:00");
        assert_eq!(dt_sqlite.with_timezone(&Utc).hour(), 7);
        assert_eq!(dt_sqlite.with_timezone(&Utc).minute(), 30);

        let dt_rfc = parse_session_local_time("2027-01-01T14:15:00+07:00");
        assert_eq!(dt_rfc.with_timezone(&Utc).hour(), 7);
        assert_eq!(dt_rfc.with_timezone(&Utc).minute(), 15);
    }

    #[tokio::test]
    async fn write_markdown_to_vault_creates_and_overwrites_safely() -> Result<()> {
        let temp_root =
            std::env::temp_dir().join(format!("meeting-notes-md-write-{}", uuid::Uuid::new_v4()));
        let now = Local::now();

        let first_path = write_markdown_to_vault(
            &temp_root,
            None,
            &now,
            "Họp Dự Án",
            "sess-123456",
            "# Bản 1\n",
        )
        .await?;
        assert_eq!(tokio::fs::read_to_string(&first_path).await?, "# Bản 1\n");

        // Reprocess overwrite on existing path must succeed cleanly on Windows.
        let second_path = write_markdown_to_vault(
            &temp_root,
            first_path.to_str(),
            &now,
            "Họp Dự Án",
            "sess-123456",
            "# Bản 2\n",
        )
        .await?;
        assert_eq!(second_path, first_path);
        assert_eq!(tokio::fs::read_to_string(&second_path).await?, "# Bản 2\n");

        let _ = tokio::fs::remove_dir_all(&temp_root).await;
        Ok(())
    }
}
