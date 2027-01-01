import { useEffect, useMemo, useState, type RefObject } from "react";
import {
  AlertCircle,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Mic,
  Pencil,
  Plus,
  Search,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import sidebarChibiArt from "../assets/sidebar-chibi.webp";
import type {
  ApiKeyStatus,
  FolderRecord,
  RecordingStatusEvent,
  SessionCategory,
  SessionRecord,
} from "../types";

export type CategoryFilter = "all" | SessionCategory;
export type GroupMode = "folder" | "date" | "category";

interface SidebarProps {
  sessions: SessionRecord[];
  folders: FolderRecord[];
  customSidebarUrl?: string | null;
  loading: boolean;
  deleting: boolean;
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
  onDeleteSession: (sessionId: string) => Promise<void>;
  onDeleteSessionsBulk: (sessionIds: string[]) => Promise<void>;
  onCreateFolder: (name: string) => Promise<void>;
  onRenameFolder: (folderId: string, name: string) => Promise<void>;
  onDeleteFolder: (folderId: string) => Promise<void>;
  onMoveSessionsToFolder: (
    sessionIds: string[],
    folderId: string | null,
  ) => Promise<void>;
}

const CATEGORY_TABS: { id: CategoryFilter; label: string }[] = [
  { id: "all", label: "Tất cả" },
  { id: "meeting", label: "Họp" },
  { id: "lecture", label: "Bài giảng" },
  { id: "interview", label: "Phỏng vấn" },
];

const GROUP_MODES: { id: GroupMode; label: string }[] = [
  { id: "folder", label: "Nhóm" },
  { id: "date", label: "Ngày" },
  { id: "category", label: "Loại" },
];

const CATEGORY_SHORT_LABEL: Record<SessionCategory, string> = {
  meeting: "Họp",
  lecture: "Bài giảng",
  interview: "Phỏng vấn",
};

const CATEGORY_FULL_LABEL: Record<SessionCategory, string> = {
  meeting: "Họp kỹ thuật",
  lecture: "Bài giảng",
  interview: "Phỏng vấn",
};

const GROUP_MODE_STORAGE_KEY = "sohopai.sidebar.groupMode";

function loadInitialGroupMode(): GroupMode {
  try {
    const raw = window.localStorage.getItem(GROUP_MODE_STORAGE_KEY);
    if (raw === "folder" || raw === "date" || raw === "category") {
      return raw;
    }
  } catch {
    // Ignore storage issues
  }
  return "folder";
}

function parseSessionDate(raw: string): Date | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  const iso = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const parsed = new Date(hasZone ? iso : `${iso}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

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
  const parsed = parseSessionDate(raw);
  if (!parsed) {
    return raw.slice(0, 16);
  }
  const day = String(parsed.getDate()).padStart(2, "0");
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  return `${day}/${month} ${hh}:${mm}`;
}

function dateBucket(raw: string): { key: string; label: string; order: number } {
  const parsed = parseSessionDate(raw);
  if (!parsed) {
    return { key: "date:older", label: "Cũ hơn", order: 4 };
  }
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const targetDay = new Date(
    parsed.getFullYear(),
    parsed.getMonth(),
    parsed.getDate(),
  ).getTime();
  const diffDays = Math.floor((startOfToday - targetDay) / 86_400_000);

  if (diffDays <= 0) {
    return { key: "date:today", label: "Hôm nay", order: 0 };
  }
  if (diffDays === 1) {
    return { key: "date:yesterday", label: "Hôm qua", order: 1 };
  }
  if (diffDays <= 7) {
    return { key: "date:week", label: "7 ngày qua", order: 2 };
  }
  if (
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth()
  ) {
    return { key: "date:month", label: "Tháng này", order: 3 };
  }
  return { key: "date:older", label: "Cũ hơn", order: 4 };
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
  const fill = recording ? "#FF7088" : "#8AB4FF";
  return (
    <svg
      width="30"
      height="30"
      viewBox="0 0 30 30"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <circle cx="15" cy="15" r="13" fill={recording ? "#FF4D6A" : "#5D8BFF"} opacity="0.16" />
      <rect x="3.5" y="12" width="2.8" height="6" rx="1.4" fill={fill} opacity="0.78" />
      <rect x="8.3" y="7.5" width="2.8" height="15" rx="1.4" fill={fill} opacity="0.94" />
      <rect x="13.6" y="4.5" width="2.8" height="21" rx="1.4" fill="#FFFFFF" />
      <rect x="18.9" y="8" width="2.8" height="14" rx="1.4" fill={fill} opacity="0.94" />
      <rect x="23.7" y="12" width="2.8" height="6" rx="1.4" fill={fill} opacity="0.78" />
    </svg>
  );
}

interface SessionGroup {
  key: string;
  label: string;
  items: SessionRecord[];
  folder?: FolderRecord;
  isUngrouped?: boolean;
}

export function Sidebar({
  sessions,
  folders,
  customSidebarUrl = null,
  loading,
  deleting,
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
  onDeleteSession,
  onDeleteSessionsBulk,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveSessionsToFolder,
}: SidebarProps) {
  const [groupMode, setGroupMode] = useState<GroupMode>(loadInitialGroupMode);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // Multi-select bulk management state
  const [selectMode, setSelectMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [bulkMoveTarget, setBulkMoveTarget] = useState<string>("");

  // Per-row quick delete confirm state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Custom folder create / rename / delete state
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [savingFolder, setSavingFolder] = useState(false);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState("");
  const [confirmDeleteFolderId, setConfirmDeleteFolderId] = useState<string | null>(
    null,
  );

  const isRecording = recordingStatus.state === "recording";
  const isPaused = recordingStatus.state === "paused";
  const isLive = isRecording || isPaused;

  const hasActiveFilter =
    searchQuery.trim().length > 0 || categoryFilter !== "all";

  useEffect(() => {
    try {
      window.localStorage.setItem(GROUP_MODE_STORAGE_KEY, groupMode);
    } catch {
      // Ignore storage issues
    }
  }, [groupMode]);

  // Drop stale checked IDs when sessions change
  useEffect(() => {
    if (checkedIds.size === 0) {
      return;
    }
    const valid = new Set(sessions.map((s) => s.id));
    let changed = false;
    const next = new Set<string>();
    for (const id of checkedIds) {
      if (valid.has(id)) {
        next.add(id);
      } else {
        changed = true;
      }
    }
    if (changed) {
      setCheckedIds(next);
    }
  }, [sessions, checkedIds]);

  const selectableSessions = useMemo(
    () => sessions.filter((s) => s.status !== "recording" && s.status !== "processing"),
    [sessions],
  );

  const allSelected =
    selectableSessions.length > 0 &&
    selectableSessions.every((s) => checkedIds.has(s.id));

  const groups = useMemo<SessionGroup[]>(() => {
    if (groupMode === "folder") {
      const folderMap = new Map<string, SessionRecord[]>();
      for (const f of folders) {
        folderMap.set(f.id, []);
      }
      const ungrouped: SessionRecord[] = [];
      for (const s of sessions) {
        if (s.folder_id && folderMap.has(s.folder_id)) {
          folderMap.get(s.folder_id)!.push(s);
        } else {
          ungrouped.push(s);
        }
      }

      const list: SessionGroup[] = [];
      for (const f of folders) {
        const items = folderMap.get(f.id) ?? [];
        // Hide empty folders only when actively searching
        if (hasActiveFilter && items.length === 0) {
          continue;
        }
        list.push({
          key: `folder:${f.id}`,
          label: f.name,
          items,
          folder: f,
        });
      }
      if (ungrouped.length > 0 || list.length === 0) {
        list.push({
          key: "folder:ungrouped",
          label: "Chưa phân nhóm",
          items: ungrouped,
          isUngrouped: true,
        });
      }
      return list;
    }

    if (groupMode === "date") {
      const buckets = new Map<
        string,
        { label: string; order: number; items: SessionRecord[] }
      >();
      for (const s of sessions) {
        const b = dateBucket(s.created_at);
        const existing = buckets.get(b.key);
        if (existing) {
          existing.items.push(s);
        } else {
          buckets.set(b.key, { label: b.label, order: b.order, items: [s] });
        }
      }
      return Array.from(buckets.entries())
        .sort((a, b) => a[1].order - b[1].order)
        .map(([key, val]) => ({ key, label: val.label, items: val.items }));
    }

    // groupMode === "category"
    const order: SessionCategory[] = ["meeting", "lecture", "interview"];
    return order
      .map((cat) => ({
        key: `cat:${cat}`,
        label: CATEGORY_FULL_LABEL[cat],
        items: sessions.filter((s) => s.category === cat),
      }))
      .filter((g) => g.items.length > 0);
  }, [folders, groupMode, hasActiveFilter, sessions]);

  const toggleGroupCollapse = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setCheckedIds(new Set());
    setConfirmBulkDelete(false);
    setBulkMoveTarget("");
  };

  const toggleChecked = (id: string) => {
    setConfirmBulkDelete(false);
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    setConfirmBulkDelete(false);
    if (allSelected) {
      setCheckedIds(new Set());
    } else {
      setCheckedIds(new Set(selectableSessions.map((s) => s.id)));
    }
  };

  const handleConfirmBulkDelete = async () => {
    const ids = Array.from(checkedIds);
    if (ids.length === 0) {
      return;
    }
    await onDeleteSessionsBulk(ids);
    exitSelectMode();
  };

  const handleBulkMove = async (targetValue: string) => {
    if (!targetValue || checkedIds.size === 0) {
      return;
    }
    const folderId = targetValue === "__none__" ? null : targetValue;
    await onMoveSessionsToFolder(Array.from(checkedIds), folderId);
    setBulkMoveTarget("");
    exitSelectMode();
  };

  const handleCreateFolderSubmit = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      return;
    }
    setSavingFolder(true);
    try {
      await onCreateFolder(trimmed);
      setNewFolderName("");
      setCreatingFolder(false);
      setGroupMode("folder");
    } finally {
      setSavingFolder(false);
    }
  };

  const handleRenameFolderSubmit = async (folderId: string) => {
    const trimmed = editingFolderName.trim();
    if (!trimmed) {
      return;
    }
    setSavingFolder(true);
    try {
      await onRenameFolder(folderId, trimmed);
      setEditingFolderId(null);
      setEditingFolderName("");
    } finally {
      setSavingFolder(false);
    }
  };

  const renderSessionRow = (session: SessionRecord) => {
    const isSelected =
      activeView === "session" && selectedSessionId === session.id;
    const isChecked = checkedIds.has(session.id);
    const hasFailedChunks = session.failed_chunks > 0;
    const isProcessing = session.status === "processing";
    const isActiveRec = session.status === "recording";
    const isLocked = isActiveRec || isProcessing;
    const showingConfirm = confirmDeleteId === session.id && !selectMode;

    if (showingConfirm) {
      return (
        <div
          key={session.id}
          className="px-3 py-2.5 rounded-xl border border-[#FF8EA0]/60 bg-[#3B1D36]/95 space-y-2"
        >
          <p className="text-[11.5px] font-medium text-[#FFD9DF] leading-snug line-clamp-2">
            Xóa "{session.title || "Phiên này"}"? (file .md đã xuất vẫn giữ)
          </p>
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={deleting}
              onClick={() => setConfirmDeleteId(null)}
              className="h-6 px-2 rounded-md border border-[#7E99DB]/40 bg-[#1B244B] text-[11px] text-[#DCE6FF] hover:bg-[#273468] transition-colors duration-150"
            >
              Hủy
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => {
                setConfirmDeleteId(null);
                void onDeleteSession(session.id);
              }}
              className="h-6 px-2.5 rounded-md bg-[#DF3A52] hover:bg-[#C52B42] text-[11px] font-semibold text-white transition-colors duration-150 disabled:opacity-60"
            >
              Xóa
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        key={session.id}
        className={`group relative rounded-xl border transition-colors duration-150 ${
          selectMode && isChecked
            ? "bg-[#2C3F86]/82 border-[#8AB0FF]/90"
            : isSelected
              ? "bg-[#273774]/82 border-[#8AB0FF]/80 shadow-md"
              : "bg-[#151D40]/62 border-[#6D86C7]/28 hover:bg-[#1E2A59]/78 hover:border-[#85A3EB]/48"
        }`}
      >
        <button
          type="button"
          onClick={() => {
            if (selectMode) {
              if (!isLocked) {
                toggleChecked(session.id);
              }
            } else {
              onSelectSession(session.id);
            }
          }}
          className={`w-full text-left px-3 py-2.5 ${
            !selectMode && !isLocked ? "pr-8" : ""
          }`}
        >
          <div className="flex items-start gap-2">
            {selectMode ? (
              <span className="mt-[2px] shrink-0 text-[#9BC0FF]">
                {isLocked ? (
                  <Square className="w-3.5 h-3.5 opacity-30" strokeWidth={1.75} />
                ) : isChecked ? (
                  <CheckSquare className="w-3.5 h-3.5 text-[#7FB0FF]" strokeWidth={2} />
                ) : (
                  <Square className="w-3.5 h-3.5 text-[#8FA4DA]" strokeWidth={1.75} />
                )}
              </span>
            ) : (
              <span
                className={`mt-[6px] w-2 h-2 rounded-full shrink-0 ${
                  isActiveRec ? "animate-record-dot" : ""
                }`}
                style={{ backgroundColor: statusDotColor(session.status) }}
                title={session.status}
              />
            )}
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
              <span className="truncate">{formatShortDate(session.created_at)}</span>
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
                  {CATEGORY_SHORT_LABEL[session.category] ?? session.category}
                </span>
              )}
            </div>
          </div>
        </button>

        {!selectMode && !isLocked ? (
          <button
            type="button"
            title="Xóa phiên này"
            aria-label={`Xóa phiên ${session.title || ""}`}
            onClick={(e) => {
              e.stopPropagation();
              setConfirmDeleteId(session.id);
            }}
            className="absolute top-2 right-1.5 p-1 rounded-lg text-[#9EB0DF] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-[#FFD2DA] hover:bg-[#DF3A52]/35 transition-colors duration-150"
          >
            <Trash2 className="w-3.5 h-3.5" strokeWidth={1.8} />
          </button>
        ) : null}
      </div>
    );
  };

  const renderGroupHeader = (group: SessionGroup) => {
    const isCollapsed = !!collapsedGroups[group.key];
    const folder = group.folder;

    if (folder && confirmDeleteFolderId === folder.id) {
      return (
        <div className="px-2.5 py-1.5 rounded-lg border border-[#FF8EA0]/50 bg-[#3B1D36]/90 flex items-center justify-between gap-2 text-[11px]">
          <span className="text-[#FFD9DF] truncate">Gỡ nhóm? File vẫn giữ</span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmDeleteFolderId(null)}
              className="px-1.5 py-0.5 rounded bg-[#1B244B] text-[#DCE6FF] hover:bg-[#273468]"
            >
              Hủy
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmDeleteFolderId(null);
                void onDeleteFolder(folder.id);
              }}
              className="px-1.5 py-0.5 rounded bg-[#DF3A52] text-white font-semibold hover:bg-[#C52B42]"
            >
              Gỡ
            </button>
          </div>
        </div>
      );
    }

    if (folder && editingFolderId === folder.id) {
      return (
        <div className="flex items-center gap-1 px-1 py-0.5">
          <input
            type="text"
            autoFocus
            value={editingFolderName}
            disabled={savingFolder}
            onChange={(e) => setEditingFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void handleRenameFolderSubmit(folder.id);
              } else if (e.key === "Escape") {
                setEditingFolderId(null);
                setEditingFolderName("");
              }
            }}
            aria-label="Sửa tên nhóm"
            className="flex-1 min-w-0 h-7 px-2 rounded-md bg-[#121834] border border-[#8AB0FF] text-[12px] text-white focus:outline-none"
          />
          <button
            type="button"
            disabled={savingFolder || !editingFolderName.trim()}
            onClick={() => void handleRenameFolderSubmit(folder.id)}
            aria-label="Lưu tên nhóm"
            className="p-1 rounded bg-[#4370EA] text-white hover:bg-[#335ED6] disabled:opacity-45"
          >
            <Check className="w-3.5 h-3.5" strokeWidth={2} />
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingFolderId(null);
              setEditingFolderName("");
            }}
            aria-label="Hủy sửa tên nhóm"
            className="p-1 rounded text-[#B8C6EC] hover:bg-white/10"
          >
            <X className="w-3.5 h-3.5" strokeWidth={2} />
          </button>
        </div>
      );
    }

    return (
      <div className="group/hdr flex items-center justify-between gap-1 px-1.5 py-1 rounded-lg hover:bg-white/8 transition-colors duration-150">
        <button
          type="button"
          onClick={() => toggleGroupCollapse(group.key)}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
        >
          {isCollapsed ? (
            <ChevronRight className="w-3.5 h-3.5 text-[#9EB0DF] shrink-0" strokeWidth={2} />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-[#9EB0DF] shrink-0" strokeWidth={2} />
          )}
          {groupMode === "folder" ? (
            <Folder
              className={`w-3.5 h-3.5 shrink-0 ${
                group.isUngrouped ? "text-[#8E9DC8]" : "text-[#89B4FF]"
              }`}
              strokeWidth={1.85}
            />
          ) : null}
          <span className="text-[11.5px] font-semibold text-[#DCE6FF] truncate">
            {group.label}
          </span>
          <span className="text-[10.5px] font-mono-data text-[#9FB0DC] shrink-0">
            ({group.items.length})
          </span>
        </button>

        {folder && !selectMode ? (
          <div className="flex items-center gap-0.5 opacity-0 group-hover/hdr:opacity-100 focus-within:opacity-100 shrink-0">
            <button
              type="button"
              title="Đổi tên nhóm"
              aria-label={`Đổi tên nhóm ${folder.name}`}
              onClick={() => {
                setEditingFolderId(folder.id);
                setEditingFolderName(folder.name);
              }}
              className="p-1 rounded text-[#A8B9E8] hover:text-white hover:bg-white/12"
            >
              <Pencil className="w-3 h-3" strokeWidth={1.85} />
            </button>
            <button
              type="button"
              title="Gỡ nhóm (không xóa file)"
              aria-label={`Gỡ nhóm ${folder.name}`}
              onClick={() => setConfirmDeleteFolderId(folder.id)}
              className="p-1 rounded text-[#A8B9E8] hover:text-[#FFD2DA] hover:bg-[#DF3A52]/35"
            >
              <Trash2 className="w-3 h-3" strokeWidth={1.85} />
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <aside
      aria-label="Điều hướng và danh sách phiên"
      className="relative w-[262px] shrink-0 h-full flex flex-col sidebar-twilight text-[var(--rail-ink-primary)] select-none overflow-hidden"
    >
      {/* Top Aurora Silk Wave & Subtle Sakura Accent behind Brand Logo */}
      <svg
        aria-hidden="true"
        viewBox="0 0 262 110"
        fill="none"
        className="pointer-events-none absolute top-0 inset-x-0 w-full h-[110px] z-0"
      >
        <defs>
          <linearGradient id="rail-aurora-1" x1="0" y1="88" x2="262" y2="24" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#6D94FF" stopOpacity="0" />
            <stop offset="46%" stopColor="#8AAFFF" stopOpacity="0.24" />
            <stop offset="82%" stopColor="#A592FF" stopOpacity="0.38" />
            <stop offset="100%" stopColor="#B8CEFF" stopOpacity="0.16" />
          </linearGradient>
          <linearGradient id="rail-aurora-2" x1="30" y1="98" x2="262" y2="42" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#5D84F6" stopOpacity="0" />
            <stop offset="60%" stopColor="#94BAFF" stopOpacity="0.32" />
            <stop offset="100%" stopColor="#DCE8FF" stopOpacity="0.45" />
          </linearGradient>
        </defs>
        <path
          d="M-8 88 C64 82, 128 70, 184 52 C216 42, 238 28, 270 22"
          stroke="url(#rail-aurora-1)"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <path
          d="M36 96 C108 90, 166 76, 212 58 C236 48, 250 40, 270 36"
          stroke="url(#rail-aurora-2)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
        {/* Subtle floating sakura petals near top-left */}
        <ellipse cx="14" cy="18" rx="9" ry="5" transform="rotate(-24 14 18)" fill="#F7B2D3" opacity="0.28" />
        <ellipse cx="26" cy="28" rx="7" ry="4" transform="rotate(18 26 28)" fill="#FBC8E0" opacity="0.22" />
        <ellipse cx="8" cy="36" rx="6" ry="3.5" transform="rotate(35 8 36)" fill="#F5A8CC" opacity="0.22" />
      </svg>

      {/* Chibi Mascot + Sakura Twilight Artwork Anchored Seamlessly in Lower Sidebar */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-0 flex items-end justify-center overflow-hidden"
        style={{ height: "50%" }}
      >
        <img
          src={customSidebarUrl || sidebarChibiArt}
          alt=""
          draggable={false}
          className="w-[108%] max-w-none h-full object-cover object-bottom"
        />
        <div
          className="absolute inset-x-0 bottom-0 h-16"
          style={{
            background:
              "linear-gradient(180deg, rgba(16, 21, 46, 0) 0%, rgba(15, 20, 44, 0.72) 100%)",
          }}
        />
      </div>

      {/* Top Brand, Primary CTA, Search, Category Filter & Group Toolbar */}
      <div className="relative z-10 px-3.5 pt-3.5 pb-2 space-y-2">
        <div className="flex items-center justify-between gap-2 px-1 py-0.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandWaveformIcon recording={isRecording} />
            <span className="text-[17.5px] font-semibold tracking-[-0.015em] text-white truncate">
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
          className={`w-full h-10 px-3.5 rounded-xl text-[13.5px] font-semibold text-white flex items-center justify-center gap-2 transition-colors duration-150 ${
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
            className="w-full h-9 pl-8.5 pr-12 rounded-xl bg-[#192145]/85 border border-[#6E89CC]/35 text-[12.5px] text-white placeholder:!text-[#9EB0DF] hover:border-[#8CA8EC]/55 focus:border-[#89B0FF] transition-colors duration-150"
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
                    : "bg-[#1B244B]/75 text-[#CFD9F6] border-[#6B85C7]/30 hover:bg-[#243061]/90 hover:text-white"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Compact Grouping & Bulk Management Toolbar */}
        <div className="flex items-center justify-between gap-1.5 pt-0.5">
          <div
            role="group"
            aria-label="Chế độ gom nhóm"
            className="inline-flex items-center rounded-lg bg-[#141C3D]/90 border border-[#6B85C7]/28 p-0.5"
          >
            {GROUP_MODES.map((m) => {
              const active = groupMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setGroupMode(m.id)}
                  className={`px-2 py-0.5 rounded-md text-[10.5px] font-medium transition-colors duration-150 ${
                    active
                      ? "bg-[#2C3F86] text-white font-semibold"
                      : "text-[#AEBEE8] hover:text-white"
                  }`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1">
            {groupMode === "folder" ? (
              <button
                type="button"
                title="Tạo nhóm mới"
                aria-label="Tạo nhóm mới"
                onClick={() => {
                  setCreatingFolder((prev) => !prev);
                  setNewFolderName("");
                }}
                className={`h-6.5 px-1.5 rounded-lg border text-[10.5px] font-medium inline-flex items-center gap-1 transition-colors duration-150 ${
                  creatingFolder
                    ? "bg-[#2C3F86] border-[#8AB0FF] text-white"
                    : "bg-[#1B244B]/80 border-[#6B85C7]/30 text-[#CFD9F6] hover:text-white hover:bg-[#243061]"
                }`}
              >
                <FolderPlus className="w-3.5 h-3.5" strokeWidth={1.85} />
              </button>
            ) : null}

            {sessions.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  if (selectMode) {
                    exitSelectMode();
                  } else {
                    setConfirmDeleteId(null);
                    setSelectMode(true);
                  }
                }}
                className={`h-6.5 px-2 rounded-lg border text-[10.5px] font-medium inline-flex items-center gap-1 transition-colors duration-150 ${
                  selectMode
                    ? "bg-[#EFF3FF] border-white text-[#172250] font-semibold"
                    : "bg-[#1B244B]/80 border-[#6B85C7]/30 text-[#CFD9F6] hover:text-white hover:bg-[#243061]"
                }`}
              >
                {selectMode ? "Xong" : "Chọn"}
              </button>
            ) : null}
          </div>
        </div>

        {/* Inline Create Folder Input */}
        {creatingFolder ? (
          <div className="flex items-center gap-1.5 pt-0.5">
            <input
              type="text"
              autoFocus
              value={newFolderName}
              disabled={savingFolder}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  void handleCreateFolderSubmit();
                } else if (e.key === "Escape") {
                  setCreatingFolder(false);
                  setNewFolderName("");
                }
              }}
              placeholder="Tên nhóm (vd: Môn Toán)..."
              aria-label="Nhập tên nhóm mới"
              className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-[#121834] border border-[#8AB0FF]/80 text-[12px] text-white placeholder:!text-[#8FA4DA] focus:outline-none"
            />
            <button
              type="button"
              disabled={savingFolder || !newFolderName.trim()}
              onClick={() => void handleCreateFolderSubmit()}
              className="h-8 px-2.5 rounded-lg bg-[#4370EA] hover:bg-[#335ED6] text-[11.5px] font-semibold text-white disabled:opacity-45"
            >
              Tạo
            </button>
          </div>
        ) : null}

        {/* Sticky Bulk Selection Action Bar */}
        {selectMode ? (
          <div className="rounded-xl bg-[#1A2552]/95 border border-[#8AB0FF]/45 p-2 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <button
                type="button"
                onClick={toggleSelectAll}
                className="inline-flex items-center gap-1.5 text-[#DCE6FF] hover:text-white font-medium"
              >
                {allSelected ? (
                  <CheckSquare className="w-3.5 h-3.5 text-[#7FB0FF]" strokeWidth={2} />
                ) : (
                  <Square className="w-3.5 h-3.5 text-[#9EB0DF]" strokeWidth={1.75} />
                )}
                Đã chọn {checkedIds.size}
              </button>
              <button
                type="button"
                onClick={exitSelectMode}
                className="text-[11px] text-[#AEBEE8] hover:text-white"
              >
                Hủy
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <div className="relative flex-1 min-w-0">
                <FolderInput
                  className="w-3 h-3 text-[#9BB0E3] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
                  strokeWidth={1.85}
                />
                <select
                  aria-label="Chuyển các phiên đã chọn vào nhóm"
                  disabled={checkedIds.size === 0 || deleting}
                  value={bulkMoveTarget}
                  onChange={(e) => {
                    const val = e.target.value;
                    setBulkMoveTarget(val);
                    if (val) {
                      void handleBulkMove(val);
                    }
                  }}
                  className="w-full h-7 pl-6.5 pr-1 rounded-lg bg-[#121834] border border-[#6E89CC]/45 text-[11px] text-[#EEF3FF] disabled:opacity-45"
                >
                  <option value="">Chuyển nhóm...</option>
                  <option value="__none__">Chưa phân nhóm</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>

              {confirmBulkDelete ? (
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleConfirmBulkDelete()}
                  className="h-7 px-2.5 rounded-lg bg-[#DF3A52] hover:bg-[#C52B42] text-[11px] font-semibold text-white shrink-0 disabled:opacity-55"
                >
                  Xác nhận?
                </button>
              ) : (
                <button
                  type="button"
                  disabled={checkedIds.size === 0 || deleting}
                  onClick={() => setConfirmBulkDelete(true)}
                  className="h-7 px-2 rounded-lg border border-[#FF8EA0]/45 bg-[#DF3A52]/25 hover:bg-[#DF3A52]/45 text-[11px] font-semibold text-[#FFD2DA] inline-flex items-center gap-1 shrink-0 disabled:opacity-40"
                >
                  <Trash2 className="w-3 h-3" strokeWidth={2} />
                  Xóa ({checkedIds.size})
                </button>
              )}
            </div>
          </div>
        ) : null}
      </div>

      {/* Grouped Session List / Translucent Empty Card */}
      <div className="relative z-10 flex-1 overflow-y-auto rail-scroll px-3 pt-0.5 pb-3 space-y-2.5">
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
        ) : (sessions.length === 0 && (hasActiveFilter || folders.length === 0)) || groups.length === 0 ? (
          <div className="mt-0.5 rounded-2xl sidebar-glass-card px-4 py-4.5 text-center space-y-2">
            <div className="mx-auto w-11 h-11 rounded-2xl bg-[#32498D]/48 border border-[#96B8FF]/38 flex items-center justify-center relative shadow-[0_6px_18px_rgba(68,108,224,0.28)]">
              <FolderOpen
                className="w-5.5 h-5.5 text-[#A6C8FF]"
                strokeWidth={1.65}
              />
              <Sparkles
                className="w-3.5 h-3.5 text-[#DCE9FF] absolute -top-1 -right-1"
                strokeWidth={2}
              />
            </div>
            <p className="text-[13px] font-semibold text-white">
              {hasActiveFilter
                ? "Không tìm thấy ghi chú khớp"
                : "Chưa có phiên ghi âm nào"}
            </p>
            <p className="text-[11.5px] text-[#C6D2F3] leading-relaxed">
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
          groups.map((group) => {
            const isCollapsed = !!collapsedGroups[group.key];
            return (
              <section key={group.key} className="space-y-1.5">
                {renderGroupHeader(group)}
                {!isCollapsed ? (
                  group.items.length === 0 ? (
                    <div className="px-3 py-2 rounded-lg border border-dashed border-[#6D86C7]/28 text-[11px] text-[#9EB0DF] text-center">
                      {group.folder
                        ? "Chưa có phiên nào · dùng \"Chọn\" để chuyển vào"
                        : "Không có phiên chưa phân nhóm"}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {group.items.map(renderSessionRow)}
                    </div>
                  )
                ) : null}
              </section>
            );
          })
        )}
      </div>

      {/* Bottom Frosted Settings & API Pill */}
      <div className="relative z-10 p-3 pt-1.5">
        <button
          type="button"
          onClick={onSelectSettings}
          className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-[12.5px] transition-colors duration-150 shadow-[0_6px_18px_rgba(8,12,30,0.34)] ${
            activeView === "settings"
              ? "bg-[#293A78]/82 border-[#94B8FF]/85 text-white font-semibold"
              : "bg-[#141C3D]/62 border-[#8AA6EC]/34 text-[#F2F6FF] hover:bg-[#1E2A57]/78 hover:border-[#A2BCFA]/58"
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
