import type { RefObject } from "react";
import {
  AlertCircle,
  FolderOpen,
  Mic,
  Plus,
  Search,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import sidebarChibiArt from "../assets/sidebar-chibi.png";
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
      return "#FF5A71";
    case "processing":
      return "#FBBF24";
    case "completed":
      return "#34D399";
    case "failed":
      return "#FF5A71";
  }
}

function BrandWaveformIcon({ recording }: { recording: boolean }) {
  const fill = recording ? "#FF6B81" : "#89B4FF";
  return (
    <svg
      width="28"
      height="28"
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect x="3" y="11" width="2.8" height="6" rx="1.4" fill={fill} opacity="0.72" />
      <rect x="7.8" y="7" width="2.8" height="14" rx="1.4" fill={fill} opacity="0.9" />
      <rect x="12.6" y="4" width="2.8" height="20" rx="1.4" fill="#FFFFFF" />
      <rect x="17.4" y="7.5" width="2.8" height="13" rx="1.4" fill={fill} opacity="0.9" />
      <rect x="22.2" y="11" width="2.8" height="6" rx="1.4" fill={fill} opacity="0.72" />
    </svg>
  );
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

  const hasActiveFilter =
    searchQuery.trim().length > 0 || categoryFilter !== "all";

  return (
    <aside
      aria-label="Điều hướng và danh sách phiên"
      className="relative w-[274px] shrink-0 h-full flex flex-col sidebar-twilight text-[var(--rail-ink-primary)] select-none overflow-hidden"
    >
      {/* Chibi Mascot + Sakura Twilight Artwork Anchored in Lower Sidebar */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-0 flex items-end justify-center overflow-hidden"
        style={{ height: "46%" }}
      >
        <img
          src={sidebarChibiArt}
          alt=""
          draggable={false}
          className="w-full h-full object-cover object-bottom opacity-95"
        />
        <div
          className="absolute inset-x-0 bottom-0 h-20"
          style={{
            background:
              "linear-gradient(180deg, rgba(18, 23, 50, 0) 0%, rgba(16, 21, 46, 0.88) 100%)",
          }}
        />
      </div>

      {/* Top Brand, Primary CTA, Search, and Category Filter Pills */}
      <div className="relative z-10 px-3.5 pt-4 pb-3 space-y-3">
        <div className="flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandWaveformIcon recording={isRecording} />
            <span className="text-[17px] font-semibold tracking-[-0.01em] text-white truncate">
              Sổ Họp AI
            </span>
          </div>

          {isLive ? (
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono-data font-medium border"
              style={
                isRecording
                  ? {
                      backgroundColor: "rgba(235, 68, 92, 0.24)",
                      color: "#FFD2D9",
                      borderColor: "rgba(255, 130, 150, 0.45)",
                    }
                  : {
                      backgroundColor: "rgba(235, 158, 36, 0.24)",
                      color: "#FFE3B0",
                      borderColor: "rgba(251, 191, 36, 0.45)",
                    }
              }
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${isRecording ? "animate-record-dot" : ""}`}
                style={{
                  backgroundColor: isRecording ? "#FF657C" : "#FBBF24",
                }}
              />
              {formatClockCompact(recordingStatus.elapsed_secs)}
            </span>
          ) : null}
        </div>

        <button
          type="button"
          onClick={onSelectStudio}
          aria-current={activeView === "studio" ? "page" : undefined}
          className={`w-full h-10 px-3.5 rounded-xl text-[13.5px] font-semibold text-white flex items-center justify-center gap-2 transition-all duration-150 active:scale-[0.99] ${
            isRecording ? "btn-record-coral" : "btn-periwinkle"
          }`}
        >
          {isLive ? (
            <>
              <Mic className="w-4 h-4" strokeWidth={2} />
              <span>
                {isRecording ? "Đang ghi · Mở phòng thu" : "Tạm dừng · Mở phòng thu"}
              </span>
            </>
          ) : (
            <>
              <Plus className="w-4 h-4" strokeWidth={2.25} />
              <span>Ghi âm mới</span>
            </>
          )}
        </button>

        {/* FTS5 Live Search Pill */}
        <div className="relative">
          <Search
            className="w-3.5 h-3.5 text-[#9BB0E3] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            strokeWidth={1.9}
          />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder='Tìm không dấu (vd: "du an")...'
            aria-label="Tìm kiếm ghi chú tiếng Việt không dấu"
            className="w-full h-9 pl-8.5 pr-12 rounded-xl bg-[#192145]/80 border border-[#6E89CC]/35 text-[12.5px] text-white placeholder:!text-[#9EB0DF] hover:border-[#8CA8EC]/55 focus:border-[#89B0FF] transition-colors duration-150"
          />
          {searchQuery.length > 0 ? (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              aria-label="Xóa từ khóa tìm kiếm"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-[#B8C7EE] hover:text-white hover:bg-white/10 transition-colors duration-150"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.9} />
            </button>
          ) : (
            <kbd className="absolute right-2 top-1/2 -translate-y-1/2 font-mono-data text-[10px] text-[#C6D3F5] px-1.5 py-0.5 rounded-md border border-[#7E99DB]/35 bg-[#232F60]/80 pointer-events-none">
              Ctrl K
            </kbd>
          )}
        </div>

        {/* Category Filter Pills */}
        <div
          role="tablist"
          aria-label="Lọc theo phân loại"
          className="flex items-center justify-between gap-1"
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
                className={`h-7 px-2 rounded-full text-[11px] font-medium whitespace-nowrap transition-colors duration-150 border ${
                  active
                    ? "bg-[#EFF3FF] text-[#172250] border-white font-semibold shadow-sm"
                    : "bg-[#1B244B]/70 text-[#CFD9F6] border-[#6B85C7]/30 hover:bg-[#243061]/85 hover:text-white"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Session List / Translucent Empty Card */}
      <div className="relative z-10 flex-1 overflow-y-auto rail-scroll px-3 pt-1 pb-3 space-y-1.5">
        {loading && sessions.length === 0 ? (
          <div
            className="space-y-2 py-1"
            aria-busy="true"
            aria-label="Đang tải danh sách phiên"
          >
            {[0, 1, 2].map((item) => (
              <div
                key={item}
                className="rounded-xl p-3 sidebar-glass-card space-y-2 animate-skeleton"
              >
                <div className="h-3.5 w-4/5 rounded bg-white/15" />
                <div className="h-2.5 w-1/2 rounded bg-white/10" />
              </div>
            ))}
          </div>
        ) : sessions.length === 0 ? (
          <div className="mt-1 rounded-2xl sidebar-glass-card px-4 py-6 text-center space-y-2.5">
            <div className="mx-auto w-12 h-12 rounded-2xl bg-[#32498D]/45 border border-[#8EB0FF]/35 flex items-center justify-center relative">
              <FolderOpen
                className="w-6 h-6 text-[#9BC0FF]"
                strokeWidth={1.6}
              />
              <Sparkles
                className="w-3.5 h-3.5 text-[#D4E4FF] absolute -top-1 -right-1"
                strokeWidth={2}
              />
            </div>
            <p className="text-[13.5px] font-semibold text-white">
              {hasActiveFilter
                ? "Không tìm thấy ghi chú khớp"
                : "Chưa có phiên ghi âm nào"}
            </p>
            <p className="text-[12px] text-[#C2CEF0] leading-relaxed">
              {hasActiveFilter
                ? "Hỗ trợ tìm FTS5 tiếng Việt không dấu theo tiêu đề lẫn nội dung transcript."
                : 'Nhấn "Ghi âm mới" để thu cuộc họp hoặc nhập sẵn một file bài giảng.'}
            </p>
            {hasActiveFilter ? (
              <button
                type="button"
                onClick={() => {
                  onSearchChange("");
                  onCategoryFilterChange("all");
                }}
                className="mt-1 inline-flex items-center gap-1 px-3 py-1 rounded-full border border-[#8AA7F0]/45 bg-[#2A3973]/80 text-[12px] font-medium text-white hover:bg-[#35488F] transition-colors duration-150"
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
                className={`w-full text-left px-3 py-2.5 rounded-xl border transition-all duration-150 backdrop-blur-md ${
                  isSelected
                    ? "bg-[#273774]/92 border-[#8AB0FF]/80 shadow-md"
                    : "bg-[#151D40]/76 border-[#6D86C7]/24 hover:bg-[#1E2A59]/86 hover:border-[#85A3EB]/45"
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
                        ? "font-semibold text-white"
                        : "font-medium text-[#EEF3FF]"
                    }`}
                  >
                    {session.title || "Phiên chưa đặt tên"}
                  </span>
                </div>

                <div className="mt-1.5 pl-4 flex items-center justify-between gap-1.5 text-[11px] text-[#B8C6EC]">
                  <div className="flex items-center gap-1.5 min-w-0 truncate tabular-nums-ui">
                    <span className="truncate">
                      {formatShortDate(session.created_at)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-data shrink-0">
                      {formatDurationBadge(session.duration_sec)}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {hasFailedChunks ? (
                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums-ui border border-[#FF8EA0]/45 bg-[#DF3A52]/25 text-[#FFD2DA]">
                        <AlertCircle className="w-2.5 h-2.5" strokeWidth={2} />
                        {session.failed_chunks} lỗi
                      </span>
                    ) : isProcessing && session.total_chunks > 0 ? (
                      <span className="px-1.5 py-0.5 rounded-full text-[10.5px] font-mono-data border border-[#FBBF24]/45 bg-[#F59E0B]/22 text-[#FDE68A]">
                        {session.completed_chunks}/{session.total_chunks}
                      </span>
                    ) : (
                      <span className="text-[10.5px] text-[#9FB0DC]">
                        {CATEGORY_SHORT_LABEL[session.category] ??
                          session.category}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Bottom Frosted Settings & API Pill */}
      <div className="relative z-10 p-3 pt-2">
        <button
          type="button"
          onClick={onSelectSettings}
          className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-[12.5px] backdrop-blur-md transition-all duration-150 ${
            activeView === "settings"
              ? "bg-[#293A78]/92 border-[#8EB2FF]/80 text-white font-semibold shadow-md"
              : "bg-[#151D3E]/85 border-[#7A96DA]/30 text-[#EFF4FF] hover:bg-[#1E2A57]/90 hover:border-[#93B0F2]/55"
          }`}
        >
          <span className="flex items-center gap-2 min-w-0">
            <Settings
              className="w-4 h-4 shrink-0 text-[#B8CAFA]"
              strokeWidth={1.8}
            />
            <span className="truncate font-medium">Cài đặt & API</span>
          </span>

          <span
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
            style={
              apiKeyStatus.configured
                ? {
                    backgroundColor: "rgba(52, 211, 153, 0.16)",
                    color: "#7BF0C3",
                  }
                : {
                    backgroundColor: "rgba(251, 191, 36, 0.18)",
                    color: "#FDE08D",
                  }
            }
          >
            <span
              className="w-1.5 h-1.5 rounded-full"
              style={{
                backgroundColor: apiKeyStatus.configured
                  ? "#34D399"
                  : "#FBBF24",
              }}
            />
            {apiKeyStatus.configured ? "Sẵn sàng" : "Chưa có key"}
          </span>
        </button>
      </div>
    </aside>
  );
}
