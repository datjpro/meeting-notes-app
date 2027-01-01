import { useEffect, useMemo, useRef, useState } from "react";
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
  Folder,
  FolderOpen,
  ListTree,
  Loader2,
  Mic,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { getSessionAudioUrl, formatApiError } from "../api";
import { ErrorBoundary } from "./ErrorBoundary";
import {
  MarkdownRenderer,
  extractTocItems,
  type TocItem,
} from "./MarkdownRenderer";
import type {
  ChunkRecord,
  FolderRecord,
  PipelineProgressEvent,
  SessionCategory,
  SessionDetail,
  SessionStatus,
} from "../types";

interface SessionViewProps {
  detail: SessionDetail | null;
  folders: FolderRecord[];
  loading: boolean;
  pipelineProgress: PipelineProgressEvent | null;
  apiKeyConfigured: boolean;
  retryingChunkId: string | null;
  reprocessing: boolean;
  deleting: boolean;
  onRenameSession: (sessionId: string, newTitle: string) => Promise<void>;
  onMoveToFolder: (sessionId: string, folderId: string | null) => Promise<void>;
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
  folders,
  loading,
  pipelineProgress,
  apiKeyConfigured,
  retryingChunkId,
  reprocessing,
  deleting,
  onRenameSession,
  onMoveToFolder,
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
  const [showOutline, setShowOutline] = useState(true);
  const [outlineTab, setOutlineTab] = useState<"timeline" | "toc">("timeline");
  const [activeTocId, setActiveTocId] = useState<string | null>(null);
  const [audioOpen, setAudioOpen] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioLoading, setAudioLoading] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);

  const sessionId = detail?.session.id ?? null;
  const hasAudio = detail?.has_audio ?? false;
  const rawMarkdown = detail?.markdown_content ?? "";

  const tocItems = useMemo<TocItem[]>(
    () => (rawMarkdown ? extractTocItems(rawMarkdown) : []),
    [rawMarkdown],
  );

  const timelineItems = useMemo<TocItem[]>(
    () => tocItems.filter((item) => item.timestampRange !== null),
    [tocItems],
  );

  useEffect(() => {
    setConfirmDelete(false);
    setViewMode("rendered");
    setSelectedChunkId(null);
    setEditingTitle(false);
    setTitleDraft("");
    setActiveTocId(null);
    setAudioOpen(false);
    setAudioUrl(null);
    setAudioLoading(false);
    pendingSeekRef.current = null;
  }, [sessionId]);

  // Revoke blob URL on close / switch / unmount so RAM is freed immediately.
  useEffect(() => {
    return () => {
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
      }
    };
  }, [audioUrl]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, audioUrl]);

  const ensureAudioLoadedAndSeek = async (seekSec: number | null) => {
    if (!sessionId || !hasAudio) {
      return;
    }
    setAudioOpen(true);
    if (audioUrl) {
      if (seekSec !== null && audioRef.current) {
        audioRef.current.currentTime = seekSec;
        void audioRef.current.play().catch(() => undefined);
      }
      return;
    }
    if (seekSec !== null) {
      pendingSeekRef.current = seekSec;
    }
    setAudioLoading(true);
    try {
      const url = await getSessionAudioUrl(sessionId);
      setAudioUrl(url);
    } catch (err) {
      pendingSeekRef.current = null;
      onNotify(`Không thể mở bản ghi âm: ${formatApiError(err)}`, "error");
      setAudioOpen(false);
    } finally {
      setAudioLoading(false);
    }
  };

  useEffect(() => {
    if (timelineItems.length > 0) {
      setOutlineTab("timeline");
    } else {
      setOutlineTab("toc");
    }
  }, [sessionId, timelineItems.length]);

  // Lightweight scroll-spy to highlight the active heading in Timeline / Mục lục.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || viewMode !== "rendered" || tocItems.length === 0) {
      return;
    }

    let rafId: number | null = null;
    const updateActive = () => {
      rafId = null;
      const containerTop = container.getBoundingClientRect().top;
      let currentId: string | null = tocItems[0]?.id ?? null;
      for (const item of tocItems) {
        const el = document.getElementById(item.id);
        if (!el) {
          continue;
        }
        const offsetTop = el.getBoundingClientRect().top - containerTop;
        if (offsetTop <= 96) {
          currentId = item.id;
        } else {
          break;
        }
      }
      setActiveTocId((prev) => (prev === currentId ? prev : currentId));
    };

    const onScroll = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(updateActive);
      }
    };

    updateActive();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [tocItems, viewMode, sessionId]);

  const handleJumpToToc = (item: TocItem) => {
    setActiveTocId(item.id);
    if (viewMode !== "rendered") {
      setViewMode("rendered");
      window.setTimeout(() => {
        const el = document.getElementById(item.id);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 60);
      return;
    }
    const el = document.getElementById(item.id);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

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
        <div className="max-w-[900px] mx-auto px-7 py-6 space-y-5 animate-skeleton">
          <div className="glass-panel rounded-2xl px-6 py-5 space-y-3">
            <div className="h-6 w-2/3 rounded-lg bg-[#D3DDF7]" />
            <div className="h-4 w-1/3 rounded-lg bg-[#E4EBFC]" />
          </div>
          <div className="glass-panel rounded-2xl px-8 py-7 space-y-4">
            <div className="h-5 w-1/2 rounded-lg bg-[#D3DDF7]" />
            <div className="h-3.5 w-full rounded bg-[#E6ECFC]" />
            <div className="h-3.5 w-11/12 rounded bg-[#E6ECFC]" />
            <div className="h-3.5 w-4/5 rounded bg-[#E6ECFC]" />
            <div className="h-5 w-1/3 rounded-lg bg-[#D3DDF7] mt-6" />
            <div className="h-3.5 w-full rounded bg-[#E6ECFC]" />
            <div className="h-3.5 w-5/6 rounded bg-[#E6ECFC]" />
          </div>
        </div>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="h-full flex items-center justify-center px-8">
        <div className="glass-panel rounded-2xl px-8 py-7 max-w-md text-center space-y-3">
          <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">
            Không tìm thấy nội dung phiên
          </h2>
          <p className="text-[13px] text-[var(--ink-secondary)]">
            Phiên này có thể đã bị xóa hoặc chưa được chọn. Hãy chọn một phiên ở danh sách bên trái hoặc bắt đầu ghi âm mới.
          </p>
          <button
            type="button"
            onClick={onOpenStudio}
            className="inline-flex items-center gap-2 h-9 px-4 rounded-xl text-[13px] font-semibold text-white btn-periwinkle transition-all duration-150"
          >
            <Mic className="w-4 h-4" strokeWidth={1.85} />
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
      <header className="shrink-0 px-7 pt-5 pb-4 glass-header shadow-2xs">
        <div className="max-w-[900px] mx-auto space-y-3">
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
                    className="mt-1 p-1.5 rounded-lg text-[var(--ink-muted)] hover:text-[var(--accent-primary)] hover:bg-[#EAF0FF] transition-colors duration-150 shrink-0"
                  >
                    <Pencil className="w-3.5 h-3.5" strokeWidth={1.85} />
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

                <span className="px-2.5 py-0.5 rounded-full bg-[#EAF0FF] border border-[#C6D5F8] text-[#2447A6] font-medium">
                  {CATEGORY_LABELS[session.category] ?? session.category}
                </span>

                <label className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/85 border border-[#C6D5F8] text-[12px] text-[var(--ink-secondary)] hover:border-[var(--accent-primary)] transition-colors duration-150">
                  <Folder className="w-3 h-3 text-[var(--accent-primary)] shrink-0" strokeWidth={1.85} />
                  <select
                    aria-label="Chọn nhóm cho phiên này"
                    value={session.folder_id ?? ""}
                    onChange={(e) => {
                      const val = e.target.value;
                      void onMoveToFolder(session.id, val === "" ? null : val);
                    }}
                    className="bg-transparent text-[11.5px] font-medium text-[var(--ink-primary)] focus:outline-none max-w-[140px] truncate"
                  >
                    <option value="">Chưa phân nhóm</option>
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                </label>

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
                  className="inline-flex rounded-xl border border-[#C6D3F2] bg-[#EAF0FF]/80 p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "rendered"}
                    onClick={() => setViewMode("rendered")}
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[12px] font-semibold transition-colors duration-150 ${
                      viewMode === "rendered"
                        ? "bg-white text-[var(--ink-primary)] shadow-xs"
                        : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <FileText className="w-3.5 h-3.5" strokeWidth={1.85} />
                    Đọc ghi chú
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "raw"}
                    onClick={() => setViewMode("raw")}
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[12px] font-semibold transition-colors duration-150 ${
                      viewMode === "raw"
                        ? "bg-white text-[var(--ink-primary)] shadow-xs"
                        : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <Code className="w-3.5 h-3.5" strokeWidth={1.85} />
                    Markdown thô
                  </button>
                </div>
              ) : null}

              {markdown_content && tocItems.length > 0 ? (
                <button
                  type="button"
                  aria-pressed={showOutline}
                  onClick={() => setShowOutline((prev) => !prev)}
                  className={`h-8 px-2.5 rounded-md border text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors duration-150 ${
                    showOutline
                      ? "bg-[#EDF2FF] border-[#8BA9F2] text-[#244DC2]"
                      : "bg-[var(--bg-surface)] border-[var(--border-hairline)] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
                  }`}
                >
                  <ListTree className="w-3.5 h-3.5" strokeWidth={1.85} />
                  <span>{timelineItems.length > 0 ? "Mục lục & Timeline" : "Mục lục"}</span>
                  <span className="font-mono-data text-[11px] opacity-80">
                    ({timelineItems.length > 0 ? timelineItems.length : tocItems.length})
                  </span>
                </button>
              ) : null}

              {hasAudio ? (
                <button
                  type="button"
                  aria-pressed={audioOpen}
                  disabled={audioLoading}
                  onClick={() => {
                    if (audioOpen) {
                      setAudioOpen(false);
                      setAudioUrl(null);
                    } else {
                      void ensureAudioLoadedAndSeek(null);
                    }
                  }}
                  className={`h-8 px-2.5 rounded-md border text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-55 ${
                    audioOpen
                      ? "bg-[#E7F7F0] border-[#86D1AE] text-[#146845]"
                      : "bg-[var(--bg-surface)] border-[var(--border-hairline)] text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
                  }`}
                >
                  {audioLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.85} />
                  ) : (
                    <Volume2 className="w-3.5 h-3.5" strokeWidth={1.85} />
                  )}
                  <span>{audioOpen ? "Ẩn ghi âm" : "Nghe ghi âm"}</span>
                </button>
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

      {/* Scrollable Main Content + Interactive Right Outline/Timeline */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto px-6 py-5"
      >
        <div
          className={`mx-auto flex flex-col xl:flex-row xl:items-start gap-5 ${
            markdown_content && showOutline && tocItems.length > 0
              ? "max-w-[1140px]"
              : "max-w-[900px]"
          }`}
        >
          {/* Main Document Column */}
          <div className="min-w-0 flex-1 space-y-5">
            {/* Lazy-loaded Compact Audio Player (0 extra RAM until opened) */}
            {audioOpen && hasAudio ? (
              <section
                aria-label="Trình phát bản ghi âm đầy đủ"
                className="glass-panel rounded-2xl px-4 py-3 flex flex-wrap items-center gap-3"
              >
                <div className="flex items-center gap-2 shrink-0 text-[12.5px] font-semibold text-[var(--ink-primary)]">
                  <Volume2 className="w-4 h-4 text-[var(--accent-primary)]" strokeWidth={1.9} />
                  <span>Bản ghi âm</span>
                </div>

                {audioLoading ? (
                  <div className="flex-1 flex items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                    <span>Đang nạp file full.mp3...</span>
                  </div>
                ) : audioUrl ? (
                  <audio
                    ref={audioRef}
                    src={audioUrl}
                    controls
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const el = e.currentTarget;
                      el.playbackRate = playbackRate;
                      if (pendingSeekRef.current !== null) {
                        el.currentTime = pendingSeekRef.current;
                        pendingSeekRef.current = null;
                        void el.play().catch(() => undefined);
                      }
                    }}
                    className="flex-1 min-w-[220px] h-9"
                  />
                ) : null}

                <div className="flex items-center gap-1 shrink-0" role="group" aria-label="Tốc độ phát">
                  {[1, 1.25, 1.5, 2].map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => setPlaybackRate(rate)}
                      className={`h-7 px-2 rounded-md text-[11px] font-mono-data font-semibold border transition-colors duration-150 ${
                        playbackRate === rate
                          ? "bg-[#4370EA] border-[#4370EA] text-white"
                          : "bg-white/60 border-white/80 text-[var(--ink-secondary)] hover:bg-white/90"
                      }`}
                    >
                      {rate}x
                    </button>
                  ))}
                </div>
              </section>
            ) : null}
          {/* Inline Pipeline & Chunk Status Bar */}
          {showPipelinePanel ? (
            <section
              aria-label="Tiến độ xử lý AI và trạng thái từng chunk"
              className="glass-panel rounded-2xl overflow-hidden"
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
                                    backgroundColor: "rgba(238, 243, 255, 0.72)",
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
                <div className="px-5 py-3.5 border-t border-[var(--border-hairline)] bg-[#F3F6FF]/65 space-y-3">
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
              className="glass-panel rounded-2xl px-8 py-7"
            >
              <ErrorBoundary
                resetKey={`${session.id}:${viewMode}`}
                title="Không thể render định dạng ghi chú"
                description="Nội dung Markdown hoặc công thức toán học trong phiên này có ký tự lỗi. Bạn có thể chuyển sang xem Markdown thô hoặc chạy lại AI."
                fallback={
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[var(--accent-record)] font-medium">
                      <span>Không thể hiển thị định dạng nâng cao — đã tự chuyển về nội dung thô để không làm đơ ứng dụng.</span>
                    </div>
                    <pre className="w-full p-4 rounded-xl bg-[var(--bg-subtle)] border border-[var(--border-hairline)] overflow-x-auto">
                      <code className="font-mono-data text-[12.5px] leading-relaxed text-[var(--ink-primary)] whitespace-pre-wrap break-words">
                        {markdown_content}
                      </code>
                    </pre>
                  </div>
                }
              >
                <MarkdownRenderer content={markdown_content} mode={viewMode} />
              </ErrorBoundary>
            </section>
          ) : isRecording ? (
            <section className="glass-panel rounded-2xl px-8 py-10 text-center space-y-3">
              <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">
                Phiên này đang trong quá trình ghi âm trực tiếp
              </h2>
              <p className="text-[13px] text-[var(--ink-secondary)] max-w-md mx-auto">
                Khi bạn nhấn "Dừng & Xử lý AI" tại phòng thu, ứng dụng sẽ tự động tách đoạn bằng VAD, bóc băng và xuất biên bản Markdown tại đây.
              </p>
              <button
                type="button"
                onClick={onOpenStudio}
                className="inline-flex items-center gap-2 h-9 px-4 rounded-xl text-[13px] font-semibold text-white btn-record-coral transition-all duration-150"
              >
                <Mic className="w-4 h-4" strokeWidth={1.85} />
                Quay lại Phòng thu
              </button>
            </section>
          ) : isProcessing ? (
            <section
              aria-busy="true"
              className="glass-panel rounded-2xl px-8 py-7 space-y-5"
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
                <div className="h-4 w-2/5 rounded bg-[#D3DDF7]" />
                <div className="h-3.5 w-full rounded bg-[#E6ECFC]" />
                <div className="h-3.5 w-11/12 rounded bg-[#E6ECFC]" />
                <div className="h-3.5 w-3/4 rounded bg-[#E6ECFC]" />
              </div>
            </section>
          ) : (
            <section className="glass-panel rounded-2xl px-8 py-9 space-y-3">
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

          {/* Interactive Sticky Timeline & Table of Contents Panel */}
          {markdown_content && showOutline && tocItems.length > 0 ? (
            <aside
              aria-label="Mục lục và dòng thời gian bài giảng"
              className="w-full xl:w-[258px] shrink-0 order-first xl:order-last xl:sticky xl:top-0 glass-panel rounded-2xl overflow-hidden"
            >
              <div className="px-3.5 pt-3 pb-2.5 border-b border-white/65 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--ink-primary)]">
                    {outlineTab === "timeline" ? (
                      <Clock className="w-3.5 h-3.5 text-[var(--accent-primary)]" strokeWidth={2} />
                    ) : (
                      <ListTree className="w-3.5 h-3.5 text-[var(--accent-primary)]" strokeWidth={2} />
                    )}
                    <span>{outlineTab === "timeline" ? "Timeline bài giảng" : "Mục lục ghi chú"}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowOutline(false)}
                    aria-label="Đóng bảng mục lục"
                    className="p-1 rounded-lg text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-white/55 transition-colors duration-150"
                  >
                    <X className="w-3.5 h-3.5" strokeWidth={1.9} />
                  </button>
                </div>

                {timelineItems.length > 0 ? (
                  <div
                    role="tablist"
                    aria-label="Chuyển giữa Timeline và Mục lục"
                    className="grid grid-cols-2 gap-1 rounded-lg bg-white/40 border border-white/70 p-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={outlineTab === "timeline"}
                      onClick={() => setOutlineTab("timeline")}
                      className={`h-7 rounded-md text-[11.5px] font-semibold transition-colors duration-150 ${
                        outlineTab === "timeline"
                          ? "bg-white text-[#244DC2] shadow-xs"
                          : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      Timeline ({timelineItems.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={outlineTab === "toc"}
                      onClick={() => setOutlineTab("toc")}
                      className={`h-7 rounded-md text-[11.5px] font-semibold transition-colors duration-150 ${
                        outlineTab === "toc"
                          ? "bg-white text-[#244DC2] shadow-xs"
                          : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      Mục lục ({tocItems.length})
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="p-3 max-h-[260px] xl:max-h-[calc(100vh-220px)] overflow-y-auto">
                {outlineTab === "timeline" && timelineItems.length > 0 ? (
                  <ol className="relative pl-4 space-y-1.5 border-l-2 border-[#C4D3F6] ml-1.5">
                    {timelineItems.map((item) => {
                      const isActive = activeTocId === item.id;
                      const segDuration =
                        item.startSec !== null &&
                        item.endSec !== null &&
                        item.endSec > item.startSec
                          ? item.endSec - item.startSec
                          : null;
                      const progressPct =
                        segDuration !== null && session.duration_sec > 0
                          ? Math.min(
                              100,
                              Math.max(8, Math.round((segDuration / session.duration_sec) * 100)),
                            )
                          : null;

                      return (
                        <li key={item.id} className="relative">
                          <span
                            aria-hidden="true"
                            className={`absolute -left-[21px] top-3 w-2.5 h-2.5 rounded-full border-2 border-white transition-colors duration-150 ${
                              isActive
                                ? "bg-[#4370EA] shadow-[0_0_0_3px_rgba(67,112,234,0.22)]"
                                : "bg-[#9FB6EC]"
                            }`}
                          />
                          <button
                            type="button"
                            onClick={() => handleJumpToToc(item)}
                            className={`w-full text-left px-2.5 py-2 rounded-xl border transition-colors duration-150 space-y-1 ${
                              isActive
                                ? "bg-white/82 border-[#8AA9F5] shadow-xs"
                                : "bg-white/30 border-transparent hover:bg-white/62 hover:border-white/80"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className={`font-mono-data text-[10.5px] font-semibold px-1.5 py-0.5 rounded-md ${
                                    isActive
                                      ? "bg-[#4370EA] text-white"
                                      : "bg-[#EAF0FF] text-[#2B50B8]"
                                  }`}
                                >
                                  {item.timestampRange}
                                </span>
                                {hasAudio && item.startSec !== null ? (
                                  <span
                                    role="button"
                                    tabIndex={0}
                                    title="Nghe ghi âm từ mốc này"
                                    aria-label={`Phát ghi âm từ ${item.timestampRange}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void ensureAudioLoadedAndSeek(item.startSec);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        void ensureAudioLoadedAndSeek(item.startSec);
                                      }
                                    }}
                                    className="w-5 h-5 rounded-full bg-[#E7F7F0] border border-[#96D9BA] text-[#146845] hover:bg-[#187C53] hover:text-white inline-flex items-center justify-center transition-colors duration-150 shrink-0"
                                  >
                                    <Play className="w-2.5 h-2.5 fill-current ml-0.5" strokeWidth={2} />
                                  </span>
                                ) : null}
                              </div>
                              {segDuration !== null ? (
                                <span className="font-mono-data text-[10px] text-[var(--ink-muted)]">
                                  {Math.max(1, Math.round(segDuration / 60))}p
                                </span>
                              ) : null}
                            </div>
                            <p
                              className={`text-[12px] leading-snug line-clamp-2 ${
                                isActive
                                  ? "font-semibold text-[var(--ink-primary)]"
                                  : "font-medium text-[var(--ink-secondary)]"
                              }`}
                            >
                              {item.title}
                            </p>
                            {progressPct !== null ? (
                              <div className="h-1 w-full rounded-full bg-[#DCE6FC] overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-[#5D87F5]"
                                  style={{ width: `${progressPct}%` }}
                                />
                              </div>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                ) : (
                  <nav aria-label="Cấu trúc mục lục" className="space-y-0.5">
                    {tocItems.map((item) => {
                      const isActive = activeTocId === item.id;
                      const indentClass =
                        item.level >= 4
                          ? "pl-5"
                          : item.level === 3
                            ? "pl-3.5"
                            : "pl-2";
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => handleJumpToToc(item)}
                          className={`w-full text-left py-1.5 pr-2 ${indentClass} rounded-lg text-[12px] leading-snug transition-colors duration-150 flex items-start gap-1.5 ${
                            isActive
                              ? "bg-white/80 text-[#244DC2] font-semibold shadow-2xs"
                              : "text-[var(--ink-secondary)] hover:bg-white/55 hover:text-[var(--ink-primary)]"
                          }`}
                        >
                          {item.timestampRange ? (
                            <span className="font-mono-data text-[10px] px-1 py-0.5 rounded bg-[#EAF0FF] text-[#2B50B8] shrink-0 mt-0.5">
                              {item.timestampRange.split("–")[0]?.trim()}
                            </span>
                          ) : (
                            <span
                              aria-hidden="true"
                              className={`w-1.5 h-1.5 rounded-full shrink-0 mt-1.5 ${
                                isActive ? "bg-[#4370EA]" : "bg-[#9FB3E6]"
                              }`}
                            />
                          )}
                          <span className="line-clamp-2 min-w-0 flex-1">
                            {item.title}
                          </span>
                        </button>
                      );
                    })}
                  </nav>
                )}
              </div>
            </aside>
          ) : null}
        </div>
      </div>
    </div>
  );
}
