import type { RefObject } from "react";
import {
  AlertCircle,
  BookOpen,
  Mic,
  Plus,
  Search,
  Settings,
  X,
} from "lucide-react";
import type {
  ApiKeyStatus,
  RecordingStatusEvent,
  SessionCategory,
  SessionRecord,
} from "../types";

export type CategoryFilter = "all" | SessionCategory;

interface SidebarProps {
  sessions: SessionRecord[];
  loading: boolean;
  activeView: "studio" | "session" | "settings";
  selectedSessionId: string | null;
  searchQuery: string;
  categoryFilter: CategoryFilter;
  recordingStatus: RecordingStatusEvent;
  apiKeyStatus: ApiKeyStatus;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSearchChange: (value: string) => void;
  onCategoryFilterChange: (category: CategoryFilter) => void;
  onSelectStudio: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectSettings: () => void;
}

const CATEGORY_TABS: { id: CategoryFilter; label: string }[] = [
  { id: "all", label: "Tất cả" },
  { id: "meeting", label: "Họp" },
  { id: "lecture", label: "Bài giảng" },
  { id: "interview", label: "Phỏng vấn" },
];

const CATEGORY_SHORT_LABEL: Record<SessionCategory, string> = {
  meeting: "Họp",
  lecture: "Bài giảng",
  interview: "Phỏng vấn",
};

function formatClockCompact(secs: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatDurationBadge(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  if (safe < 60) {
    return `${safe}s`;
  }
  const mins = Math.floor(safe / 60);
  if (mins < 60) {
    return `${mins}p`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}g${remMins}p` : `${hours}g`;
}

function formatShortDate(raw: string): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.trim();
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  const iso = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const parsed = new Date(hasZone ? iso : `${iso}Z`);
  if (Number.isNaN(parsed.getTime())) {
    return raw.slice(0, 16);
  }
  const day = String(parsed.getDate()).padStart(2, "0");
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  return `${day}/${month} ${hh}:${mm}`;
}

function statusDotColor(status: SessionRecord["status"]): string {
  switch (status) {
    case "recording":
      return "var(--accent-record)";
    case "processing":
      return "var(--accent-warn)";
    case "completed":
      return "var(--accent-success)";
    case "failed":
      return "var(--accent-record)";
  }
}

export function Sidebar({
  sessions,
  loading,
  activeView,
  selectedSessionId,
  searchQuery,
  categoryFilter,
  recordingStatus,
  apiKeyStatus,
  searchInputRef,
  onSearchChange,
  onCategoryFilterChange,
  onSelectStudio,
  onSelectSession,
  onSelectSettings,
}: SidebarProps) {
  const isRecording = recordingStatus.state === "recording";
  const isPaused = recordingStatus.state === "paused";
  const isLive = isRecording || isPaused;

  const hasActiveFilter = searchQuery.trim().length > 0 || categoryFilter !== "all";

  return (
    <aside
      aria-label="Điều hướng và danh sách phiên"
      className="w-[268px] shrink-0 h-full flex flex-col bg-[var(--bg-rail)] border-r border-[var(--border-hairline)] select-none"
    >
      {/* Header & Primary Action */}
      <div className="px-3.5 pt-4 pb-3 border-b border-[var(--border-hairline)] space-y-3">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="w-7 h-7 rounded-md flex items-center justify-center shrink-0 border"
              style={{
                backgroundColor: isRecording
                  ? "var(--accent-record-tint)"
                  : "var(--bg-surface)",
                borderColor: isRecording
                  ? "var(--accent-record-border)"
                  : "var(--border-hairline)",
              }}
            >
              <BookOpen
                className="w-4 h-4"
                strokeWidth={1.75}
                style={{
                  color: isRecording
                    ? "var(--accent-record)"
                    : "var(--accent-primary)",
                }}
              />
            </span>
            <span className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)] truncate">
              Sổ Họp AI
            </span>
          </div>

          {isLive ? (
            <span
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-mono-data font-medium border"
              style={
                isRecording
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
                className={`w-1.5 h-1.5 rounded-full ${isRecording ? "animate-record-dot" : ""}`}
                style={{
                  backgroundColor: isRecording
                    ? "var(--accent-record)"
                    : "var(--accent-warn)",
                }}
              />
              {formatClockCompact(recordingStatus.elapsed_secs)}
            </span>
          ) : null}
        </div>

        <button
          type="button"
          onClick={onSelectStudio}
          className={`w-full h-9 px-3 rounded-md text-[13px] font-medium text-white flex items-center justify-center gap-2 transition-colors duration-150 ${
            isRecording
              ? "bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] active:opacity-95"
              : "bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] active:opacity-95"
          }`}
          aria-current={activeView === "studio" ? "page" : undefined}
        >
          {isLive ? (
            <>
              <Mic className="w-4 h-4" strokeWidth={1.75} />
              <span>{isRecording ? "Đang ghi âm · Mở phòng thu" : "Đang tạm dừng · Mở phòng thu"}</span>
            </>
          ) : (
            <>
              <Plus className="w-4 h-4" strokeWidth={2} />
              <span>Ghi âm mới</span>
            </>
          )}
        </button>

        {/* FTS5 Live Search */}
        <div className="relative">
          <Search
            className="w-3.5 h-3.5 text-[var(--ink-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            strokeWidth={1.75}
          />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder='Tìm không dấu (vd: "du an")...'
            aria-label="Tìm kiếm ghi chú tiếng Việt không dấu"
            className="w-full h-8 pl-8 pr-7 rounded-md bg-[var(--bg-surface)] border border-[var(--border-hairline)] text-[12.5px] text-[var(--ink-primary)] hover:border-[var(--border-strong)] focus:border-[var(--accent-primary)] transition-colors duration-150"
          />
          {searchQuery.length > 0 ? (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              aria-label="Xóa từ khóa tìm kiếm"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] transition-colors duration-150"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.75} />
            </button>
          ) : (
            <kbd className="hidden sm:inline-block absolute right-2 top-1/2 -translate-y-1/2 font-mono-data text-[10px] text-[var(--ink-muted)] px-1 py-0.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-canvas)] pointer-events-none">
              Ctrl K
            </kbd>
          )}
        </div>

        {/* Category Filter Tabs */}
        <div
          role="tablist"
          aria-label="Lọc theo phân loại"
          className="grid grid-cols-4 gap-0.5 p-0.5 rounded-md bg-[#E6E2DA]"
        >
          {CATEGORY_TABS.map((tab) => {
            const active = categoryFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onCategoryFilterChange(tab.id)}
                className={`py-1 px-1 rounded-[5px] text-[11.5px] font-medium truncate transition-colors duration-150 ${
                  active
                    ? "bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs"
                    : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Session List */}
      <div className="flex-1 overflow-y-auto px-2 py-2 space-y-1">
        {loading && sessions.length === 0 ? (
          <div className="space-y-1.5 px-1 py-1" aria-busy="true" aria-label="Đang tải danh sách phiên">
            {[0, 1, 2, 3].map((item) => (
              <div
                key={item}
                className="rounded-md p-2.5 bg-[var(--bg-surface)]/70 border border-[var(--border-hairline)] space-y-2 animate-skeleton"
              >
                <div className="h-3.5 w-4/5 rounded bg-[#DFDCD4]" />
                <div className="h-2.5 w-1/2 rounded bg-[#E8E4DC]" />
              </div>
            ))}
          </div>
        ) : sessions.length === 0 ? (
          <div className="px-3 py-8 text-center space-y-2">
            <p className="text-[13px] font-medium text-[var(--ink-primary)]">
              {hasActiveFilter ? "Không tìm thấy ghi chú khớp" : "Chưa có phiên ghi âm nào"}
            </p>
            <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
              {hasActiveFilter
                ? "Hỗ trợ tìm FTS5 tiếng Việt không dấu theo tiêu đề lẫn nội dung transcript."
                : "Nhấn \"Ghi âm mới\" để thu cuộc họp hoặc nhập sẵn một file bài giảng."}
            </p>
            {hasActiveFilter ? (
              <button
                type="button"
                onClick={() => {
                  onSearchChange("");
                  onCategoryFilterChange("all");
                }}
                className="mt-1 inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] transition-colors duration-150"
              >
                Xóa bộ lọc
              </button>
            ) : null}
          </div>
        ) : (
          sessions.map((session) => {
            const isSelected =
              activeView === "session" && selectedSessionId === session.id;
            const hasFailedChunks = session.failed_chunks > 0;
            const isProcessing = session.status === "processing";

            return (
              <button
                key={session.id}
                type="button"
                onClick={() => onSelectSession(session.id)}
                className={`w-full text-left px-2.5 py-2 rounded-md border transition-colors duration-150 ${
                  isSelected
                    ? "bg-[var(--bg-surface)] border-[var(--border-strong)] shadow-2xs"
                    : "bg-transparent border-transparent hover:bg-[#E7E3DB]"
                }`}
              >
                <div className="flex items-start gap-2">
                  <span
                    className={`mt-[6px] w-2 h-2 rounded-full shrink-0 ${
                      session.status === "recording" ? "animate-record-dot" : ""
                    }`}
                    style={{ backgroundColor: statusDotColor(session.status) }}
                    title={session.status}
                  />
                  <span
                    className={`text-[13px] leading-snug line-clamp-2 flex-1 min-w-0 ${
                      isSelected
                        ? "font-semibold text-[var(--ink-primary)]"
                        : "font-medium text-[var(--ink-primary)]"
                    }`}
                  >
                    {session.title || "Phiên chưa đặt tên"}
                  </span>
                </div>

                <div className="mt-1.5 pl-4 flex items-center justify-between gap-1.5 text-[11px] text-[var(--ink-secondary)]">
                  <div className="flex items-center gap-1.5 min-w-0 truncate tabular-nums-ui">
                    <span className="truncate">{formatShortDate(session.created_at)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-data shrink-0">
                      {formatDurationBadge(session.duration_sec)}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {hasFailedChunks ? (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10.5px] font-medium tabular-nums-ui border"
                        style={{
                          backgroundColor: "var(--accent-record-tint)",
                          color: "var(--accent-record)",
                          borderColor: "var(--accent-record-border)",
                        }}
                      >
                        <AlertCircle className="w-2.5 h-2.5" strokeWidth={2} />
                        {session.failed_chunks} lỗi
                      </span>
                    ) : isProcessing && session.total_chunks > 0 ? (
                      <span
                        className="px-1.5 py-0.5 rounded text-[10.5px] font-mono-data border"
                        style={{
                          backgroundColor: "var(--accent-warn-tint)",
                          color: "var(--accent-warn)",
                          borderColor: "var(--accent-warn-border)",
                        }}
                      >
                        {session.completed_chunks}/{session.total_chunks}
                      </span>
                    ) : (
                      <span className="text-[10.5px] text-[var(--ink-muted)]">
                        {CATEGORY_SHORT_LABEL[session.category] ?? session.category}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Bottom Settings & API Status */}
      <div className="p-2.5 border-t border-[var(--border-hairline)]">
        <button
          type="button"
          onClick={onSelectSettings}
          className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-md border text-[12.5px] transition-colors duration-150 ${
            activeView === "settings"
              ? "bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--ink-primary)] font-medium"
              : "bg-transparent border-transparent text-[var(--ink-primary)] hover:bg-[#E7E3DB]"
          }`}
        >
          <span className="flex items-center gap-2 min-w-0">
            <Settings
              className="w-4 h-4 shrink-0 text-[var(--ink-secondary)]"
              strokeWidth={1.75}
            />
            <span className="truncate">Cài đặt & API</span>
          </span>

          <span
            className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded text-[11px] font-medium shrink-0"
            style={
              apiKeyStatus.configured
                ? {
                    backgroundColor: "var(--accent-success-tint)",
                    color: "var(--accent-success)",
                  }
                : {
                    backgroundColor: "var(--accent-warn-tint)",
                    color: "var(--accent-warn)",
                  }
            }
          >
            <span
              className="w-1.5 h-1.5 rounded-full"
              style={{
                backgroundColor: apiKeyStatus.configured
                  ? "var(--accent-success)"
                  : "var(--accent-warn)",
              }}
            />
            {apiKeyStatus.configured ? "Sẵn sàng" : "Chưa có key"}
          </span>
        </button>
      </div>
    </aside>
  );
}
