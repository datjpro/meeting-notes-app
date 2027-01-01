import { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  CloudUpload,
  ExternalLink,
  Folder,
  FolderOpen,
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
  Volume2,
  X,
} from "lucide-react";
import { VuMeter, type SubscribeVuLevels } from "./VuMeter";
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
  subscribeVuLevels: SubscribeVuLevels;
  devices: AudioDevicesSnapshot;
  devicesLoading: boolean;
  settings: AppSettings | null;
  apiKeyStatus: ApiKeyStatus;
  busyAction: "start" | "pause" | "resume" | "stop" | "import" | null;
  startError: string | null;
  fileDragHover: boolean;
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
  onDismissStartError: () => void;
  onOpenWindowsMicSettings: () => Promise<void>;
  onOpenSettings: () => void;
}

const SYSTEM_DEFAULT_VALUE = "__system_default__";

const SUPPORTED_EXTENSIONS = [
  ".mp3",
  ".wav",
  ".m4a",
  ".mp4",
  ".mkv",
  ".ogg",
  ".flac",
] as const;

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

function formatSpacedClock(secs: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)} : ${pad(m)} : ${pad(s)}`;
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
  subscribeVuLevels,
  devices,
  devicesLoading,
  settings,
  apiKeyStatus,
  busyAction,
  startError,
  fileDragHover,
  onTitleChange,
  onCategoryChange,
  onRefreshDevices,
  onUpdateDeviceSelection,
  onStartRecording,
  onPauseRecording,
  onResumeRecording,
  onStopRecording,
  onImportAudioFile,
  onDismissStartError,
  onOpenWindowsMicSettings,
  onOpenSettings,
}: StudioViewProps) {
  const [noticeExpanded, setNoticeExpanded] = useState(false);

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
      <div className="max-w-[960px] mx-auto px-5 py-3.5 space-y-3">
        {/* Card 1: Live Recording Deck + Segmented VU Meters */}
        <section
          aria-label="Bảng điều khiển ghi âm"
          className="relative glass-panel rounded-2xl overflow-hidden"
          style={
            isRecording
              ? { borderColor: "rgba(235, 92, 114, 0.78)" }
              : undefined
          }
        >
          {/* Subtle Static East Asian Cloud & Sakura Petals Motif (zero CPU overhead) */}
          <svg
            aria-hidden="true"
            viewBox="0 0 360 110"
            fill="none"
            className="pointer-events-none absolute top-0 right-0 w-[340px] h-[104px] z-0 opacity-85"
          >
            <path
              d="M90 18 H230 C240 18, 244 26, 236 32 C228 38, 200 36, 188 36 H132"
              stroke="#C2CEEE"
              strokeWidth="1.6"
              strokeLinecap="round"
              opacity="0.7"
            />
            <path
              d="M150 42 H295 C304 42, 308 50, 300 56 C292 61, 270 59, 258 59 H205"
              stroke="#CBD6F2"
              strokeWidth="1.4"
              strokeLinecap="round"
              opacity="0.6"
            />
            <ellipse cx="290" cy="20" rx="10" ry="5.5" transform="rotate(-18 290 20)" fill="#F9B8D2" opacity="0.48" />
            <ellipse cx="326" cy="36" rx="8" ry="4.5" transform="rotate(28 326 36)" fill="#F8B0CE" opacity="0.42" />
            <ellipse cx="248" cy="26" rx="6" ry="3.2" transform="rotate(-36 248 26)" fill="#FCD0E2" opacity="0.55" />
            <ellipse cx="342" cy="14" rx="7" ry="4" transform="rotate(15 342 14)" fill="#F7A9C8" opacity="0.38" />
            <ellipse cx="192" cy="70" rx="6.5" ry="3.5" transform="rotate(22 192 70)" fill="#FBC6DC" opacity="0.38" />
          </svg>

          {/* Top Row: Mic Orb + Big Clock + Primary Coral Record CTA */}
          <div className="relative z-10 px-6 py-3.5 flex flex-wrap items-center justify-between gap-5">
            <div className="flex items-center gap-4 min-w-0">
              <div
                aria-hidden="true"
                className={`w-13 h-13 rounded-full flex items-center justify-center shrink-0 transition-colors duration-200 ${
                  isRecording
                    ? "mic-orb-recording"
                    : isPaused
                      ? "mic-orb-paused"
                      : "mic-orb-idle"
                }`}
              >
                <Mic className="w-6 h-6 text-white" strokeWidth={2} />
              </div>

              <div className="min-w-0">
                <div
                  className="tabular-nums-ui text-[35px] leading-none font-bold tracking-[0.015em] text-[var(--ink-primary)]"
                  style={{ fontFamily: "var(--font-display)" }}
                  aria-live="off"
                >
                  {formatSpacedClock(recordingStatus.elapsed_secs)}
                </div>
                <p className="text-[12.5px] text-[var(--ink-secondary)] mt-1">
                  {isRecording
                    ? "Đang ghi song song 2 kênh mic.pcm & sys.pcm · Tự lưu đĩa mỗi 5 giây"
                    : isPaused
                      ? "Đang tạm dừng thu · Dữ liệu PCM trên đĩa vẫn an toàn"
                      : "Ghi raw PCM 16kHz Mono độc lập, đồng bộ QPC chống trôi đồng hồ"}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {!isLive ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={handleStart}
                  className="h-11 px-6 rounded-xl text-[14px] font-semibold text-white btn-record-coral inline-flex items-center gap-2 transition-all duration-150 active:scale-[0.99] disabled:opacity-55"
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
                      className="h-11 px-4 rounded-xl border border-[var(--border-strong)] bg-white/85 text-[13.5px] font-semibold text-[var(--ink-primary)] hover:bg-white inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55"
                    >
                      {busyAction === "pause" ? (
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.85} />
                      ) : (
                        <Pause className="w-4 h-4" strokeWidth={1.85} />
                      )}
                      Tạm dừng
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void onResumeRecording()}
                      className="h-11 px-4 rounded-xl text-[13.5px] font-semibold text-white btn-periwinkle inline-flex items-center gap-2 transition-all duration-150 disabled:opacity-55"
                    >
                      {busyAction === "resume" ? (
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.85} />
                      ) : (
                        <Play className="w-4 h-4" strokeWidth={1.85} />
                      )}
                      Tiếp tục
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void onStopRecording()}
                    className="h-11 px-5 rounded-xl text-[13.5px] font-semibold text-white btn-record-coral inline-flex items-center gap-2 transition-all duration-150 disabled:opacity-55"
                  >
                    {busyAction === "stop" ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.85} />
                        Đang chốt file & chạy AI...
                      </>
                    ) : (
                      <>
                        <Square className="w-3.5 h-3.5 fill-current" strokeWidth={1.85} />
                        Dừng & Xử lý AI
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Dual VU Meter Row */}
          <div className="relative z-10 px-6 py-3 border-t border-white/65 bg-white/24 grid grid-cols-1 md:grid-cols-2 gap-6">
            <VuMeter
              label="Micro (Bạn)"
              channel="mic"
              subscribeLevels={subscribeVuLevels}
              active={isLive}
              paused={isPaused}
              warning={recordingStatus.mic_warning}
              reconnects={recordingStatus.mic_reconnects}
              deviceHint={describeSelectionHint(micSelection, devices.mics)}
            />
            <VuMeter
              label="Loa hệ thống (Người khác)"
              channel="sys"
              subscribeLevels={subscribeVuLevels}
              active={isLive}
              paused={isPaused}
              warning={recordingStatus.sys_warning}
              reconnects={recordingStatus.sys_reconnects}
              deviceHint={describeSelectionHint(sysSelection, devices.speakers)}
            />
          </div>
        </section>

        {/* Actionable Recording Startup Error Card (e.g. Windows Microphone Privacy 0x80070005) */}
        {startError ? (
          <section
            role="alert"
            className="rounded-2xl border px-5 py-3.5 bg-[#FFF4F6]/96 border-[#F2B5C0] shadow-xs flex flex-wrap items-start justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertTriangle
                className="w-4 h-4 shrink-0 mt-0.5 text-[var(--accent-record)]"
                strokeWidth={2}
              />
              <div className="space-y-1.5 text-[12.5px] min-w-0">
                <p className="font-semibold text-[var(--accent-record)]">
                  Không thể bắt đầu ghi âm WASAPI
                </p>
                <p className="text-[var(--ink-primary)] leading-relaxed break-words">
                  {startError}
                </p>
                {/0x80070005|Access is denied|quyền truy cập Micro/i.test(
                  startError,
                ) ? (
                  <div className="pt-1 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void onOpenWindowsMicSettings()}
                      className="h-8 px-3 rounded-lg bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] text-white text-[12px] font-semibold inline-flex items-center gap-1.5 transition-colors duration-150"
                    >
                      <ExternalLink className="w-3.5 h-3.5" strokeWidth={2} />
                      Mở Cài đặt quyền Micro Windows
                    </button>
                    <span className="text-[11.5px] text-[var(--ink-secondary)]">
                      Bật cả <strong>Microphone access</strong> và{" "}
                      <strong>Let desktop apps access your microphone</strong>.
                    </span>
                  </div>
                ) : null}
              </div>
            </div>

            <button
              type="button"
              onClick={onDismissStartError}
              aria-label="Đóng thông báo lỗi"
              className="p-1 rounded-lg text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-white/70 transition-colors duration-150 shrink-0"
            >
              <X className="w-4 h-4" strokeWidth={1.85} />
            </button>
          </section>
        ) : null}

        {/* Card 2: Session Title, Stage 2 Preset, and Windows WASAPI Devices */}
        <section
          aria-label="Thông tin phiên và cấu hình thiết bị"
          className="glass-panel rounded-2xl px-6 py-3.5 space-y-3.5"
        >
          {/* Session Title */}
          <div className="space-y-2">
            <label
              htmlFor="studio-session-title"
              className="flex items-center gap-2 text-[14px] font-semibold text-[var(--ink-primary)]"
            >
              <Folder
                className="w-4 h-4 text-[var(--accent-primary)]"
                strokeWidth={2}
              />
              Tiêu đề cuộc họp / bài giảng
            </label>
            <input
              id="studio-session-title"
              type="text"
              value={title}
              disabled={isLive}
              onChange={(e) => onTitleChange(e.target.value)}
              placeholder="Ví dụ: Họp kiến trúc Backend Sprint 12 (để trống sẽ tự đặt theo giờ)"
              className="w-full h-10 px-3.5 rounded-xl bg-white/62 border border-white/80 text-[13.5px] text-[var(--ink-primary)] hover:border-[#9FB4E8] focus:bg-white/90 focus:border-[var(--accent-primary)] disabled:bg-[#EEF2FC]/55 disabled:text-[var(--ink-secondary)] transition-colors duration-150"
            />
          </div>

          {/* Stage 2 Summary Preset */}
          <div className="space-y-2.5">
            <span className="block text-[14px] font-semibold text-[var(--ink-primary)]">
              Preset tóm tắt AI (Stage 2)
            </span>
            <div
              role="radiogroup"
              aria-label="Chọn preset tóm tắt AI"
              className="grid grid-cols-1 sm:grid-cols-3 gap-3"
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
                    className={`relative text-left px-4 py-2.5 rounded-xl border transition-colors duration-150 disabled:opacity-65 ${
                      selected
                        ? "bg-gradient-to-br from-[#F4F7FF]/84 to-[#E5EEFF]/72 border-[#4B79F4] ring-1 ring-[#4B79F4]/25 shadow-[0_6px_16px_rgba(67,112,234,0.14)]"
                        : "bg-white/38 border-white/75 hover:bg-white/64 hover:border-[#A4B9EA]"
                    }`}
                  >
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="absolute top-3 right-3 w-5 h-5 rounded-full bg-[#4370EA] text-white flex items-center justify-center shadow-xs"
                      >
                        <Check className="w-3 h-3" strokeWidth={2.75} />
                      </span>
                    ) : null}

                    <div className="flex items-center gap-2 pr-6">
                      <Icon
                        className="w-4 h-4 shrink-0"
                        strokeWidth={1.9}
                        style={{
                          color: selected
                            ? "var(--accent-primary)"
                            : "var(--ink-secondary)",
                        }}
                      />
                      <span
                        className="text-[13.5px] font-semibold"
                        style={{
                          color: selected
                            ? "#244DC2"
                            : "var(--ink-primary)",
                        }}
                      >
                        {option.label}
                      </span>
                    </div>
                    <p className="text-[12px] text-[var(--ink-secondary)] mt-1.5 leading-snug">
                      {option.description}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          <hr className="border-0 border-t border-[#CFD9F4]/80" />

          {/* Windows WASAPI Audio Sources */}
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  Nguồn âm thanh Windows (WASAPI)
                </h2>
                <p className="text-[12px] text-[var(--ink-secondary)] mt-0.5">
                  Chọn{" "}
                  <span className="font-semibold text-[var(--ink-primary)]">
                    System Default
                  </span>{" "}
                  để tự chuyển khi cắm/rút tai nghe, hoặc{" "}
                  <span className="font-semibold text-[var(--ink-primary)]">
                    Pinned Device
                  </span>{" "}
                  để giữ cố định.
                </p>
              </div>

              <button
                type="button"
                disabled={devicesLoading || isLive}
                onClick={() => void onRefreshDevices()}
                className="inline-flex items-center gap-1.5 h-8.5 px-3 rounded-xl border border-[#C3D0F0] bg-white/80 text-[12px] font-semibold text-[var(--ink-primary)] hover:bg-white hover:border-[#9AB1E8] disabled:opacity-55 transition-colors duration-150 shrink-0"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 text-[var(--accent-primary)] ${
                    devicesLoading ? "animate-spin" : ""
                  }`}
                  strokeWidth={2}
                />
                Làm mới thiết bị
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Mic Selector */}
              <div className="space-y-1.5">
                <label
                  htmlFor="studio-mic-select"
                  className="flex items-center justify-between text-[12.5px] font-semibold text-[var(--ink-primary)]"
                >
                  <span>Micro thu giọng nói (Bạn)</span>
                  <span
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium"
                    style={{
                      color:
                        micSelection.mode === "pinned"
                          ? "var(--accent-primary)"
                          : "var(--ink-secondary)",
                    }}
                  >
                    {micSelection.mode === "pinned" ? (
                      <>
                        <Pin className="w-3 h-3" strokeWidth={1.9} />
                        Pinned Device
                      </>
                    ) : (
                      "System Default"
                    )}
                  </span>
                </label>

                <div className="relative">
                  <Mic
                    className="w-4 h-4 text-[var(--ink-secondary)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    strokeWidth={1.85}
                  />
                  <select
                    id="studio-mic-select"
                    disabled={isLive || devicesLoading}
                    value={selectionToSelectValue(micSelection)}
                    onChange={(e) => handleDeviceChange("mic", e.target.value)}
                    className="w-full h-10 pl-9 pr-8 rounded-xl appearance-none bg-white/62 border border-white/80 text-[12.5px] font-medium text-[var(--ink-primary)] hover:border-[#9FB4E8] focus:bg-white/90 focus:border-[var(--accent-primary)] disabled:bg-[#EEF2FC]/55 disabled:text-[var(--ink-secondary)] transition-colors duration-150"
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
                  <ChevronDown
                    className="w-4 h-4 text-[var(--ink-secondary)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    strokeWidth={1.85}
                  />
                </div>

                <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                  {micSelection.mode === "system_default"
                    ? "Tự động kết nối lại nếu Windows đổi micro mặc định trong lúc thu."
                    : micPinnedMissing
                      ? "Thiết bị đã ghim hiện không kết nối — hãy cắm lại hoặc chuyển về System Default."
                      : "Cố định thiết bị này, không tự nhảy theo thay đổi mặc định của Windows."}
                </p>
              </div>

              {/* Speaker Loopback Selector */}
              <div className="space-y-1.5">
                <label
                  htmlFor="studio-sys-select"
                  className="flex items-center justify-between text-[12.5px] font-semibold text-[var(--ink-primary)]"
                >
                  <span>Loa / Loopback (Người khác)</span>
                  <span
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium"
                    style={{
                      color:
                        sysSelection.mode === "pinned"
                          ? "var(--accent-primary)"
                          : "var(--ink-secondary)",
                    }}
                  >
                    {sysSelection.mode === "pinned" ? (
                      <>
                        <Pin className="w-3 h-3" strokeWidth={1.9} />
                        Pinned Device
                      </>
                    ) : (
                      "System Default"
                    )}
                  </span>
                </label>

                <div className="relative">
                  <Volume2
                    className="w-4 h-4 text-[var(--ink-secondary)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    strokeWidth={1.85}
                  />
                  <select
                    id="studio-sys-select"
                    disabled={isLive || devicesLoading}
                    value={selectionToSelectValue(sysSelection)}
                    onChange={(e) => handleDeviceChange("sys", e.target.value)}
                    className="w-full h-10 pl-9 pr-8 rounded-xl appearance-none bg-white/62 border border-white/80 text-[12.5px] font-medium text-[var(--ink-primary)] hover:border-[#9FB4E8] focus:bg-white/90 focus:border-[var(--accent-primary)] disabled:bg-[#EEF2FC]/55 disabled:text-[var(--ink-secondary)] transition-colors duration-150"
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
                  <ChevronDown
                    className="w-4 h-4 text-[var(--ink-secondary)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    strokeWidth={1.85}
                  />
                </div>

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

        {/* Card 3: Quick Import Existing Audio/Lecture File (Click or Drag & Drop) */}
        <section
          aria-label="Nhập file bài giảng hoặc ghi âm có sẵn"
          className={`glass-panel rounded-2xl px-5 py-3 transition-colors duration-150 ${
            fileDragHover ? "ring-2 ring-[#4370EA] bg-white/92" : ""
          }`}
        >
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              disabled={isLive || busyAction !== null}
              onClick={() => void onImportAudioFile(title.trim(), category)}
              aria-label="Chọn file âm thanh hoặc kéo thả file vào đây"
              className={`w-[152px] h-[70px] rounded-2xl border-2 border-dashed flex flex-col items-center justify-center gap-1 shrink-0 transition-colors duration-150 disabled:opacity-55 ${
                fileDragHover
                  ? "border-[#4370EA] bg-[#DFE9FF]/80"
                  : "border-[#9FB6F0]/85 bg-gradient-to-br from-[#F1F5FF]/65 to-[#E0EAFF]/45 hover:from-[#E9F0FF]/82 hover:to-[#D8E5FF]/68 hover:border-[#6D92EE]"
              }`}
            >
              <CloudUpload
                className="w-8 h-8 text-[#5A87F5]"
                strokeWidth={1.7}
              />
              {fileDragHover ? (
                <span className="text-[11px] font-semibold text-[#2A53C7]">
                  Thả file vào đây
                </span>
              ) : null}
            </button>

            <div className="min-w-0 flex-1 space-y-1.5">
              <h2 className="text-[14.5px] font-semibold text-[var(--ink-primary)]">
                Thử nhanh với file bài giảng có sẵn
              </h2>
              <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--ink-secondary)]">
                <span className="mr-1">Kéo thả file vào đây hoặc chọn file</span>
                {SUPPORTED_EXTENSIONS.map((ext) => (
                  <span
                    key={ext}
                    className="font-mono-data text-[11px] px-1.5 py-0.5 rounded-md bg-[#EAF0FF]/90 border border-[#CCD7F4] text-[#3B4B7C]"
                  >
                    {ext}
                  </span>
                ))}
              </div>
            </div>

            <button
              type="button"
              disabled={isLive || busyAction !== null}
              onClick={() => void onImportAudioFile(title.trim(), category)}
              className="h-10 px-4 rounded-xl border border-[#8BA9F2] bg-white/90 text-[13px] font-semibold text-[#244DC2] hover:bg-[#EDF2FF] hover:border-[#4370EA] inline-flex items-center gap-2 transition-colors duration-150 disabled:opacity-55 shrink-0 shadow-xs"
            >
              {busyAction === "import" ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
                  Đang chuẩn hóa & chạy AI...
                </>
              ) : (
                <>
                  <FolderOpen className="w-4 h-4" strokeWidth={1.9} />
                  Chọn file & Xử lý ngay
                </>
              )}
            </button>
          </div>
        </section>

        {/* Slim Transparency & API Key Status Strip (SPEC.md requirement, keeps canvas airy) */}
        <footer className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-xl glass-panel text-[11.5px] text-[var(--ink-secondary)]">
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <Info
              className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--accent-primary)]"
              strokeWidth={2}
            />
            <div className="leading-relaxed">
              <span className="font-semibold text-[var(--ink-primary)]">
                Lưu trữ cục bộ, xử lý AI trên Cloud.
              </span>{" "}
              {noticeExpanded ? (
                <>
                  Hãy xin phép người tham gia trước khi ghi âm, ưu tiên dùng{" "}
                  <span className="font-semibold text-[var(--ink-primary)]">
                    tai nghe
                  </span>{" "}
                  để hạn chế lọt tiếng loa vào micro, và dùng{" "}
                  <span className="font-semibold text-[var(--ink-primary)]">
                    Gemini API Paid Tier
                  </span>{" "}
                  cho cuộc họp công ty để dữ liệu không bị dùng huấn luyện mô hình.
                </>
              ) : (
                <span>
                  Xin phép trước khi ghi · Ưu tiên tai nghe · Dùng Gemini Paid Tier cho họp công ty.
                </span>
              )}
              <button
                type="button"
                onClick={() => setNoticeExpanded((prev) => !prev)}
                className="ml-2 font-semibold text-[var(--accent-primary)] hover:underline"
              >
                {noticeExpanded ? "Thu gọn" : "Xem chi tiết"}
              </button>
            </div>
          </div>

          {!apiKeyStatus.configured ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--accent-warn-tint)] border border-[var(--accent-warn-border)] text-[11.5px] font-semibold text-[#8A4F05] hover:bg-[#FCEBD0] transition-colors duration-150 shrink-0"
            >
              <AlertTriangle className="w-3.5 h-3.5" strokeWidth={2} />
              Nhập Gemini API Key
              <ArrowRight className="w-3 h-3" strokeWidth={2} />
            </button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}
