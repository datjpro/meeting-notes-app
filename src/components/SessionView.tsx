import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Loader2,
  Mic,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { MarkdownRenderer } from "./MarkdownRenderer";
import type {
  ChunkRecord,
  PipelineProgressEvent,
  SessionCategory,
  SessionDetail,
  SessionStatus,
} from "../types";

interface SessionViewProps {
  detail: SessionDetail | null;
  loading: boolean;
  pipelineProgress: PipelineProgressEvent | null;
  apiKeyConfigured: boolean;
  retryingChunkId: string | null;
  reprocessing: boolean;
  deleting: boolean;
  onRenameSession: (sessionId: string, newTitle: string) => Promise<void>;
  onRetryChunk: (sessionId: string, chunkId: string) => Promise<void>;
  onReprocessSession: (sessionId: string) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onOpenPath: (path: string) => Promise<void>;
  onOpenSettings: () => void;
  onOpenStudio: () => void;
  onNotify: (message: string, tone: "info" | "success" | "error") => void;
}

const PIPELINE_STAGES = [
  { key: "vad", label: "VAD" },
  { key: "mp3", label: "MP3" },
  { key: "transcribe", label: "Stage 1 Bóc băng" },
  { key: "merge", label: "Trộn & Khử lặp" },
  { key: "summarize", label: "Stage 2 Tóm tắt" },
  { key: "export", label: "Xuất .md" },
] as const;

const CATEGORY_LABELS: Record<SessionCategory, string> = {
  meeting: "Họp kỹ thuật",
  lecture: "Bài giảng",
  interview: "Phỏng vấn",
};

const STATUS_LABELS: Record<SessionStatus, string> = {
  recording: "Đang ghi âm",
  processing: "Đang xử lý AI",
  completed: "Hoàn tất",
  failed: "Cần xử lý lỗi",
};

function resolveStageIndex(
  stage: string | undefined,
  status: SessionStatus,
  chunks: ChunkRecord[],
): number {
  if (stage) {
    const lower = stage.toLowerCase();
    if (lower.includes("complete") || lower.includes("done")) {
      return PIPELINE_STAGES.length;
    }
    if (lower.includes("export") || lower.includes("markdown") || lower.includes("write")) {
      return 5;
    }
    if (lower.includes("summar") || lower.includes("stage2") || lower.includes("stage_2")) {
      return 4;
    }
    if (lower.includes("merge") || lower.includes("dedup") || lower.includes("echo")) {
      return 3;
    }
    if (
      lower.includes("transcrib") ||
      lower.includes("stage1") ||
      lower.includes("stage_1") ||
      lower.includes("chunk") ||
      lower.includes("gemini")
    ) {
      return 2;
    }
    if (lower.includes("mp3") || lower.includes("encode") || lower.includes("ffmpeg")) {
      return 1;
    }
    if (lower.includes("vad") || lower.includes("segment") || lower.includes("prepare")) {
      return 0;
    }
  }

  if (status === "completed") {
    return PIPELINE_STAGES.length;
  }
  if (status === "recording") {
    return -1;
  }
  if (chunks.length > 0) {
    const allDone = chunks.every((c) => c.status === "completed");
    return allDone ? 4 : 2;
  }
  return 0;
}

function parseSegmentCount(segmentMapJson: string): number {
  try {
    const parsed: unknown = JSON.parse(segmentMapJson);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function parentFolderPath(filePath: string | null): string | null {
  if (!filePath) {
    return null;
  }
  const normalized = filePath.replace(/[\\/]+$/, "");
  const lastSep = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (lastSep <= 0) {
    return normalized;
  }
  return normalized.slice(0, lastSep);
}

function formatFullDate(raw: string): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.trim();
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  const iso = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const parsed = new Date(hasZone ? iso : `${iso}Z`);
  if (Number.isNaN(parsed.getTime())) {
    return raw;
  }
  const d = String(parsed.getDate()).padStart(2, "0");
  const mo = String(parsed.getMonth() + 1).padStart(2, "0");
  const y = parsed.getFullYear();
  const h = String(parsed.getHours()).padStart(2, "0");
  const m = String(parsed.getMinutes()).padStart(2, "0");
  return `${d}/${mo}/${y} · ${h}:${m}`;
}

function formatDurationReadable(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (h > 0) {
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }
  return `${pad(m)}:${pad(s)}`;
}

function looksLikeApiKeyError(message: string | null): boolean {
  if (!message) {
    return false;
  }
  const lower = message.toLowerCase();
  return (
    lower.includes("api key") ||
    lower.includes("api_key") ||
    lower.includes("keyring") ||
    lower.includes("credential") ||
    lower.includes("unauthorized") ||
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("chưa cấu hình")
  );
}

function looksLikeFfmpegError(message: string | null): boolean {
  if (!message) {
    return false;
  }
  return message.toLowerCase().includes("ffmpeg");
}

export function SessionView({
  detail,
  loading,
  pipelineProgress,
  apiKeyConfigured,
  retryingChunkId,
  reprocessing,
  deleting,
  onRenameSession,
  onRetryChunk,
  onReprocessSession,
  onDeleteSession,
  onOpenPath,
  onOpenSettings,
  onOpenStudio,
  onNotify,
}: SessionViewProps) {
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [chunksExpanded, setChunksExpanded] = useState(false);
  const [selectedChunkId, setSelectedChunkId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);

  const sessionId = detail?.session.id ?? null;

  useEffect(() => {
    setConfirmDelete(false);
    setViewMode("rendered");
    setSelectedChunkId(null);
    setEditingTitle(false);
    setTitleDraft("");
  }, [sessionId]);

  const sortedChunks = useMemo(() => {
    if (!detail) {
      return [];
    }
    return [...detail.chunks].sort((a, b) => {
      if (a.source !== b.source) {
        return a.source === "mic" ? -1 : 1;
      }
      return a.batch_index - b.batch_index;
    });
  }, [detail]);

  const failedChunks = useMemo(
    () => sortedChunks.filter((c) => c.status === "failed"),
    [sortedChunks],
  );

  const hasPendingOrActiveChunks = useMemo(
    () =>
      sortedChunks.some(
        (c) => c.status === "processing" || c.status === "pending" || c.status === "failed",
      ),
    [sortedChunks],
  );

  // Loading Skeleton (per operate.md: skeleton instead of centered spinner)
  if (loading && !detail) {
    return (
      <div className="h-full overflow-y-auto" aria-busy="true" aria-label="Đang tải ghi chú">
        <div className="max-w-[880px] mx-auto px-8 py-7 space-y-6 animate-skeleton">
          <div className="space-y-3 pb-5 border-b border-[var(--border-hairline)]">
            <div className="h-6 w-2/3 rounded bg-[#DFDCD4]" />
            <div className="h-4 w-1/3 rounded bg-[#E8E4DC]" />
          </div>
          <div className="sheet-surface rounded-lg px-8 py-7 space-y-4">
            <div className="h-5 w-1/2 rounded bg-[#DFDCD4]" />
            <div className="h-3.5 w-full rounded bg-[#ECE8E0]" />
            <div className="h-3.5 w-11/12 rounded bg-[#ECE8E0]" />
            <div className="h-3.5 w-4/5 rounded bg-[#ECE8E0]" />
            <div className="h-5 w-1/3 rounded bg-[#DFDCD4] mt-6" />
            <div className="h-3.5 w-full rounded bg-[#ECE8E0]" />
            <div className="h-3.5 w-5/6 rounded bg-[#ECE8E0]" />
          </div>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="h-full flex items-center justify-center px-8">
        <div className="max-w-md text-center space-y-3">
          <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">
            Không tìm thấy nội dung phiên
          </h2>
          <p className="text-[13px] text-[var(--ink-secondary)]">
            Phiên này có thể đã bị xóa hoặc chưa được chọn. Hãy chọn một phiên ở danh sách bên trái hoặc bắt đầu ghi âm mới.
          </p>
          <button
            type="button"
            onClick={onOpenStudio}
            className="inline-flex items-center gap-2 h-9 px-4 rounded-md text-[13px] font-medium text-white bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] transition-colors duration-150"
          >
            <Mic className="w-4 h-4" strokeWidth={1.75} />
            Mở phòng thu
          </button>
        </div>
      </div>
    );
  }

  const { session, markdown_content } = detail;
  const folderToOpen = parentFolderPath(session.markdown_path) ?? session.audio_dir;

  const isProcessing = session.status === "processing";
  const isRecording = session.status === "recording";
  const isFailed = session.status === "failed";
  const isCompleted = session.status === "completed";

  const showPipelinePanel =
    isProcessing ||
    isFailed ||
    pipelineProgress !== null ||
    sortedChunks.length > 0;

  const activeStageIndex = resolveStageIndex(
    pipelineProgress?.stage,
    session.status,
    sortedChunks,
  );

  const shouldExpandChunks =
    chunksExpanded || failedChunks.length > 0 || hasPendingOrActiveChunks || isProcessing;

  const combinedError =
    session.error_message ??
    failedChunks.find((c) => c.error_message)?.error_message ??
    null;

  const needsApiKeyRecovery =
    !apiKeyConfigured || looksLikeApiKeyError(combinedError);
  const needsFfmpegRecovery = looksLikeFfmpegError(combinedError);

  const completedChunkCount =
    pipelineProgress && pipelineProgress.total_chunks > 0
      ? pipelineProgress.completed_chunks
      : sortedChunks.length > 0
        ? sortedChunks.filter((c) => c.status === "completed").length
        : session.completed_chunks;
  const totalChunkCount =
    pipelineProgress && pipelineProgress.total_chunks > 0
      ? pipelineProgress.total_chunks
      : sortedChunks.length > 0
        ? sortedChunks.length
        : session.total_chunks;

  const handleCopyMarkdown = async () => {
    if (!markdown_content) {
      return;
    }
    try {
      await navigator.clipboard.writeText(markdown_content);
      setCopied(true);
      onNotify("Đã sao chép toàn bộ nội dung Markdown vào clipboard.", "success");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onNotify("Không thể ghi vào clipboard trên phiên làm việc này.", "error");
    }
  };

  const handleStartRename = () => {
    setTitleDraft(session.title || "");
    setEditingTitle(true);
  };

  const handleCancelRename = () => {
    setEditingTitle(false);
    setTitleDraft("");
  };

  const handleSaveRename = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      return;
    }
    if (trimmed === session.title) {
      setEditingTitle(false);
      return;
    }
    setSavingTitle(true);
    try {
      await onRenameSession(session.id, trimmed);
      setEditingTitle(false);
    } finally {
      setSavingTitle(false);
    }
  };

  const selectedChunk =
    selectedChunkId !== null
      ? sortedChunks.find((c) => c.id === selectedChunkId) ?? null
      : null;

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Top Document Header & Action Bar */}
      <header className="shrink-0 px-8 pt-5 pb-4 bg-[var(--bg-canvas)] border-b border-[var(--border-hairline)]">
        <div className="max-w-[880px] mx-auto space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              {editingTitle ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={titleDraft}
                    disabled={savingTitle}
                    autoFocus
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        void handleSaveRename();
                      } else if (e.key === "Escape") {
                        handleCancelRename();
                      }
                    }}
                    aria-label="Sửa tiêu đề phiên"
                    className="flex-1 min-w-[220px] h-9 px-3 rounded-md bg-[var(--bg-surface)] border border-[var(--accent-primary)] text-[16px] font-semibold text-[var(--ink-primary)]"
                  />
                  <button
                    type="button"
                    disabled={savingTitle || titleDraft.trim().length === 0}
                    onClick={() => void handleSaveRename()}
                    className="h-9 px-3 rounded-md text-[12.5px] font-medium text-white bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
                  >
                    {savingTitle ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                    ) : (
                      <Check className="w-3.5 h-3.5" strokeWidth={2} />
                    )}
                    Lưu
                  </button>
                  <button
                    type="button"
                    disabled={savingTitle}
                    onClick={handleCancelRename}
                    aria-label="Hủy đổi tên"
                    className="h-9 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1 transition-colors duration-150"
                  >
                    <X className="w-3.5 h-3.5" strokeWidth={1.75} />
                    Hủy
                  </button>
                </div>
              ) : (
                <div className="flex items-start gap-2 group">
                  <h1 className="text-[20px] font-semibold tracking-[-0.015em] text-[var(--ink-primary)] leading-snug break-words">
                    {session.title || "Phiên chưa đặt tên"}
                  </h1>
                  <button
                    type="button"
                    onClick={handleStartRename}
                    title="Đổi tên phiên"
                    aria-label="Đổi tên phiên"
                    className="mt-1 p-1 rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-rail)] transition-colors duration-150 shrink-0"
                  >
                    <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} />
                  </button>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                <span
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full font-medium border"
                  style={
                    isCompleted
                      ? {
                          backgroundColor: "var(--accent-success-tint)",
                          color: "var(--accent-success)",
                          borderColor: "var(--accent-success-border)",
                        }
                      : isFailed
                        ? {
                            backgroundColor: "var(--accent-record-tint)",
                            color: "var(--accent-record)",
                            borderColor: "var(--accent-record-border)",
                          }
                        : isRecording
                          ? {
                              backgroundColor: "var(--accent-record-tint)",
                              color: "var(--accent-record)",
                              borderColor: "var(--accent-record-border)",
                            }
                          : {
                              backgroundColor: "var(--accent-warn-tint)",
                              color: "var(--accent-warn)",
                              borderColor: "var(--accent-warn-border)",
                            }
                  }
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      isRecording ? "animate-record-dot" : ""
                    }`}
                    style={{
                      backgroundColor: isCompleted
                        ? "var(--accent-success)"
                        : isFailed || isRecording
                          ? "var(--accent-record)"
                          : "var(--accent-warn)",
                    }}
                  />
                  {STATUS_LABELS[session.status]}
                </span>

                <span className="px-2 py-0.5 rounded bg-[var(--bg-rail)] text-[var(--ink-primary)] font-medium">
                  {CATEGORY_LABELS[session.category] ?? session.category}
                </span>

                <span className="inline-flex items-center gap-1 font-mono-data">
                  {formatFullDate(session.created_at)}
                </span>

                <span aria-hidden="true">·</span>

                <span className="inline-flex items-center gap-1 font-mono-data">
                  <Clock className="w-3.5 h-3.5 text-[var(--ink-muted)]" strokeWidth={1.75} />
                  {formatDurationReadable(session.duration_sec)}
                </span>
              </div>
            </div>
          </div>

          {/* Action Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-2">
              {markdown_content ? (
                <div
                  role="tablist"
                  aria-label="Chế độ xem ghi chú"
                  className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-rail)] p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "rendered"}
                    onClick={() => setViewMode("rendered")}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] text-[12px] font-medium transition-colors duration-150 ${
                      viewMode === "rendered"
                        ? "bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs"
                        : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <FileText className="w-3.5 h-3.5" strokeWidth={1.75} />
                    Đọc ghi chú
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "raw"}
                    onClick={() => setViewMode("raw")}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] text-[12px] font-medium transition-colors duration-150 ${
                      viewMode === "raw"
                        ? "bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs"
                        : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <Code className="w-3.5 h-3.5" strokeWidth={1.75} />
                    Markdown thô
                  </button>
                </div>
              ) : null}

              <button
                type="button"
                disabled={!markdown_content}
                onClick={() => void handleCopyMarkdown()}
                className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
              >
                {copied ? (
                  <>
                    <Check
                      className="w-3.5 h-3.5 text-[var(--accent-success)]"
                      strokeWidth={2}
                    />
                    Đã sao chép
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                    Sao chép .md
                  </>
                )}
              </button>

              <button
                type="button"
                disabled={!session.markdown_path}
                onClick={() => {
                  if (session.markdown_path) {
                    void onOpenPath(session.markdown_path);
                  }
                }}
                className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
              >
                <ExternalLink
                  className="w-3.5 h-3.5 text-[var(--ink-secondary)]"
                  strokeWidth={1.75}
                />
                Mở file .md
              </button>

              <button
                type="button"
                disabled={!folderToOpen}
                onClick={() => {
                  if (folderToOpen) {
                    void onOpenPath(folderToOpen);
                  }
                }}
                className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
              >
                <FolderOpen
                  className="w-3.5 h-3.5 text-[var(--ink-secondary)]"
                  strokeWidth={1.75}
                />
                Mở thư mục
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isProcessing || isRecording || reprocessing}
                onClick={() => void onReprocessSession(session.id)}
                className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
              >
                <RotateCcw
                  className={`w-3.5 h-3.5 text-[var(--ink-secondary)] ${
                    reprocessing ? "animate-spin" : ""
                  }`}
                  strokeWidth={1.75}
                />
                {reprocessing ? "Đang chạy lại..." : "Chạy lại AI"}
              </button>

              {confirmDelete ? (
                <div className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-md border border-[var(--accent-record-border)] bg-[var(--accent-record-tint)]">
                  <span className="text-[12px] font-medium text-[var(--accent-record)]">
                    Xóa phiên này?
                  </span>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void onDeleteSession(session.id)}
                    className="h-7 px-2.5 rounded text-[12px] font-medium text-white bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] transition-colors duration-150 disabled:opacity-60"
                  >
                    {deleting ? "Đang xóa..." : "Xác nhận"}
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                    className="h-7 px-2 rounded text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-surface)] transition-colors duration-150"
                  >
                    Hủy
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => setConfirmDelete(true)}
                  className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--accent-record)] hover:border-[var(--accent-record-border)] hover:bg-[var(--accent-record-tint)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
                >
                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                  Xóa
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Scrollable Main Content */}
      <div className="flex-1 overflow-y-auto px-8 py-6">
        <div className="max-w-[880px] mx-auto space-y-5">
          {/* Inline Pipeline & Chunk Status Bar */}
          {showPipelinePanel ? (
            <section
              aria-label="Tiến độ xử lý AI và trạng thái từng chunk"
              className="sheet-surface rounded-lg overflow-hidden"
            >
              {/* Pipeline Stage Stepper */}
              <div className="px-5 py-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {isProcessing ? (
                      <Loader2
                        className="w-4 h-4 shrink-0 animate-spin"
                        strokeWidth={2}
                        style={{ color: "var(--accent-warn)" }}
                      />
                    ) : isFailed || failedChunks.length > 0 ? (
                      <AlertCircle
                        className="w-4 h-4 shrink-0"
                        strokeWidth={1.75}
                        style={{ color: "var(--accent-record)" }}
                      />
                    ) : (
                      <CheckCircle2
                        className="w-4 h-4 shrink-0"
                        strokeWidth={1.75}
                        style={{ color: "var(--accent-success)" }}
                      />
                    )}
                    <span className="text-[13px] font-semibold text-[var(--ink-primary)] truncate">
                      {pipelineProgress?.message
                        ? pipelineProgress.message
                        : isProcessing
                          ? "Đang xử lý pipeline âm thanh & AI..."
                          : failedChunks.length > 0
                            ? `Có ${failedChunks.length} chunk bóc băng thất bại — có thể thử lại riêng từng chunk`
                            : isCompleted
                              ? "Pipeline hoàn tất — file .md đã được xuất và lập chỉ mục FTS5"
                              : "Tiến độ xử lý phiên"}
                    </span>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    {totalChunkCount > 0 ? (
                      <span className="font-mono-data text-[12px] text-[var(--ink-secondary)]">
                        Chunk: {completedChunkCount}/{totalChunkCount}
                      </span>
                    ) : null}

                    {sortedChunks.length > 0 &&
                    failedChunks.length === 0 &&
                    !hasPendingOrActiveChunks &&
                    !isProcessing ? (
                      <button
                        type="button"
                        onClick={() => setChunksExpanded((prev) => !prev)}
                        className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                      >
                        {chunksExpanded ? (
                          <>
                            <ChevronDown className="w-3.5 h-3.5" strokeWidth={1.75} />
                            Ẩn chunk
                          </>
                        ) : (
                          <>
                            <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.75} />
                            Chi tiết chunk
                          </>
                        )}
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* 6 Stages Strip */}
                <ol className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
                  {PIPELINE_STAGES.map((stage, idx) => {
                    const done = idx < activeStageIndex;
                    const current = idx === activeStageIndex && !isCompleted;
                    const failedHere = current && isFailed;

                    return (
                      <li
                        key={stage.key}
                        className="px-2.5 py-1.5 rounded border text-[11.5px] font-medium flex items-center gap-1.5 min-w-0"
                        style={
                          done
                            ? {
                                backgroundColor: "var(--accent-success-tint)",
                                borderColor: "var(--accent-success-border)",
                                color: "var(--accent-success)",
                              }
                            : failedHere
                              ? {
                                  backgroundColor: "var(--accent-record-tint)",
                                  borderColor: "var(--accent-record-border)",
                                  color: "var(--accent-record)",
                                }
                              : current
                                ? {
                                    backgroundColor: "var(--accent-primary-tint)",
                                    borderColor: "var(--accent-primary-border)",
                                    color: "var(--accent-primary)",
                                  }
                                : {
                                    backgroundColor: "var(--bg-canvas)",
                                    borderColor: "var(--border-hairline)",
                                    color: "var(--ink-muted)",
                                  }
                        }
                      >
                        {done ? (
                          <Check className="w-3 h-3 shrink-0" strokeWidth={2.25} />
                        ) : failedHere ? (
                          <AlertCircle className="w-3 h-3 shrink-0" strokeWidth={2} />
                        ) : current ? (
                          <Loader2
                            className="w-3 h-3 shrink-0 animate-spin"
                            strokeWidth={2}
                          />
                        ) : (
                          <span className="w-1.5 h-1.5 rounded-full bg-current opacity-50 shrink-0" />
                        )}
                        <span className="truncate">{stage.label}</span>
                      </li>
                    );
                  })}
                </ol>
              </div>

              {/* Per-Chunk Pills & Individual Retry Controls */}
              {sortedChunks.length > 0 && shouldExpandChunks ? (
                <div className="px-5 py-3.5 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]/60 space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    {sortedChunks.map((chunk) => {
                      const segCount = parseSegmentCount(chunk.segment_map_json);
                      const isChunkSelected = selectedChunkId === chunk.id;
                      const label = `${chunk.source} #${chunk.batch_index + 1}`;

                      return (
                        <button
                          key={chunk.id}
                          type="button"
                          onClick={() =>
                            setSelectedChunkId((prev) =>
                              prev === chunk.id ? null : chunk.id,
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[12px] font-mono-data transition-colors duration-150"
                          style={
                            chunk.status === "completed"
                              ? {
                                  backgroundColor: isChunkSelected
                                    ? "var(--accent-success-tint)"
                                    : "var(--bg-surface)",
                                  borderColor: isChunkSelected
                                    ? "var(--accent-success)"
                                    : "var(--accent-success-border)",
                                  color: "var(--accent-success)",
                                }
                              : chunk.status === "failed"
                                ? {
                                    backgroundColor: "var(--accent-record-tint)",
                                    borderColor: isChunkSelected
                                      ? "var(--accent-record)"
                                      : "var(--accent-record-border)",
                                    color: "var(--accent-record)",
                                  }
                                : chunk.status === "processing"
                                  ? {
                                      backgroundColor: "var(--accent-warn-tint)",
                                      borderColor: "var(--accent-warn-border)",
                                      color: "var(--accent-warn)",
                                    }
                                  : {
                                      backgroundColor: "var(--bg-surface)",
                                      borderColor: "var(--border-hairline)",
                                      color: "var(--ink-secondary)",
                                    }
                          }
                        >
                          {chunk.status === "completed" ? (
                            <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                          ) : chunk.status === "failed" ? (
                            <AlertCircle className="w-3.5 h-3.5" strokeWidth={1.75} />
                          ) : chunk.status === "processing" ? (
                            <Loader2
                              className="w-3.5 h-3.5 animate-spin"
                              strokeWidth={1.75}
                            />
                          ) : (
                            <Clock className="w-3.5 h-3.5" strokeWidth={1.75} />
                          )}
                          <span className="font-medium">{label}</span>
                          {segCount > 0 ? (
                            <span className="text-[11px] opacity-80">({segCount})</span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>

                  {/* Individual Failed Chunk Action Rows */}
                  {failedChunks.length > 0 ? (
                    <div className="divide-y divide-[var(--border-hairline)] rounded-md border border-[var(--accent-record-border)] bg-[var(--bg-surface)]">
                      {failedChunks.map((chunk) => {
                        const isRetrying = retryingChunkId === chunk.id;
                        const segCount = parseSegmentCount(chunk.segment_map_json);
                        return (
                          <div
                            key={chunk.id}
                            className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-2 text-[12.5px]">
                                <span className="font-mono-data font-semibold text-[var(--accent-record)]">
                                  {chunk.source} #{chunk.batch_index + 1}
                                </span>
                                <span className="text-[var(--ink-secondary)]">
                                  {chunk.source === "mic"
                                    ? "Luồng Micro (Bạn)"
                                    : "Luồng Loa hệ thống (Người khác)"}
                                  {segCount > 0 ? ` · ${segCount} đoạn thoại` : ""}
                                </span>
                              </div>
                              <p className="text-[12px] text-[var(--ink-secondary)] break-words">
                                {chunk.error_message ||
                                  "Lỗi gọi Gemini API hoặc phản hồi JSON không khớp danh sách ID."}
                              </p>
                            </div>

                            <button
                              type="button"
                              disabled={retryingChunkId !== null || isProcessing}
                              onClick={() => void onRetryChunk(session.id, chunk.id)}
                              className="h-8 px-3 rounded-md border border-[var(--accent-record)] bg-[var(--accent-record-tint)] text-[12px] font-medium text-[var(--accent-record)] hover:bg-[var(--accent-record)] hover:text-white inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-50 shrink-0"
                            >
                              <RotateCcw
                                className={`w-3.5 h-3.5 ${isRetrying ? "animate-spin" : ""}`}
                                strokeWidth={1.75}
                              />
                              {isRetrying ? "Đang thử lại..." : "Thử lại chunk"}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : selectedChunk ? (
                    <div className="px-3.5 py-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-secondary)]">
                      <div>
                        <span className="font-mono-data font-semibold text-[var(--ink-primary)] mr-2">
                          {selectedChunk.source} #{selectedChunk.batch_index + 1}
                        </span>
                        <span>
                          {selectedChunk.source === "mic"
                            ? "Micro (Bạn)"
                            : "Loa hệ thống (Người khác)"}
                          {" · "}
                          {parseSegmentCount(selectedChunk.segment_map_json)} đoạn thoại
                          {" · Trạng thái: "}
                          <span className="font-medium text-[var(--ink-primary)]">
                            {selectedChunk.status}
                          </span>
                        </span>
                      </div>
                      {selectedChunk.status !== "processing" ? (
                        <button
                          type="button"
                          disabled={retryingChunkId !== null || isProcessing}
                          onClick={() => void onRetryChunk(session.id, selectedChunk.id)}
                          className="h-7 px-2.5 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[11.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1 transition-colors duration-150 disabled:opacity-50"
                        >
                          <RotateCcw className="w-3 h-3" strokeWidth={1.75} />
                          Chạy lại chunk này
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Session-level Error & Recovery Guidance */}
          {combinedError && (isFailed || !markdown_content) ? (
            <div
              role="alert"
              className="rounded-lg border px-4 py-3.5 flex flex-wrap items-start justify-between gap-3"
              style={{
                backgroundColor: "var(--accent-record-tint)",
                borderColor: "var(--accent-record-border)",
              }}
            >
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <AlertTriangle
                  className="w-4 h-4 shrink-0 mt-0.5"
                  strokeWidth={1.75}
                  style={{ color: "var(--accent-record)" }}
                />
                <div className="space-y-1 text-[12.5px]">
                  <p className="font-semibold text-[var(--accent-record)]">
                    Không thể hoàn tất xử lý AI cho phiên này
                  </p>
                  <p className="text-[var(--ink-primary)] break-words">{combinedError}</p>
                  <p className="text-[var(--ink-secondary)]">
                    File ghi âm gốc (<span className="font-mono-data">mic.pcm</span> &{" "}
                    <span className="font-mono-data">sys.pcm</span>) vẫn được giữ nguyên trên đĩa cho tới khi tất cả chunk đạt hoàn tất.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {needsApiKeyRecovery || needsFfmpegRecovery ? (
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="h-8 px-3 rounded-md bg-[var(--bg-surface)] border border-[var(--accent-record-border)] text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-canvas)] inline-flex items-center gap-1.5 transition-colors duration-150"
                  >
                    {needsFfmpegRecovery
                      ? "Kiểm tra FFmpeg trong Cài đặt"
                      : "Mở Cài đặt API Key"}
                    <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.75} />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Main Document Reading Sheet or Contextual Empty State */}
          {markdown_content ? (
            <section
              aria-label="Nội dung ghi chú Markdown"
              className="sheet-surface rounded-lg px-8 py-7"
            >
              <MarkdownRenderer content={markdown_content} mode={viewMode} />
            </section>
          ) : isRecording ? (
            <section className="sheet-surface rounded-lg px-8 py-10 text-center space-y-3">
              <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">
                Phiên này đang trong quá trình ghi âm trực tiếp
              </h2>
              <p className="text-[13px] text-[var(--ink-secondary)] max-w-md mx-auto">
                Khi bạn nhấn "Dừng & Xử lý AI" tại phòng thu, ứng dụng sẽ tự động tách đoạn bằng VAD, bóc băng và xuất biên bản Markdown tại đây.
              </p>
              <button
                type="button"
                onClick={onOpenStudio}
                className="inline-flex items-center gap-2 h-9 px-4 rounded-md text-[13px] font-medium text-white bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] transition-colors duration-150"
              >
                <Mic className="w-4 h-4" strokeWidth={1.75} />
                Quay lại Phòng thu
              </button>
            </section>
          ) : isProcessing ? (
            <section
              aria-busy="true"
              className="sheet-surface rounded-lg px-8 py-7 space-y-5"
            >
              <div className="space-y-1">
                <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
                  Đang tạo biên bản Markdown...
                </h2>
                <p className="text-[13px] text-[var(--ink-secondary)]">
                  Hệ thống tách từng luồng micro và loa độc lập, gửi tối đa 2–3 batch song song để bóc băng theo ID cố định, sau đó tóm tắt toàn văn. Bạn có thể chuyển sang đọc các ghi chú cũ trong lúc chờ.
                </p>
              </div>
              <div className="space-y-3 animate-skeleton pt-2">
                <div className="h-4 w-2/5 rounded bg-[#DFDCD4]" />
                <div className="h-3.5 w-full rounded bg-[#ECE8E0]" />
                <div className="h-3.5 w-11/12 rounded bg-[#ECE8E0]" />
                <div className="h-3.5 w-3/4 rounded bg-[#ECE8E0]" />
              </div>
            </section>
          ) : (
            <section className="sheet-surface rounded-lg px-8 py-9 space-y-3">
              <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
                Chưa có nội dung Markdown cho phiên này
              </h2>
              <p className="text-[13px] text-[var(--ink-secondary)] max-w-[60ch]">
                {needsApiKeyRecovery
                  ? "Hãy cấu hình Gemini API Key trong Cài đặt, sau đó nhấn \"Chạy lại AI\" để tạo biên bản từ bản thu âm đang lưu cục bộ."
                  : "Hãy thử lại từng chunk bị lỗi ở thanh trạng thái phía trên, hoặc nhấn \"Chạy lại AI\" để xử lý lại toàn bộ phiên."}
              </p>
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {needsApiKeyRecovery ? (
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="h-9 px-4 rounded-md text-[13px] font-medium text-white bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] transition-colors duration-150 inline-flex items-center gap-1.5"
                  >
                    Thiết lập Gemini API Key
                    <ArrowRight className="w-4 h-4" strokeWidth={1.75} />
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={reprocessing}
                  onClick={() => void onReprocessSession(session.id)}
                  className="h-9 px-4 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[13px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-55"
                >
                  <RotateCcw
                    className={`w-4 h-4 ${reprocessing ? "animate-spin" : ""}`}
                    strokeWidth={1.75}
                  />
                  Chạy lại toàn bộ AI
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
