import { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  FileAudio,
  Info,
  Layers,
  Loader2,
  Mic,
  Pause,
  Pin,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Upload,
} from "lucide-react";
import { VuMeter } from "./VuMeter";
import type {
  ApiKeyStatus,
  AppSettings,
  AudioDeviceInfo,
  AudioDevicesSnapshot,
  DeviceSelection,
  RecordingStatusEvent,
  SessionCategory,
} from "../types";

interface StudioViewProps {
  title: string;
  category: SessionCategory;
  recordingStatus: RecordingStatusEvent;
  devices: AudioDevicesSnapshot;
  devicesLoading: boolean;
  settings: AppSettings | null;
  apiKeyStatus: ApiKeyStatus;
  busyAction: "start" | "pause" | "resume" | "stop" | "import" | null;
  onTitleChange: (title: string) => void;
  onCategoryChange: (category: SessionCategory) => void;
  onRefreshDevices: () => Promise<void>;
  onUpdateDeviceSelection: (
    kind: "mic" | "sys",
    selection: DeviceSelection,
  ) => Promise<void>;
  onStartRecording: (title: string, category: SessionCategory) => Promise<void>;
  onPauseRecording: () => Promise<void>;
  onResumeRecording: () => Promise<void>;
  onStopRecording: () => Promise<void>;
  onImportAudioFile: (title: string, category: SessionCategory) => Promise<void>;
  onOpenSettings: () => void;
}

const SYSTEM_DEFAULT_VALUE = "__system_default__";

const CATEGORY_OPTIONS: {
  id: SessionCategory;
  label: string;
  description: string;
  icon: typeof Layers;
}[] = [
  {
    id: "meeting",
    label: "Họp kỹ thuật",
    description: "TL;DR, quyết định kỹ thuật & Action Items",
    icon: Layers,
  },
  {
    id: "lecture",
    label: "Bài giảng",
    description: "Khái niệm cốt lõi, ví dụ & mục lục kiến thức",
    icon: BookOpen,
  },
  {
    id: "interview",
    label: "Phỏng vấn",
    description: "Tóm tắt Hỏi–Đáp, điểm nổi bật & lưu ý",
    icon: SlidersHorizontal,
  },
];

function formatFullClock(secs: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function defaultTitleForCategory(category: SessionCategory): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const mo = String(now.getMonth() + 1).padStart(2, "0");
  const prefix =
    category === "lecture"
      ? "Bài giảng"
      : category === "interview"
        ? "Phỏng vấn"
        : "Cuộc họp";
  return `${prefix} ${dd}/${mo} ${hh}:${mm}`;
}

function selectionToSelectValue(selection: DeviceSelection): string {
  return selection.mode === "system_default"
    ? SYSTEM_DEFAULT_VALUE
    : `pinned:${selection.device_id}`;
}

function findDefaultName(list: AudioDeviceInfo[]): string | null {
  const found = list.find((d) => d.is_default);
  return found ? found.name : null;
}

function describeSelectionHint(
  selection: DeviceSelection,
  list: AudioDeviceInfo[],
): string {
  if (selection.mode === "system_default") {
    const def = findDefaultName(list);
    return def ? `Mặc định (${def})` : "System Default";
  }
  return `Cố định: ${selection.name}`;
}

export function StudioView({
  title,
  category,
  recordingStatus,
  devices,
  devicesLoading,
  settings,
  apiKeyStatus,
  busyAction,
  onTitleChange,
  onCategoryChange,
  onRefreshDevices,
  onUpdateDeviceSelection,
  onStartRecording,
  onPauseRecording,
  onResumeRecording,
  onStopRecording,
  onImportAudioFile,
  onOpenSettings,
}: StudioViewProps) {
  const [noticeExpanded, setNoticeExpanded] = useState(true);

  const isRecording = recordingStatus.state === "recording";
  const isPaused = recordingStatus.state === "paused";
  const isLive = isRecording || isPaused;

  const micSelection: DeviceSelection = settings?.mic_selection ?? {
    mode: "system_default",
  };
  const sysSelection: DeviceSelection = settings?.sys_selection ?? {
    mode: "system_default",
  };

  const micDefaultName = findDefaultName(devices.mics);
  const sysDefaultName = findDefaultName(devices.speakers);

  const micPinnedMissing =
    micSelection.mode === "pinned" &&
    !devices.mics.some((d) => d.id === micSelection.device_id);
  const sysPinnedMissing =
    sysSelection.mode === "pinned" &&
    !devices.speakers.some((d) => d.id === sysSelection.device_id);

  const handleDeviceChange = (kind: "mic" | "sys", rawValue: string) => {
    if (rawValue === SYSTEM_DEFAULT_VALUE) {
      void onUpdateDeviceSelection(kind, { mode: "system_default" });
      return;
    }
    const deviceId = rawValue.replace(/^pinned:/, "");
    const pool = kind === "mic" ? devices.mics : devices.speakers;
    const found = pool.find((d) => d.id === deviceId);
    const fallbackName =
      kind === "mic" && micSelection.mode === "pinned"
        ? micSelection.name
        : kind === "sys" && sysSelection.mode === "pinned"
          ? sysSelection.name
          : deviceId;
    void onUpdateDeviceSelection(kind, {
      mode: "pinned",
      device_id: deviceId,
      name: found?.name ?? fallbackName,
    });
  };

  const handleStart = () => {
    const effectiveTitle = title.trim() || defaultTitleForCategory(category);
    if (!title.trim()) {
      onTitleChange(effectiveTitle);
    }
    void onStartRecording(effectiveTitle, category);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-[820px] mx-auto px-7 py-6 space-y-6">
        {/* Page Heading */}
        <header className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-[20px] font-semibold tracking-[-0.015em] text-[var(--ink-primary)]">
              Phòng thu cuộc họp
            </h1>
            <p className="text-[13px] text-[var(--ink-secondary)] mt-0.5">
              Thu độc lập micro và âm thanh hệ thống qua WASAPI, không cần bot tham gia phòng họp.
            </p>
          </div>

          <span
            className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-[12px] font-medium border shrink-0"
            style={
              isRecording
                ? {
                    backgroundColor: "var(--accent-record-tint)",
                    color: "var(--accent-record)",
                    borderColor: "var(--accent-record-border)",
                  }
                : isPaused
                  ? {
                      backgroundColor: "var(--accent-warn-tint)",
                      color: "var(--accent-warn)",
                      borderColor: "var(--accent-warn-border)",
                    }
                  : {
                      backgroundColor: "var(--bg-surface)",
                      color: "var(--ink-secondary)",
                      borderColor: "var(--border-hairline)",
                    }
            }
          >
            <span
              className={`w-2 h-2 rounded-full ${isRecording ? "animate-record-dot" : ""}`}
              style={{
                backgroundColor: isRecording
                  ? "var(--accent-record)"
                  : isPaused
                    ? "var(--accent-warn)"
                    : "var(--accent-success)",
              }}
            />
            {isRecording ? "Đang ghi âm" : isPaused ? "Đang tạm dừng" : "Sẵn sàng"}
          </span>
        </header>

        {/* Transparency Notice (SPEC.md requirement) */}
        <section
          aria-label="Lưu ý minh bạch và quyền riêng tư"
          className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4 py-3"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <Info
                className="w-4 h-4 shrink-0 mt-0.5 text-[var(--accent-primary)]"
                strokeWidth={1.75}
              />
              <div className="text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
                <span className="font-semibold text-[var(--ink-primary)]">
                  Lưu trữ cục bộ, xử lý AI trên Cloud.
                </span>{" "}
                {noticeExpanded ? (
                  <>
                    Hãy xin phép người tham gia trước khi ghi âm, ưu tiên dùng{" "}
                    <span className="font-medium text-[var(--ink-primary)]">tai nghe</span> để
                    hạn chế lọt tiếng loa vào micro, và sử dụng{" "}
                    <span className="font-medium text-[var(--ink-primary)]">
                      Gemini API Paid Tier
                    </span>{" "}
                    cho cuộc họp công ty để dữ liệu không bị dùng huấn luyện mô hình.
                  </>
                ) : (
                  <span>Xin phép trước khi thu · Khuyến nghị đeo tai nghe · Dùng Paid Tier cho việc công ty.</span>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => setNoticeExpanded((prev) => !prev)}
              className="text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] shrink-0 px-1.5 py-0.5 rounded hover:bg-[var(--bg-subtle)] transition-colors duration-150"
            >
              {noticeExpanded ? "Thu gọn" : "Chi tiết"}
            </button>
          </div>
        </section>

        {/* Missing API Key Prompt */}
        {!apiKeyStatus.configured ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-[12.5px]"
            style={{
              backgroundColor: "var(--accent-warn-tint)",
              borderColor: "var(--accent-warn-border)",
              color: "#764306",
            }}
          >
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertTriangle
                className="w-4 h-4 shrink-0 mt-0.5"
                strokeWidth={1.75}
                style={{ color: "var(--accent-warn)" }}
              />
              <span>
                Chưa thiết lập Gemini API Key trong Windows Credential Manager. Bạn vẫn có thể ghi âm cục bộ, nhưng cần nhập khóa để bóc băng và tóm tắt tự động.
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--bg-surface)] border border-[var(--accent-warn-border)] text-[12px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-canvas)] transition-colors duration-150 shrink-0"
            >
              Thiết lập API Key
              <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {/* Live Recording Deck */}
        <section
          aria-label="Bảng điều khiển ghi âm"
          className="sheet-surface rounded-lg overflow-hidden"
          style={
            isRecording
              ? { borderColor: "var(--accent-record-border)" }
              : undefined
          }
        >
          <div className="px-6 py-5 flex flex-wrap items-center justify-between gap-5">
            <div className="flex items-center gap-3.5">
              <span
                className={`w-3 h-3 rounded-full shrink-0 ${
                  isRecording ? "animate-record-dot" : ""
                }`}
                style={{
                  backgroundColor: isRecording
                    ? "var(--accent-record)"
                    : isPaused
                      ? "var(--accent-warn)"
                      : "#D0CCC2",
                }}
              />
              <div>
                <div
                  className="font-mono-data text-[34px] leading-none font-semibold tracking-[-0.02em] text-[var(--ink-primary)]"
                  aria-live="off"
                >
                  {formatFullClock(recordingStatus.elapsed_secs)}
                </div>
                <p className="text-[12px] text-[var(--ink-secondary)] mt-1.5">
                  {isRecording
                    ? "Đang ghi song song 2 kênh mic.pcm & sys.pcm · Tự lưu đĩa mỗi 5 giây"
                    : isPaused
                      ? "Đang tạm dừng thu · File PCM trên đĩa vẫn an toàn"
                      : "Ghi raw PCM 16kHz Mono độc lập, đồng bộ QPC chống trôi đồng hồ"}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5">
              {!isLive ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleStart}
                  className="h-10 px-5 rounded-md text-[13.5px] font-medium text-white bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] active:opacity-95 inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55"
                >
                  {busyAction === "start" ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                      Đang khởi tạo WASAPI...
                    </>
                  ) : (
                    <>
                      <Mic className="w-4 h-4" strokeWidth={2} />
                      Bắt đầu ghi âm
                    </>
                  )}
                </button>
              ) : (
                <>
                  {isRecording ? (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void onPauseRecording()}
                      className="h-10 px-4 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[13px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55"
                    >
                      {busyAction === "pause" ? (
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                      ) : (
                        <Pause className="w-4 h-4" strokeWidth={1.75} />
                      )}
                      Tạm dừng
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void onResumeRecording()}
                      className="h-10 px-4 rounded-md text-[13px] font-medium text-white bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] active:opacity-95 inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55"
                    >
                      {busyAction === "resume" ? (
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                      ) : (
                        <Play className="w-4 h-4" strokeWidth={1.75} />
                      )}
                      Tiếp tục
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void onStopRecording()}
                    className="h-10 px-4 rounded-md text-[13px] font-medium text-white bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] active:opacity-95 inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55"
                  >
                    {busyAction === "stop" ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                        Đang chốt file & chạy AI...
                      </>
                    ) : (
                      <>
                        <Square className="w-3.5 h-3.5 fill-current" strokeWidth={1.75} />
                        Dừng & Xử lý AI
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="px-6 py-4 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]/55 grid grid-cols-1 md:grid-cols-2 gap-6">
            <VuMeter
              label="Micro (Bạn)"
              channel="mic"
              level={recordingStatus.mic_level}
              active={isLive}
              paused={isPaused}
              warning={recordingStatus.mic_warning}
              reconnects={recordingStatus.mic_reconnects}
              deviceHint={describeSelectionHint(micSelection, devices.mics)}
            />
            <VuMeter
              label="Loa hệ thống (Người khác)"
              channel="sys"
              level={recordingStatus.sys_level}
              active={isLive}
              paused={isPaused}
              warning={recordingStatus.sys_warning}
              reconnects={recordingStatus.sys_reconnects}
              deviceHint={describeSelectionHint(sysSelection, devices.speakers)}
            />
          </div>
        </section>

        {/* Session Metadata & WASAPI Device Configuration */}
        <section
          aria-label="Thông tin phiên và cấu hình thiết bị"
          className="sheet-surface rounded-lg px-6 py-5 space-y-5"
        >
          {/* Title Input */}
          <div className="space-y-1.5">
            <label
              htmlFor="studio-session-title"
              className="block text-[13px] font-medium text-[var(--ink-primary)]"
            >
              Tiêu đề cuộc họp / bài giảng
            </label>
            <input
              id="studio-session-title"
              type="text"
              value={title}
              disabled={isLive}
              onChange={(e) => onTitleChange(e.target.value)}
              placeholder="Ví dụ: Họp kiến trúc Backend Sprint 12 (để trống sẽ tự đặt theo giờ)"
              className="w-full h-9 px-3 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] text-[13.5px] text-[var(--ink-primary)] focus:border-[var(--accent-primary)] disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-secondary)] transition-colors duration-150"
            />
          </div>

          {/* Category Preset Selector */}
          <div className="space-y-2">
            <span className="block text-[13px] font-medium text-[var(--ink-primary)]">
              Preset tóm tắt AI (Stage 2)
            </span>
            <div
              role="radiogroup"
              aria-label="Chọn preset tóm tắt AI"
              className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
            >
              {CATEGORY_OPTIONS.map((option) => {
                const selected = category === option.id;
                const Icon = option.icon;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={isLive}
                    onClick={() => onCategoryChange(option.id)}
                    className="text-left px-3.5 py-2.5 rounded-md border transition-colors duration-150 disabled:opacity-65"
                    style={
                      selected
                        ? {
                            backgroundColor: "var(--accent-primary-tint)",
                            borderColor: "var(--accent-primary)",
                          }
                        : {
                            backgroundColor: "var(--bg-surface)",
                            borderColor: "var(--border-hairline)",
                          }
                    }
                  >
                    <div className="flex items-center gap-2">
                      <Icon
                        className="w-4 h-4 shrink-0"
                        strokeWidth={1.75}
                        style={{
                          color: selected
                            ? "var(--accent-primary)"
                            : "var(--ink-secondary)",
                        }}
                      />
                      <span
                        className="text-[13px] font-semibold"
                        style={{
                          color: selected
                            ? "var(--accent-primary)"
                            : "var(--ink-primary)",
                        }}
                      >
                        {option.label}
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[var(--ink-secondary)] mt-1 leading-snug">
                      {option.description}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          <hr className="border-0 border-t border-[var(--border-hairline)]" />

          {/* Audio Device Selectors */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-[13.5px] font-semibold text-[var(--ink-primary)]">
                  Nguồn âm thanh Windows (WASAPI)
                </h2>
                <p className="text-[12px] text-[var(--ink-secondary)]">
                  Chọn <span className="font-medium text-[var(--ink-primary)]">System Default</span> để tự chuyển khi cắm/rút tai nghe, hoặc <span className="font-medium text-[var(--ink-primary)]">Pinned Device</span> để giữ cố định.
                </p>
              </div>
              <button
                type="button"
                disabled={devicesLoading || isLive}
                onClick={() => void onRefreshDevices()}
                className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--border-strong)] disabled:opacity-55 transition-colors duration-150 shrink-0"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${devicesLoading ? "animate-spin" : ""}`}
                  strokeWidth={1.75}
                />
                Làm mới thiết bị
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Microphone selector */}
              <div className="space-y-1.5">
                <label
                  htmlFor="studio-mic-select"
                  className="flex items-center justify-between text-[12.5px] font-medium text-[var(--ink-primary)]"
                >
                  <span>Micro thu giọng nói (Bạn)</span>
                  <span
                    className="inline-flex items-center gap-1 text-[11px] font-medium"
                    style={{
                      color:
                        micSelection.mode === "pinned"
                          ? "var(--accent-primary)"
                          : "var(--ink-secondary)",
                    }}
                  >
                    {micSelection.mode === "pinned" ? (
                      <>
                        <Pin className="w-3 h-3" strokeWidth={1.75} />
                        Pinned Device
                      </>
                    ) : (
                      "System Default"
                    )}
                  </span>
                </label>

                <select
                  id="studio-mic-select"
                  disabled={isLive || devicesLoading}
                  value={selectionToSelectValue(micSelection)}
                  onChange={(e) => handleDeviceChange("mic", e.target.value)}
                  className="w-full h-9 px-2.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] text-[12.5px] text-[var(--ink-primary)] focus:border-[var(--accent-primary)] disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-secondary)] transition-colors duration-150"
                >
                  <option value={SYSTEM_DEFAULT_VALUE}>
                    System Default — Tự chuyển khi cắm/rút
                    {micDefaultName ? ` (${micDefaultName})` : ""}
                  </option>
                  <optgroup label="Cố định thiết bị (Pinned Device)">
                    {micPinnedMissing && micSelection.mode === "pinned" ? (
                      <option value={`pinned:${micSelection.device_id}`}>
                        {micSelection.name} (Đang ngắt kết nối)
                      </option>
                    ) : null}
                    {devices.mics.map((dev) => (
                      <option key={dev.id} value={`pinned:${dev.id}`}>
                        {dev.name}
                        {dev.is_default ? " (Mặc định hiện tại)" : ""}
                      </option>
                    ))}
                  </optgroup>
                </select>

                <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                  {micSelection.mode === "system_default"
                    ? "Tự động kết nối lại nếu Windows đổi micro mặc định trong lúc thu."
                    : micPinnedMissing
                      ? "Thiết bị đã ghim hiện không kết nối — vui lòng cắm lại hoặc chuyển sang System Default."
                      : "Cố định thiết bị này, không tự nhảy theo thay đổi mặc định của Windows."}
                </p>
              </div>

              {/* Loopback speaker selector */}
              <div className="space-y-1.5">
                <label
                  htmlFor="studio-sys-select"
                  className="flex items-center justify-between text-[12.5px] font-medium text-[var(--ink-primary)]"
                >
                  <span>Loa / Loopback (Người khác)</span>
                  <span
                    className="inline-flex items-center gap-1 text-[11px] font-medium"
                    style={{
                      color:
                        sysSelection.mode === "pinned"
                          ? "var(--accent-primary)"
                          : "var(--ink-secondary)",
                    }}
                  >
                    {sysSelection.mode === "pinned" ? (
                      <>
                        <Pin className="w-3 h-3" strokeWidth={1.75} />
                        Pinned Device
                      </>
                    ) : (
                      "System Default"
                    )}
                  </span>
                </label>

                <select
                  id="studio-sys-select"
                  disabled={isLive || devicesLoading}
                  value={selectionToSelectValue(sysSelection)}
                  onChange={(e) => handleDeviceChange("sys", e.target.value)}
                  className="w-full h-9 px-2.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] text-[12.5px] text-[var(--ink-primary)] focus:border-[var(--accent-primary)] disabled:bg-[var(--bg-subtle)] disabled:text-[var(--ink-secondary)] transition-colors duration-150"
                >
                  <option value={SYSTEM_DEFAULT_VALUE}>
                    System Default — Tự chuyển khi cắm/rút
                    {sysDefaultName ? ` (${sysDefaultName})` : ""}
                  </option>
                  <optgroup label="Cố định thiết bị (Pinned Device)">
                    {sysPinnedMissing && sysSelection.mode === "pinned" ? (
                      <option value={`pinned:${sysSelection.device_id}`}>
                        {sysSelection.name} (Đang ngắt kết nối)
                      </option>
                    ) : null}
                    {devices.speakers.map((dev) => (
                      <option key={dev.id} value={`pinned:${dev.id}`}>
                        {dev.name}
                        {dev.is_default ? " (Mặc định hiện tại)" : ""}
                      </option>
                    ))}
                  </optgroup>
                </select>

                <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                  {sysSelection.mode === "system_default"
                    ? "Tự động theo thiết bị phát mặc định (tai nghe / loa ngoài)."
                    : sysPinnedMissing
                      ? "Thiết bị đã ghim hiện không kết nối — hãy cắm lại hoặc chọn System Default."
                      : "Phù hợp khi tách riêng ngõ ra cho Zoom / Teams / Google Meet."}
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Secondary Section: Quick Import Existing Lecture / Audio File */}
        <section
          aria-label="Nhập file bài giảng hoặc ghi âm có sẵn"
          className="pt-2 border-t border-[var(--border-hairline)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-4 py-3">
            <div className="flex items-start gap-3 min-w-0 flex-1">
              <span className="w-9 h-9 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] flex items-center justify-center shrink-0 mt-0.5">
                <FileAudio
                  className="w-4 h-4 text-[var(--accent-primary)]"
                  strokeWidth={1.75}
                />
              </span>
              <div className="min-w-0">
                <h2 className="text-[14.5px] font-semibold text-[var(--ink-primary)]">
                  Thử nhanh với file bài giảng có sẵn
                </h2>
                <p className="text-[12.5px] text-[var(--ink-secondary)] mt-0.5 leading-relaxed">
                  Chọn file <span className="font-mono-data text-[12px]">.mp3, .wav, .m4a, .mp4, .mkv, .ogg, .flac</span> từ máy tính. Ứng dụng tự chuyển đổi qua FFmpeg và chạy trọn gói VAD + Gemini theo preset{" "}
                  <span className="font-medium text-[var(--ink-primary)]">
                    {CATEGORY_OPTIONS.find((c) => c.id === category)?.label}
                  </span>
                  .
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={isLive || busyAction !== null}
              onClick={() => void onImportAudioFile(title.trim(), category)}
              className="h-9 px-4 rounded-md border border-[var(--accent-primary)] bg-[var(--bg-surface)] text-[13px] font-medium text-[var(--accent-primary)] hover:bg-[var(--accent-primary-tint)] inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55 shrink-0"
            >
              {busyAction === "import" ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                  Đang chuẩn hóa & chạy AI...
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" strokeWidth={1.75} />
                  Chọn file & Xử lý ngay
                </>
              )}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
