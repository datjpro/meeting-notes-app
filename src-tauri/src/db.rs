//! SQLite + FTS5 persistence layer with Vietnamese diacritic-insensitive search.

use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use anyhow::{anyhow, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Row};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::models::{ChunkRecord, FolderRecord, SessionRecord};

const SCHEMA_SQL: &str = r"
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT DEFAULT 'meeting',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    duration_sec INTEGER,
    audio_dir TEXT,
    markdown_path TEXT,
    status TEXT NOT NULL CHECK(status IN ('recording', 'processing', 'completed', 'failed')),
    error_message TEXT,
    folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS chunks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source IN ('mic', 'sys')),
    batch_index INTEGER NOT NULL,
    segment_map_json TEXT NOT NULL,
    result_json TEXT,
    status TEXT NOT NULL CHECK(status IN ('pending', 'processing', 'completed', 'failed')),
    error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_chunks_session_id ON chunks(session_id);

CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
    session_id UNINDEXED,
    title_norm,
    body_norm
);
";

/// Normalizes Vietnamese text identically for both FTS5 indexing and search queries:
/// 1. Lowercases the input.
/// 2. Maps `đ` (and lowercased `Đ`) to `d`.
/// 3. Decomposes to NFD and strips all Unicode combining marks.
/// 4. Collapses non-alphanumeric separators into single spaces.
#[must_use]
pub fn normalize_vi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;

    for ch in text.to_lowercase().nfd() {
        if is_combining_mark(ch) {
            continue;
        }
        let mapped = if ch == 'đ' { 'd' } else { ch };
        if mapped.is_alphanumeric() {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(mapped);
        } else if !out.is_empty() {
            pending_space = true;
        }
    }

    out
}

/// Thread-safe wrapper around the local SQLite database.
pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    /// Opens (or creates) the SQLite database at `db_path` and initializes the schema.
    pub fn open(db_path: &Path) -> Result<Self> {
        if let Some(parent) = db_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).with_context(|| {
                format!("failed to create database directory: {}", parent.display())
            })?;
        }

        let conn = Connection::open(db_path)
            .with_context(|| format!("failed to open SQLite database: {}", db_path.display()))?;
        init_schema(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Opens an ephemeral in-memory SQLite database initialized with the full schema.
    pub fn open_in_memory() -> Result<Self> {
        let conn =
            Connection::open_in_memory().context("failed to open in-memory SQLite database")?;
        init_schema(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow!("database connection mutex poisoned"))
    }

    /// Inserts a new session record and initializes its FTS5 title entry.
    pub fn create_session(
        &self,
        id: &str,
        title: &str,
        category: &str,
        duration_sec: i64,
        audio_dir: Option<&str>,
        status: &str,
    ) -> Result<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for create_session")?;

        tx.execute(
            "INSERT INTO sessions (id, title, category, duration_sec, audio_dir, status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, title, category, duration_sec, audio_dir, status],
        )
        .with_context(|| format!("failed to insert session '{id}'"))?;

        tx.execute(
            "DELETE FROM sessions_fts WHERE session_id = ?1",
            params![id],
        )
        .with_context(|| format!("failed to clear existing FTS entry for session '{id}'"))?;

        let title_norm = normalize_vi(title);
        tx.execute(
            "INSERT INTO sessions_fts (session_id, title_norm, body_norm) VALUES (?1, ?2, ?3)",
            params![id, title_norm, ""],
        )
        .with_context(|| format!("failed to insert FTS entry for session '{id}'"))?;

        tx.commit()
            .context("failed to commit create_session transaction")?;
        Ok(())
    }

    /// Updates session status and optional metadata fields.
    /// Passing `None` for `duration_sec` or `markdown_path` preserves existing values;
    /// passing `None` for `error_message` clears any previous error.
    pub fn update_session_status(
        &self,
        id: &str,
        status: &str,
        duration_sec: Option<i64>,
        markdown_path: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE sessions
             SET status = ?2,
                 duration_sec = COALESCE(?3, duration_sec),
                 markdown_path = COALESCE(?4, markdown_path),
                 error_message = ?5
             WHERE id = ?1",
            params![id, status, duration_sec, markdown_path, error_message],
        )
        .with_context(|| format!("failed to update status for session '{id}'"))?;
        Ok(())
    }

    /// Updates a session's title and refreshes its normalized FTS5 title while preserving body text.
    pub fn update_session_title(&self, id: &str, title: &str) -> Result<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for update_session_title")?;

        let updated = tx
            .execute(
                "UPDATE sessions SET title = ?2 WHERE id = ?1",
                params![id, title],
            )
            .with_context(|| format!("failed to update title for session '{id}'"))?;

        if updated > 0 {
            let existing_body: Option<String> = tx
                .query_row(
                    "SELECT body_norm FROM sessions_fts WHERE session_id = ?1 LIMIT 1",
                    params![id],
                    |row| row.get(0),
                )
                .optional()
                .with_context(|| format!("failed to read FTS body for session '{id}'"))?;

            tx.execute(
                "DELETE FROM sessions_fts WHERE session_id = ?1",
                params![id],
            )
            .with_context(|| format!("failed to delete stale FTS row for session '{id}'"))?;

            let title_norm = normalize_vi(title);
            let body_norm = existing_body.unwrap_or_default();
            tx.execute(
                "INSERT INTO sessions_fts (session_id, title_norm, body_norm) VALUES (?1, ?2, ?3)",
                params![id, title_norm, body_norm],
            )
            .with_context(|| format!("failed to re-insert FTS row for session '{id}'"))?;
        }

        tx.commit()
            .context("failed to commit update_session_title transaction")?;
        Ok(())
    }

    /// Replaces the FTS5 index row for `session_id` with normalized title and body text.
    pub fn upsert_session_fts(&self, session_id: &str, title: &str, body: &str) -> Result<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for upsert_session_fts")?;

        tx.execute(
            "DELETE FROM sessions_fts WHERE session_id = ?1",
            params![session_id],
        )
        .with_context(|| format!("failed to delete old FTS row for session '{session_id}'"))?;

        let title_norm = normalize_vi(title);
        let body_norm = normalize_vi(body);
        tx.execute(
            "INSERT INTO sessions_fts (session_id, title_norm, body_norm) VALUES (?1, ?2, ?3)",
            params![session_id, title_norm, body_norm],
        )
        .with_context(|| format!("failed to insert FTS row for session '{session_id}'"))?;

        tx.commit()
            .context("failed to commit upsert_session_fts transaction")?;
        Ok(())
    }

    /// Atomically replaces all chunks belonging to `session_id`.
    pub fn replace_chunks(&self, session_id: &str, chunks: &[ChunkRecord]) -> Result<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for replace_chunks")?;

        tx.execute(
            "DELETE FROM chunks WHERE session_id = ?1",
            params![session_id],
        )
        .with_context(|| format!("failed to clear chunks for session '{session_id}'"))?;

        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO chunks (
                         id, session_id, source, batch_index,
                         segment_map_json, result_json, status, error_message
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .context("failed to prepare chunk insert statement")?;

            for chunk in chunks {
                stmt.execute(params![
                    chunk.id,
                    session_id,
                    chunk.source,
                    chunk.batch_index,
                    chunk.segment_map_json,
                    chunk.result_json,
                    chunk.status,
                    chunk.error_message,
                ])
                .with_context(|| format!("failed to insert chunk '{}'", chunk.id))?;
            }
        }

        tx.commit()
            .context("failed to commit replace_chunks transaction")?;
        Ok(())
    }

    /// Updates a single chunk's processing status, optional result payload, and error message.
    pub fn update_chunk_status(
        &self,
        chunk_id: &str,
        status: &str,
        result_json: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<()> {
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE chunks
             SET status = ?2,
                 result_json = COALESCE(?3, result_json),
                 error_message = ?4
             WHERE id = ?1",
            params![chunk_id, status, result_json, error_message],
        )
        .with_context(|| format!("failed to update chunk '{chunk_id}'"))?;
        Ok(())
    }

    /// Retrieves a single chunk by ID.
    pub fn get_chunk(&self, chunk_id: &str) -> Result<Option<ChunkRecord>> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id, session_id, source, batch_index, segment_map_json,
                    result_json, status, error_message
             FROM chunks
             WHERE id = ?1",
            params![chunk_id],
            row_to_chunk,
        )
        .optional()
        .with_context(|| format!("failed to fetch chunk '{chunk_id}'"))
    }

    /// Lists all chunks for a session ordered deterministically by source and batch index.
    pub fn list_chunks(&self, session_id: &str) -> Result<Vec<ChunkRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, source, batch_index, segment_map_json,
                        result_json, status, error_message
                 FROM chunks
                 WHERE session_id = ?1
                 ORDER BY source ASC, batch_index ASC, id ASC",
            )
            .context("failed to prepare list_chunks query")?;

        let rows = stmt
            .query_map(params![session_id], row_to_chunk)
            .with_context(|| format!("failed to query chunks for session '{session_id}'"))?;

        rows.collect::<std::result::Result<Vec<_>, _>>()
            .context("failed to read chunk rows")
    }

    /// Returns `true` only when the session has at least one chunk and every chunk is `completed`.
    /// Used as the safety gate before deleting raw `mic.pcm` / `sys.pcm` files.
    pub fn are_all_chunks_completed(&self, session_id: &str) -> Result<bool> {
        let conn = self.lock_conn()?;
        let (total, non_completed): (i64, i64) = conn
            .query_row(
                "SELECT
                     COUNT(*),
                     COALESCE(SUM(CASE WHEN status != 'completed' THEN 1 ELSE 0 END), 0)
                 FROM chunks
                 WHERE session_id = ?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .with_context(|| {
                format!("failed to check chunk completion state for session '{session_id}'")
            })?;

        Ok(total > 0 && non_completed == 0)
    }

    /// Lists sessions with aggregated chunk counts, optionally filtered by FTS5 query and category.
    pub fn list_sessions(
        &self,
        query: Option<&str>,
        category: Option<&str>,
    ) -> Result<Vec<SessionRecord>> {
        let conn = self.lock_conn()?;
        let fts_query = query.and_then(build_fts_prefix_query);
        let category_filter = category
            .map(str::trim)
            .filter(|c| !c.is_empty() && !c.eq_ignore_ascii_case("all"));

        if let Some(fts_expr) = fts_query {
            let mut stmt = conn
                .prepare(
                    "SELECT
                         s.id,
                         s.title,
                         COALESCE(s.category, 'meeting'),
                         COALESCE(s.created_at, ''),
                         COALESCE(s.duration_sec, 0),
                         s.audio_dir,
                         s.markdown_path,
                         s.status,
                         s.error_message,
                         COALESCE(c.total_chunks, 0),
                         COALESCE(c.completed_chunks, 0),
                         COALESCE(c.failed_chunks, 0),
                         s.folder_id
                     FROM sessions_fts
                     INNER JOIN sessions s ON s.id = sessions_fts.session_id
                     LEFT JOIN (
                         SELECT
                             session_id,
                             COUNT(*) AS total_chunks,
                             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_chunks,
                             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_chunks
                         FROM chunks
                         GROUP BY session_id
                     ) c ON c.session_id = s.id
                     WHERE sessions_fts MATCH ?1
                       AND (?2 IS NULL OR s.category = ?2)
                     ORDER BY bm25(sessions_fts), s.created_at DESC, s.rowid DESC",
                )
                .context("failed to prepare FTS session list query")?;

            let rows = stmt
                .query_map(params![fts_expr, category_filter], row_to_session)
                .context("failed to execute FTS session search")?;

            rows.collect::<std::result::Result<Vec<_>, _>>()
                .context("failed to read FTS session rows")
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT
                         s.id,
                         s.title,
                         COALESCE(s.category, 'meeting'),
                         COALESCE(s.created_at, ''),
                         COALESCE(s.duration_sec, 0),
                         s.audio_dir,
                         s.markdown_path,
                         s.status,
                         s.error_message,
                         COALESCE(c.total_chunks, 0),
                         COALESCE(c.completed_chunks, 0),
                         COALESCE(c.failed_chunks, 0),
                         s.folder_id
                     FROM sessions s
                     LEFT JOIN (
                         SELECT
                             session_id,
                             COUNT(*) AS total_chunks,
                             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_chunks,
                             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_chunks
                         FROM chunks
                         GROUP BY session_id
                     ) c ON c.session_id = s.id
                     WHERE (?1 IS NULL OR s.category = ?1)
                     ORDER BY s.created_at DESC, s.rowid DESC",
                )
                .context("failed to prepare session list query")?;

            let rows = stmt
                .query_map(params![category_filter], row_to_session)
                .context("failed to query sessions")?;

            rows.collect::<std::result::Result<Vec<_>, _>>()
                .context("failed to read session rows")
        }
    }

    /// Retrieves a single session record with aggregated chunk counts.
    pub fn get_session(&self, session_id: &str) -> Result<Option<SessionRecord>> {
        let conn = self.lock_conn()?;
        get_session_with_conn(&conn, session_id)
    }

    /// Lists all custom folders/groups with the number of assigned sessions.
    pub fn list_folders(&self) -> Result<Vec<FolderRecord>> {
        let conn = self.lock_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT
                     f.id,
                     f.name,
                     COALESCE(f.created_at, ''),
                     COUNT(s.id) AS session_count
                 FROM folders f
                 LEFT JOIN sessions s ON s.folder_id = f.id
                 GROUP BY f.id
                 ORDER BY LOWER(f.name) ASC, f.created_at ASC",
            )
            .context("failed to prepare list_folders query")?;

        let rows = stmt
            .query_map([], |row| {
                Ok(FolderRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                    session_count: row.get(3)?,
                })
            })
            .context("failed to query folders")?;

        rows.collect::<std::result::Result<Vec<_>, _>>()
            .context("failed to read folder rows")
    }

    /// Creates a new custom folder/group.
    pub fn create_folder(&self, id: &str, name: &str) -> Result<FolderRecord> {
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO folders (id, name) VALUES (?1, ?2)",
            params![id, name],
        )
        .with_context(|| format!("failed to insert folder '{name}'"))?;

        conn.query_row(
            "SELECT id, name, COALESCE(created_at, ''), 0 FROM folders WHERE id = ?1",
            params![id],
            |row| {
                Ok(FolderRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                    session_count: row.get(3)?,
                })
            },
        )
        .with_context(|| format!("failed to load created folder '{id}'"))
    }

    /// Renames an existing custom folder/group.
    pub fn rename_folder(&self, id: &str, name: &str) -> Result<()> {
        let conn = self.lock_conn()?;
        let updated = conn
            .execute(
                "UPDATE folders SET name = ?2 WHERE id = ?1",
                params![id, name],
            )
            .with_context(|| format!("failed to rename folder '{id}'"))?;
        if updated == 0 {
            return Err(anyhow!("Không tìm thấy nhóm '{id}'"));
        }
        Ok(())
    }

    /// Deletes a custom folder/group and safely unassigns any sessions inside it (never deletes sessions).
    pub fn delete_folder(&self, id: &str) -> Result<()> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for delete_folder")?;

        tx.execute(
            "UPDATE sessions SET folder_id = NULL WHERE folder_id = ?1",
            params![id],
        )
        .with_context(|| format!("failed to unassign sessions from folder '{id}'"))?;

        tx.execute("DELETE FROM folders WHERE id = ?1", params![id])
            .with_context(|| format!("failed to delete folder '{id}'"))?;

        tx.commit()
            .context("failed to commit delete_folder transaction")?;
        Ok(())
    }

    /// Moves one or more sessions into `folder_id` (or `None` for ungrouped).
    pub fn move_sessions_to_folder(
        &self,
        session_ids: &[String],
        folder_id: Option<&str>,
    ) -> Result<usize> {
        if session_ids.is_empty() {
            return Ok(0);
        }

        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for move_sessions_to_folder")?;

        if let Some(fid) = folder_id {
            let exists: Option<String> = tx
                .query_row("SELECT id FROM folders WHERE id = ?1", params![fid], |r| {
                    r.get(0)
                })
                .optional()
                .with_context(|| format!("failed to verify folder '{fid}'"))?;
            if exists.is_none() {
                return Err(anyhow!("Không tìm thấy nhóm đích."));
            }
        }

        let mut changed = 0usize;
        {
            let mut stmt = tx
                .prepare("UPDATE sessions SET folder_id = ?2 WHERE id = ?1")
                .context("failed to prepare move_sessions_to_folder statement")?;
            for sid in session_ids {
                changed += stmt
                    .execute(params![sid, folder_id])
                    .with_context(|| format!("failed to move session '{sid}'"))?;
            }
        }

        tx.commit()
            .context("failed to commit move_sessions_to_folder transaction")?;
        Ok(changed)
    }

    /// Deletes a session (cascading to `chunks`) and removes its `sessions_fts` entry,
    /// returning the removed record if it existed.
    pub fn delete_session(&self, session_id: &str) -> Result<Option<SessionRecord>> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for delete_session")?;

        let existing = get_session_with_conn(&tx, session_id)?;
        if existing.is_none() {
            return Ok(None);
        }

        tx.execute(
            "DELETE FROM sessions_fts WHERE session_id = ?1",
            params![session_id],
        )
        .with_context(|| format!("failed to delete FTS entry for session '{session_id}'"))?;

        tx.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])
            .with_context(|| format!("failed to delete session '{session_id}'"))?;

        tx.commit()
            .context("failed to commit delete_session transaction")?;
        Ok(existing)
    }

    /// Transitions any sessions/chunks left in `recording` or `processing` state from a
    /// prior crash or abrupt exit into `failed` so the user can retry them cleanly on boot.
    pub fn recover_interrupted_sessions(&self) -> Result<usize> {
        let mut conn = self.lock_conn()?;
        let tx = conn
            .transaction()
            .context("failed to start transaction for recover_interrupted_sessions")?;

        tx.execute(
            "UPDATE chunks
             SET status = 'failed',
                 error_message = COALESCE(
                     error_message,
                     'Ứng dụng đã đóng giữa chừng khi đang xử lý chunk này. Bấm \"Thử lại chunk\" để tiếp tục.'
                 )
             WHERE status = 'processing'",
            [],
        )
        .context("failed to recover interrupted chunks")?;

        let recovered_sessions = tx
            .execute(
                "UPDATE sessions
                 SET status = 'failed',
                     error_message = COALESCE(
                         error_message,
                         'Ứng dụng đã đóng trước khi hoàn tất. File âm thanh gốc vẫn an toàn — bấm \"Chạy lại AI\" để tiếp tục.'
                     )
                 WHERE status IN ('recording', 'processing')",
                [],
            )
            .context("failed to recover interrupted sessions")?;

        tx.commit()
            .context("failed to commit recover_interrupted_sessions transaction")?;
        Ok(recovered_sessions)
    }
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA_SQL)
        .context("failed to initialize SQLite schema and FTS5 tables")?;

    // Safe migration for existing databases created before `folder_id` was added.
    let has_folder_col: bool = {
        let mut stmt = conn
            .prepare("PRAGMA table_info(sessions)")
            .context("failed to inspect sessions table columns")?;
        let cols = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .context("failed to read sessions table info")?;
        let mut found = false;
        for col in cols {
            if col.context("failed to decode column name")? == "folder_id" {
                found = true;
                break;
            }
        }
        found
    };

    if !has_folder_col {
        conn.execute(
            "ALTER TABLE sessions ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL",
            [],
        )
        .context("failed to migrate sessions table to add folder_id")?;
    }

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sessions_folder_id ON sessions(folder_id)",
        [],
    )
    .context("failed to create idx_sessions_folder_id")?;

    Ok(())
}

fn build_fts_prefix_query(raw_query: &str) -> Option<String> {
    let normalized = normalize_vi(raw_query);
    let tokens: Vec<String> = normalized
        .split_whitespace()
        .map(|token| format!("\"{}\"*", token.replace('"', "\"\"")))
        .collect();

    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" "))
    }
}

fn get_session_with_conn(conn: &Connection, session_id: &str) -> Result<Option<SessionRecord>> {
    conn.query_row(
        "SELECT
             s.id,
             s.title,
             COALESCE(s.category, 'meeting'),
             COALESCE(s.created_at, ''),
             COALESCE(s.duration_sec, 0),
             s.audio_dir,
             s.markdown_path,
             s.status,
             s.error_message,
             COALESCE(c.total_chunks, 0),
             COALESCE(c.completed_chunks, 0),
             COALESCE(c.failed_chunks, 0),
             s.folder_id
         FROM sessions s
         LEFT JOIN (
             SELECT
                 session_id,
                 COUNT(*) AS total_chunks,
                 SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_chunks,
                 SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_chunks
             FROM chunks
             GROUP BY session_id
         ) c ON c.session_id = s.id
         WHERE s.id = ?1",
        params![session_id],
        row_to_session,
    )
    .optional()
    .with_context(|| format!("failed to fetch session '{session_id}'"))
}

fn row_to_session(row: &Row<'_>) -> rusqlite::Result<SessionRecord> {
    Ok(SessionRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        category: row.get(2)?,
        created_at: row.get(3)?,
        duration_sec: row.get(4)?,
        audio_dir: row.get(5)?,
        markdown_path: row.get(6)?,
        status: row.get(7)?,
        error_message: row.get(8)?,
        total_chunks: row.get(9)?,
        completed_chunks: row.get(10)?,
        failed_chunks: row.get(11)?,
        folder_id: row.get(12)?,
    })
}

fn row_to_chunk(row: &Row<'_>) -> rusqlite::Result<ChunkRecord> {
    Ok(ChunkRecord {
        id: row.get(0)?,
        session_id: row.get(1)?,
        source: row.get(2)?,
        batch_index: row.get(3)?,
        segment_map_json: row.get(4)?,
        result_json: row.get(5)?,
        status: row.get(6)?,
        error_message: row.get(7)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_chunk(
        id: &str,
        session_id: &str,
        source: &str,
        batch_index: i64,
        status: &str,
    ) -> ChunkRecord {
        ChunkRecord {
            id: id.to_string(),
            session_id: session_id.to_string(),
            source: source.to_string(),
            batch_index,
            segment_map_json: "[]".to_string(),
            result_json: None,
            status: status.to_string(),
            error_message: None,
        }
    }

    #[test]
    fn normalize_vi_handles_vietnamese_diacritics_and_d_stroke() {
        assert_eq!(
            normalize_vi("Dự án AI — Đánh giá & Kiểm thử"),
            "du an ai danh gia kiem thu"
        );
        assert_eq!(normalize_vi("  ĐƯỜNG đi 123!  "), "duong di 123");
        assert_eq!(normalize_vi("--- & !!!"), "");
    }

    #[test]
    fn fts5_search_matches_accented_d_stroke_with_unaccented_query() -> Result<()> {
        let db = Database::open_in_memory()?;
        db.create_session(
            "sess-1",
            "Họp Dự án Đợt 1",
            "meeting",
            1200,
            Some("C:\\tmp\\sess-1"),
            "completed",
        )?;
        db.upsert_session_fts(
            "sess-1",
            "Họp Dự án Đợt 1",
            "Thống nhất kiến trúc điện toán",
        )?;

        for query in ["du an", "dot 1", "dien toan", "dien", "Dự án"] {
            let results = db.list_sessions(Some(query), None)?;
            assert_eq!(results.len(), 1, "expected query '{query}' to match sess-1");
            assert_eq!(results[0].id, "sess-1");
        }

        let no_match = db.list_sessions(Some("khong ton tai"), None)?;
        assert!(no_match.is_empty());

        let wrong_category = db.list_sessions(Some("du an"), Some("lecture"))?;
        assert!(wrong_category.is_empty());

        let right_category = db.list_sessions(Some("du an"), Some("meeting"))?;
        assert_eq!(right_category.len(), 1);

        Ok(())
    }

    #[test]
    fn chunk_completion_gate_requires_100_percent() -> Result<()> {
        let db = Database::open_in_memory()?;
        db.create_session(
            "sess-2",
            "Sprint Review",
            "meeting",
            600,
            None,
            "processing",
        )?;

        // 0 chunks -> must be false.
        assert!(!db.are_all_chunks_completed("sess-2")?);

        // 1 completed + 1 failed -> must be false.
        db.replace_chunks(
            "sess-2",
            &[
                sample_chunk("c-mic-0", "sess-2", "mic", 0, "completed"),
                sample_chunk("c-sys-0", "sess-2", "sys", 0, "failed"),
            ],
        )?;
        assert!(!db.are_all_chunks_completed("sess-2")?);

        // Retry failed chunk -> now all chunks are completed -> must be true.
        db.update_chunk_status(
            "c-sys-0",
            "completed",
            Some(r#"[{"id":"sys_001","text":"ok"}]"#),
            None,
        )?;
        assert!(db.are_all_chunks_completed("sess-2")?);

        let session = db
            .get_session("sess-2")?
            .ok_or_else(|| anyhow!("expected sess-2 to exist"))?;
        assert_eq!(session.total_chunks, 2);
        assert_eq!(session.completed_chunks, 2);
        assert_eq!(session.failed_chunks, 0);

        Ok(())
    }

    #[test]
    fn delete_session_cascades_chunks_and_removes_fts() -> Result<()> {
        let db = Database::open_in_memory()?;
        db.create_session(
            "sess-del",
            "Đào tạo nội bộ",
            "lecture",
            300,
            None,
            "completed",
        )?;
        db.upsert_session_fts("sess-del", "Đào tạo nội bộ", "Hướng dẫn dùng hệ thống")?;
        db.replace_chunks(
            "sess-del",
            &[sample_chunk("c-1", "sess-del", "mic", 0, "completed")],
        )?;

        let deleted = db.delete_session("sess-del")?;
        assert!(deleted.is_some());
        assert!(db.get_session("sess-del")?.is_none());
        assert!(db.list_chunks("sess-del")?.is_empty());
        assert!(db.list_sessions(Some("dao tao"), None)?.is_empty());

        Ok(())
    }

    #[test]
    fn recover_interrupted_sessions_marks_recording_and_processing_as_failed() -> Result<()> {
        let db = Database::open_in_memory()?;
        db.create_session("s-rec", "Đang thu dở", "meeting", 120, None, "recording")?;
        db.create_session(
            "s-proc",
            "Đang xử lý dở",
            "lecture",
            300,
            None,
            "processing",
        )?;
        db.create_session("s-done", "Đã xong", "meeting", 400, None, "completed")?;
        db.replace_chunks(
            "s-proc",
            &[
                sample_chunk("c-ok", "s-proc", "mic", 0, "completed"),
                sample_chunk("c-run", "s-proc", "sys", 0, "processing"),
            ],
        )?;

        let recovered = db.recover_interrupted_sessions()?;
        assert_eq!(recovered, 2);

        let rec = db
            .get_session("s-rec")?
            .ok_or_else(|| anyhow!("missing s-rec"))?;
        assert_eq!(rec.status, "failed");
        assert!(rec.error_message.is_some());

        let proc = db
            .get_session("s-proc")?
            .ok_or_else(|| anyhow!("missing s-proc"))?;
        assert_eq!(proc.status, "failed");
        assert!(proc.error_message.is_some());

        let done = db
            .get_session("s-done")?
            .ok_or_else(|| anyhow!("missing s-done"))?;
        assert_eq!(done.status, "completed");

        let chunks = db.list_chunks("s-proc")?;
        assert_eq!(chunks[0].status, "completed");
        assert_eq!(chunks[1].status, "failed");
        assert!(chunks[1].error_message.is_some());

        Ok(())
    }

    #[test]
    fn update_session_title_refreshes_fts_while_preserving_body() -> Result<()> {
        let db = Database::open_in_memory()?;
        db.create_session(
            "sess-rename",
            "Cuộc họp tạm thời",
            "meeting",
            900,
            None,
            "completed",
        )?;
        db.upsert_session_fts(
            "sess-rename",
            "Cuộc họp tạm thời",
            "Thảo luận kiến trúc điện toán đám mây",
        )?;

        db.update_session_title("sess-rename", "Đánh giá Sprint 12")?;

        let updated = db
            .get_session("sess-rename")?
            .ok_or_else(|| anyhow!("missing sess-rename"))?;
        assert_eq!(updated.title, "Đánh giá Sprint 12");

        // New normalized title matches (`đ` -> `d`), body still matches, old title no longer matches.
        assert_eq!(db.list_sessions(Some("danh gia sprint"), None)?.len(), 1);
        assert_eq!(db.list_sessions(Some("dien toan"), None)?.len(), 1);
        assert!(db.list_sessions(Some("tam thoi"), None)?.is_empty());

        Ok(())
    }

    #[test]
    fn folder_crud_and_move_sessions_preserves_sessions_on_delete() -> Result<()> {
        let db = Database::open_in_memory()?;
        db.create_session("s-1", "Buổi 1", "lecture", 600, None, "completed")?;
        db.create_session("s-2", "Buổi 2", "meeting", 300, None, "completed")?;

        let folder = db.create_folder("f-math", "Môn Toán")?;
        assert_eq!(folder.name, "Môn Toán");
        assert_eq!(folder.session_count, 0);

        let moved =
            db.move_sessions_to_folder(&["s-1".to_string(), "s-2".to_string()], Some("f-math"))?;
        assert_eq!(moved, 2);

        let folders = db.list_folders()?;
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].session_count, 2);

        db.rename_folder("f-math", "Giải tích")?;
        let renamed = db.list_folders()?;
        assert_eq!(renamed[0].name, "Giải tích");

        // Move one back to ungrouped.
        db.move_sessions_to_folder(&["s-2".to_string()], None)?;
        assert_eq!(
            db.get_session("s-1")?.unwrap().folder_id.as_deref(),
            Some("f-math")
        );
        assert!(db.get_session("s-2")?.unwrap().folder_id.is_none());

        // Deleting the folder must preserve s-1 and clear its folder_id.
        db.delete_folder("f-math")?;
        assert!(db.list_folders()?.is_empty());
        let s1 = db.get_session("s-1")?.unwrap();
        assert!(s1.folder_id.is_none());

        Ok(())
    }

    #[test]
    fn init_schema_migrates_legacy_sessions_table_without_folder_id() -> Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                category TEXT DEFAULT 'meeting',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                duration_sec INTEGER,
                audio_dir TEXT,
                markdown_path TEXT,
                status TEXT NOT NULL,
                error_message TEXT
            );
            INSERT INTO sessions (id, title, status) VALUES ('legacy-1', 'Old Meeting', 'completed');",
        )?;

        init_schema(&conn)?;
        let db = Database {
            conn: Mutex::new(conn),
        };
        let legacy = db
            .get_session("legacy-1")?
            .ok_or_else(|| anyhow!("missing legacy session"))?;
        assert_eq!(legacy.title, "Old Meeting");
        assert!(legacy.folder_id.is_none());
        Ok(())
    }
}
