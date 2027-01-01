import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import { formatApiError, pickImageFile, pickVaultFolder } from "../api";
import bgSakuraDefault from "../assets/bg-sakura-twilight.webp";
import sidebarChibiDefault from "../assets/sidebar-chibi.webp";
import type {
  ApiKeyStatus,
  AppSettings,
  SystemDiagnostics,
  TranscriptStyle,
} from "../types";

interface SettingsViewProps {
  settings: AppSettings | null;
  apiKeyStatus: ApiKeyStatus;
  diagnostics: SystemDiagnostics | null;
  diagnosticsLoading: boolean;
  customBgUrl: string | null;
  customSidebarUrl: string | null;
  onSaveSettings: (next: AppSettings) => Promise<void>;
  onSetThemeImage: (slot: "bg" | "sidebar", sourcePath: string) => Promise<void>;
  onClearThemeImage: (slot: "bg" | "sidebar") => Promise<void>;
  onPreviewAppearance: (glassOpacity: number, bgOverlayOpacity: number) => void;
  onSaveApiKey: (apiKey: string) => Promise<void>;
  onDeleteApiKey: () => Promise<void>;
  onTestApiKey: () => Promise<string>;
  onRefreshDiagnostics: () => Promise<void>;
  onOpenPath: (path: string) => Promise<void>;
}

const MODEL_PRESETS = [
  { id: "gemini-2.5-flash", note: "Mặc định" },
  { id: "gemini-2.5-flash-lite", note: "Nhanh / tiết kiệm" },
  { id: "gemini-2.0-flash", note: "Ổn định" },
] as const;

export function SettingsView({
  settings,
  apiKeyStatus,
  diagnostics,
  diagnosticsLoading,
  customBgUrl,
  customSidebarUrl,
  onSaveSettings,
  onSetThemeImage,
  onClearThemeImage,
  onPreviewAppearance,
  onSaveApiKey,
  onDeleteApiKey,
  onTestApiKey,
  onRefreshDiagnostics,
  onOpenPath,
}: SettingsViewProps) {
  // API Key form state
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [deletingKey, setDeletingKey] = useState(false);
  const [confirmClearKey, setConfirmClearKey] = useState(false);
  const [testingKey, setTestingKey] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  // General settings draft state
  const [vaultDir, setVaultDir] = useState(settings?.vault_dir ?? "");
  const [geminiModel, setGeminiModel] = useState(
    settings?.gemini_model ?? "gemini-2.5-flash",
  );
  const [transcriptStyle, setTranscriptStyle] = useState<TranscriptStyle>(
    settings?.transcript_style ?? "standard",
  );
  const [retentionDays, setRetentionDays] = useState<number>(
    settings?.mp3_retention_days ?? 7,
  );
  const [keepFullRecording, setKeepFullRecording] = useState<boolean>(
    settings?.keep_full_recording ?? true,
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsSavedFlag, setSettingsSavedFlag] = useState(false);

  // Appearance & wallpaper state
  const [glassOpacity, setGlassOpacity] = useState<number>(
    settings?.glass_opacity ?? 52,
  );
  const [bgOverlayOpacity, setBgOverlayOpacity] = useState<number>(
    settings?.bg_overlay_opacity ?? 8,
  );
  const [themeBusySlot, setThemeBusySlot] = useState<"bg" | "sidebar" | null>(
    null,
  );
  const [savingAppearance, setSavingAppearance] = useState(false);
  const [appearanceSavedFlag, setAppearanceSavedFlag] = useState(false);

  useEffect(() => {
    if (!settings) {
      return;
    }
    setVaultDir(settings.vault_dir);
    setGeminiModel(settings.gemini_model);
    setTranscriptStyle(settings.transcript_style);
    setRetentionDays(settings.mp3_retention_days);
    setKeepFullRecording(settings.keep_full_recording ?? true);
    setGlassOpacity(settings.glass_opacity ?? 52);
    setBgOverlayOpacity(settings.bg_overlay_opacity ?? 8);
  }, [settings]);

  const appearanceDirty =
    settings !== null &&
    (glassOpacity !== (settings.glass_opacity ?? 52) ||
      bgOverlayOpacity !== (settings.bg_overlay_opacity ?? 8));

  const isDirty =
    settings !== null &&
    (vaultDir.trim() !== settings.vault_dir ||
      geminiModel.trim() !== settings.gemini_model ||
      transcriptStyle !== settings.transcript_style ||
      retentionDays !== settings.mp3_retention_days ||
      keepFullRecording !== (settings.keep_full_recording ?? true));

  const handleSaveKeySubmit = async () => {
    const trimmed = apiKeyInput.trim();
    if (!trimmed) {
      return;
    }
    setSavingKey(true);
    setTestResult(null);
    try {
      await onSaveApiKey(trimmed);
      setApiKeyInput("");
      setShowKey(false);
      setConfirmClearKey(false);
    } finally {
      setSavingKey(false);
    }
  };

  const handleDeleteKeyConfirm = async () => {
    setDeletingKey(true);
    setTestResult(null);
    try {
      await onDeleteApiKey();
      setConfirmClearKey(false);
    } finally {
      setDeletingKey(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingKey(true);
    setTestResult(null);
    try {
      const response = await onTestApiKey();
      setTestResult({
        ok: true,
        text: response || "Kết nối Gemini API thành công.",
      });
    } catch (err) {
      setTestResult({
        ok: false,
        text: formatApiError(err),
      });
    } finally {
      setTestingKey(false);
    }
  };

  const handlePickVault = async () => {
    try {
      const folder = await pickVaultFolder();
      if (folder) {
        setVaultDir(folder);
      }
    } catch {
      // Handled gracefully if dialog cancelled or outside Tauri
    }
  };

  const handlePickThemeImage = async (slot: "bg" | "sidebar") => {
    setThemeBusySlot(slot);
    try {
      const picked = await pickImageFile();
      if (picked) {
        await onSetThemeImage(slot, picked);
      }
    } catch {
      // Toast already handled by parent on backend error
    } finally {
      setThemeBusySlot(null);
    }
  };

  const handleResetThemeImage = async (slot: "bg" | "sidebar") => {
    setThemeBusySlot(slot);
    try {
      await onClearThemeImage(slot);
    } finally {
      setThemeBusySlot(null);
    }
  };

  const handleSaveAppearance = async () => {
    if (!settings) {
      return;
    }
    setSavingAppearance(true);
    setAppearanceSavedFlag(false);
    try {
      await onSaveSettings({
        ...settings,
        glass_opacity: glassOpacity,
        bg_overlay_opacity: bgOverlayOpacity,
      });
      setAppearanceSavedFlag(true);
      window.setTimeout(() => setAppearanceSavedFlag(false), 2000);
    } finally {
      setSavingAppearance(false);
    }
  };

  const handleResetAppearanceDefaults = async () => {
    setGlassOpacity(52);
    setBgOverlayOpacity(8);
    onPreviewAppearance(52, 8);
    if (!settings) {
      return;
    }
    setSavingAppearance(true);
    try {
      await onSaveSettings({
        ...settings,
        glass_opacity: 52,
        bg_overlay_opacity: 8,
      });
      setAppearanceSavedFlag(true);
      window.setTimeout(() => setAppearanceSavedFlag(false), 2000);
    } finally {
      setSavingAppearance(false);
    }
  };

  const handleSaveGeneralSettings = async () => {
    if (!settings) {
      return;
    }
    const safeDays = Math.min(365, Math.max(1, Math.round(retentionDays || 7)));
    const safeModel = geminiModel.trim() || "gemini-2.5-flash";
    setSavingSettings(true);
    setSettingsSavedFlag(false);
    try {
      await onSaveSettings({
        ...settings,
        vault_dir: vaultDir.trim(),
        gemini_model: safeModel,
        transcript_style: transcriptStyle,
        mp3_retention_days: safeDays,
        keep_full_recording: keepFullRecording,
        glass_opacity: glassOpacity,
        bg_overlay_opacity: bgOverlayOpacity,
      });
      setSettingsSavedFlag(true);
      window.setTimeout(() => setSettingsSavedFlag(false), 2000);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleResetDraft = () => {
    if (!settings) {
      return;
    }
    setVaultDir(settings.vault_dir);
    setGeminiModel(settings.gemini_model);
    setTranscriptStyle(settings.transcript_style);
    setRetentionDays(settings.mp3_retention_days);
    setKeepFullRecording(settings.keep_full_recording ?? true);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-[900px] mx-auto px-6 py-5 space-y-5">
        <header className="glass-panel rounded-2xl px-6 py-4">
          <h1 className="text-[19px] font-semibold tracking-[-0.015em] text-[var(--ink-primary)]">
            Cài đặt & Chẩn đoán
          </h1>
          <p className="text-[13px] text-[var(--ink-secondary)] mt-0.5">
            Tùy chỉnh ảnh nền & độ trong kính, quản lý Gemini API Key, thư mục Vault và chẩn đoán hệ thống.
          </p>
        </header>

        {/* Section 0: Appearance & Custom Background Images */}
        <section
          aria-label="Tùy chỉnh ảnh nền và độ trong suốt giao diện"
          className="glass-panel rounded-2xl px-6 py-5 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--ink-primary)] flex items-center gap-2">
                <ImageIcon
                  className="w-4 h-4 text-[var(--accent-primary)]"
                  strokeWidth={1.85}
                />
                Giao diện & Ảnh nền
              </h2>
              <p className="text-[12.5px] text-[var(--ink-secondary)] mt-0.5">
                Chọn ảnh nền riêng (PNG, JPG, WEBP, BMP · tối đa 15 MB) và kéo thanh trượt để xem trực tiếp độ trong của kính.
              </p>
            </div>
            <button
              type="button"
              disabled={savingAppearance}
              onClick={() => void handleResetAppearanceDefaults()}
              className="h-8 px-2.5 rounded-lg border border-white/75 bg-white/55 text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-white/80 inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.8} />
              Đặt lại độ trong
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Main Background Wallpaper */}
            <div className="rounded-xl border border-white/75 bg-white/35 p-3 space-y-2.5">
              <div className="relative h-28 rounded-lg overflow-hidden border border-white/80 bg-[#CBD6F7]">
                <img
                  src={customBgUrl || bgSakuraDefault}
                  alt="Xem trước ảnh nền chính"
                  className="w-full h-full object-cover"
                />
                <span className="absolute bottom-1.5 left-1.5 px-2 py-0.5 rounded-md bg-[#121733]/72 text-[10.5px] font-medium text-white">
                  {customBgUrl ? "Ảnh tùy chỉnh" : "Mặc định"}
                </span>
              </div>
              <div className="space-y-1.5">
                <span className="block text-[13px] font-semibold text-[var(--ink-primary)]">
                  Ảnh nền khung chính
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={themeBusySlot !== null}
                    onClick={() => void handlePickThemeImage("bg")}
                    className="h-8 px-3 rounded-lg text-[12px] font-semibold text-white btn-periwinkle inline-flex items-center gap-1.5 disabled:opacity-55"
                  >
                    {themeBusySlot === "bg" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                    ) : (
                      <FolderOpen className="w-3.5 h-3.5" strokeWidth={1.9} />
                    )}
                    Chọn ảnh...
                  </button>
                  {customBgUrl ? (
                    <button
                      type="button"
                      disabled={themeBusySlot !== null}
                      onClick={() => void handleResetThemeImage("bg")}
                      className="h-8 px-2.5 rounded-lg border border-white/80 bg-white/60 text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--accent-record)] hover:bg-white/85 disabled:opacity-55"
                    >
                      Dùng mặc định
                    </button>
                  ) : null}
                </div>
              </div>
            </div>

            {/* Sidebar Chibi / Bottom Background */}
            <div className="rounded-xl border border-white/75 bg-white/35 p-3 space-y-2.5">
              <div className="relative h-28 rounded-lg overflow-hidden border border-white/80 bg-[#161E41]">
                <img
                  src={customSidebarUrl || sidebarChibiDefault}
                  alt="Xem trước ảnh nhân vật sidebar"
                  className="w-full h-full object-cover object-center"
                />
                <span className="absolute bottom-1.5 left-1.5 px-2 py-0.5 rounded-md bg-[#121733]/72 text-[10.5px] font-medium text-white">
                  {customSidebarUrl ? "Ảnh tùy chỉnh" : "Mặc định"}
                </span>
              </div>
              <div className="space-y-1.5">
                <span className="block text-[13px] font-semibold text-[var(--ink-primary)]">
                  Ảnh nền dưới Sidebar
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={themeBusySlot !== null}
                    onClick={() => void handlePickThemeImage("sidebar")}
                    className="h-8 px-3 rounded-lg text-[12px] font-semibold text-white btn-periwinkle inline-flex items-center gap-1.5 disabled:opacity-55"
                  >
                    {themeBusySlot === "sidebar" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                    ) : (
                      <FolderOpen className="w-3.5 h-3.5" strokeWidth={1.9} />
                    )}
                    Chọn ảnh...
                  </button>
                  {customSidebarUrl ? (
                    <button
                      type="button"
                      disabled={themeBusySlot !== null}
                      onClick={() => void handleResetThemeImage("sidebar")}
                      className="h-8 px-2.5 rounded-lg border border-white/80 bg-white/60 text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--accent-record)] hover:bg-white/85 disabled:opacity-55"
                    >
                      Dùng mặc định
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5 pt-1">
            <label className="space-y-1.5 block">
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="font-semibold text-[var(--ink-primary)]">
                  Độ đặc kính (trong ↔ đục)
                </span>
                <span className="font-mono-data font-semibold text-[var(--accent-primary)]">
                  {glassOpacity}%
                </span>
              </div>
              <input
                type="range"
                min={30}
                max={92}
                step={2}
                value={glassOpacity}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  setGlassOpacity(val);
                  onPreviewAppearance(val, bgOverlayOpacity);
                }}
                className="w-full accent-[#4370EA]"
              />
              <span className="block text-[11px] text-[var(--ink-secondary)]">
                Thấp hơn để thấy rõ ảnh nền; 48–60% cân bằng nhất giữa độ trong và độ rõ chữ.
              </span>
            </label>

            <label className="space-y-1.5 block">
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="font-semibold text-[var(--ink-primary)]">
                  Lớp phủ làm dịu nền
                </span>
                <span className="font-mono-data font-semibold text-[var(--accent-primary)]">
                  {bgOverlayOpacity}%
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={60}
                step={2}
                value={bgOverlayOpacity}
                onChange={(e) => {
                  const val = Number.parseInt(e.target.value, 10);
                  setBgOverlayOpacity(val);
                  onPreviewAppearance(glassOpacity, val);
                }}
                className="w-full accent-[#4370EA]"
              />
              <span className="block text-[11px] text-[var(--ink-secondary)]">
                Tăng nhẹ nếu dùng ảnh nền quá tối hoặc nhiều chi tiết để giữ chữ dễ đọc.
              </span>
            </label>
          </div>

          <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/60">
            <span className="text-[12px] text-[var(--ink-secondary)]">
              {appearanceSavedFlag ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--accent-success)] font-medium">
                  <Check className="w-3.5 h-3.5" strokeWidth={2} />
                  Đã lưu tùy chỉnh giao diện
                </span>
              ) : appearanceDirty ? (
                "Đang xem trước trực tiếp — nhấn Lưu để giữ lại."
              ) : (
                "Ảnh nền được sao chép an toàn vào thư mục dữ liệu ứng dụng."
              )}
            </span>
            <button
              type="button"
              disabled={!appearanceDirty || savingAppearance}
              onClick={() => void handleSaveAppearance()}
              className="h-8.5 px-3.5 rounded-xl text-[12.5px] font-semibold text-white btn-periwinkle inline-flex items-center gap-1.5 disabled:opacity-45"
            >
              {savingAppearance ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                  Đang lưu...
                </>
              ) : (
                "Lưu giao diện"
              )}
            </button>
          </div>
        </section>

        {/* Section 1: Gemini API Key (Windows Credential Manager) */}
        <section
          aria-label="Gemini API Key trong Windows Credential Manager"
          className="glass-panel rounded-2xl px-6 py-5 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h2 className="text-[15px] font-semibold text-[var(--ink-primary)] flex items-center gap-2">
                <KeyRound
                  className="w-4 h-4 text-[var(--accent-primary)]"
                  strokeWidth={1.75}
                />
                Gemini API Key
              </h2>
              <p className="text-[12.5px] text-[var(--ink-secondary)] max-w-[64ch] leading-relaxed">
                Khóa chỉ được lưu trong{" "}
                <span className="font-medium text-[var(--ink-primary)]">
                  Windows Credential Manager
                </span>{" "}
                (<span className="font-mono-data text-[12px]">keyring</span>), tuyệt đối không ghi ra file cấu hình hay cơ sở dữ liệu SQLite. Nên dùng{" "}
                <span className="font-medium text-[var(--ink-primary)]">Paid Tier</span>{" "}
                cho cuộc họp công ty.
              </p>
            </div>

            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium border shrink-0"
              style={
                apiKeyStatus.configured
                  ? {
                      backgroundColor: "var(--accent-success-tint)",
                      color: "var(--accent-success)",
                      borderColor: "var(--accent-success-border)",
                    }
                  : {
                      backgroundColor: "var(--accent-warn-tint)",
                      color: "var(--accent-warn)",
                      borderColor: "var(--accent-warn-border)",
                    }
              }
            >
              {apiKeyStatus.configured ? (
                <>
                  <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.75} />
                  Đã lưu
                  {apiKeyStatus.masked_hint ? (
                    <span className="font-mono-data text-[11.5px] ml-0.5">
                      ({apiKeyStatus.masked_hint})
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  <AlertCircle className="w-3.5 h-3.5" strokeWidth={1.75} />
                  Chưa cấu hình
                </>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[260px]">
              <input
                id="settings-gemini-key"
                type={showKey ? "text" : "password"}
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && apiKeyInput.trim().length > 0) {
                    void handleSaveKeySubmit();
                  }
                }}
                placeholder={
                  apiKeyStatus.configured
                    ? "Nhập API Key mới để thay thế khóa hiện tại..."
                    : "Dán Gemini API Key (AIza...) vào đây"
                }
                aria-label="Nhập Gemini API Key"
                autoComplete="off"
                spellCheck={false}
                className="w-full h-9 pl-3 pr-9 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] font-mono-data text-[12.5px] text-[var(--ink-primary)] focus:border-[var(--accent-primary)] transition-colors duration-150"
              />
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? "Ẩn API Key" : "Hiện API Key"}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] transition-colors duration-150"
              >
                {showKey ? (
                  <EyeOff className="w-4 h-4" strokeWidth={1.75} />
                ) : (
                  <Eye className="w-4 h-4" strokeWidth={1.75} />
                )}
              </button>
            </div>

            <button
              type="button"
              disabled={savingKey || apiKeyInput.trim().length === 0}
              onClick={() => void handleSaveKeySubmit()}
              className="h-9 px-4 rounded-xl text-[13px] font-semibold text-white btn-periwinkle active:opacity-95 inline-flex items-center gap-1.5 transition-all duration-150 disabled:opacity-45"
            >
              {savingKey ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                  Đang lưu...
                </>
              ) : (
                "Lưu vào Credential Manager"
              )}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!apiKeyStatus.configured || testingKey}
                onClick={() => void handleTestConnection()}
                className="h-8 px-3 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-45"
              >
                {testingKey ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
                    Đang kiểm tra kết nối...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-primary)]" strokeWidth={1.75} />
                    Kiểm tra kết nối Gemini
                  </>
                )}
              </button>
            </div>

            {apiKeyStatus.configured ? (
              confirmClearKey ? (
                <div className="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-0.5 rounded-md border border-[var(--accent-record-border)] bg-[var(--accent-record-tint)]">
                  <span className="text-[12px] font-medium text-[var(--accent-record)]">
                    Xóa khóa khỏi Credential Manager?
                  </span>
                  <button
                    type="button"
                    disabled={deletingKey}
                    onClick={() => void handleDeleteKeyConfirm()}
                    className="h-7 px-2.5 rounded text-[12px] font-medium text-white bg-[var(--accent-record)] hover:bg-[var(--accent-record-hover)] transition-colors duration-150 disabled:opacity-60"
                  >
                    {deletingKey ? "Đang xóa..." : "Xóa khóa"}
                  </button>
                  <button
                    type="button"
                    disabled={deletingKey}
                    onClick={() => setConfirmClearKey(false)}
                    className="h-7 px-2 rounded text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-surface)]"
                  >
                    Hủy
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClearKey(true)}
                  className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--accent-record)] hover:border-[var(--accent-record-border)] hover:bg-[var(--accent-record-tint)] inline-flex items-center gap-1.5 transition-colors duration-150"
                >
                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                  Xóa khóa đã lưu
                </button>
              )
            ) : null}
          </div>

          {testResult ? (
            <div
              role="status"
              className="rounded-md border px-3.5 py-2.5 text-[12.5px] flex items-start gap-2"
              style={
                testResult.ok
                  ? {
                      backgroundColor: "var(--accent-success-tint)",
                      borderColor: "var(--accent-success-border)",
                      color: "var(--accent-success)",
                    }
                  : {
                      backgroundColor: "var(--accent-record-tint)",
                      borderColor: "var(--accent-record-border)",
                      color: "var(--accent-record)",
                    }
              }
            >
              {testResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.75} />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.75} />
              )}
              <span className="break-words">{testResult.text}</span>
            </div>
          ) : null}
        </section>

        {/* Section 2: Model, Vault Directory, Markdown Format, Retention */}
        <section
          aria-label="Cấu hình mô hình AI và xuất Markdown"
          className="glass-panel rounded-2xl px-6 py-5 space-y-5"
        >
          <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
            Mô hình AI & Lưu trữ Markdown
          </h2>

          {/* Gemini Model */}
          <div className="space-y-2">
            <label
              htmlFor="settings-gemini-model"
              className="block text-[13px] font-medium text-[var(--ink-primary)]"
            >
              Mô hình Gemini Flash
            </label>
            <input
              id="settings-gemini-model"
              type="text"
              value={geminiModel}
              onChange={(e) => setGeminiModel(e.target.value)}
              placeholder="gemini-2.5-flash"
              spellCheck={false}
              className="w-full h-9 px-3 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] font-mono-data text-[13px] text-[var(--ink-primary)] focus:border-[var(--accent-primary)] transition-colors duration-150"
            />
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {MODEL_PRESETS.map((preset) => {
                const active = geminiModel.trim() === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setGeminiModel(preset.id)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[12px] transition-colors duration-150"
                    style={
                      active
                        ? {
                            backgroundColor: "var(--accent-primary-tint)",
                            borderColor: "var(--accent-primary)",
                            color: "var(--accent-primary)",
                          }
                        : {
                            backgroundColor: "rgba(241, 245, 255, 0.78)",
                            borderColor: "var(--border-hairline)",
                            color: "var(--ink-secondary)",
                          }
                    }
                  >
                    <span className="font-mono-data font-medium">{preset.id}</span>
                    <span className="text-[11px] opacity-80">· {preset.note}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <hr className="border-0 border-t border-[var(--border-hairline)]" />

          {/* Vault Directory */}
          <div className="space-y-1.5">
            <label
              htmlFor="settings-vault-dir"
              className="block text-[13px] font-medium text-[var(--ink-primary)]"
            >
              Thư mục lưu file Markdown (.md Vault)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="settings-vault-dir"
                type="text"
                value={vaultDir}
                onChange={(e) => setVaultDir(e.target.value)}
                placeholder="Chọn thư mục chứa file .md (ví dụ thư mục Obsidian Vault)"
                spellCheck={false}
                className="flex-1 min-w-[240px] h-9 px-3 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] font-mono-data text-[12.5px] text-[var(--ink-primary)] focus:border-[var(--accent-primary)] transition-colors duration-150"
              />
              <button
                type="button"
                onClick={() => void handlePickVault()}
                className="h-9 px-3 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[12.5px] font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] inline-flex items-center gap-1.5 transition-colors duration-150"
              >
                <FolderOpen className="w-4 h-4 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                Chọn thư mục...
              </button>
              <button
                type="button"
                disabled={!vaultDir.trim()}
                onClick={() => void onOpenPath(vaultDir.trim())}
                className="h-9 px-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--border-strong)] transition-colors duration-150 disabled:opacity-45"
              >
                Mở
              </button>
            </div>
            <p className="text-[12px] text-[var(--ink-secondary)]">
              File xuất ra đặt tên chuẩn{" "}
              <span className="font-mono-data text-[11.5px]">
                YYYY-MM-DD_HHmm_&lt;slug-tieu-de&gt;.md
              </span>
              .
            </p>
          </div>

          <hr className="border-0 border-t border-[var(--border-hairline)]" />

          {/* Transcript Format */}
          <div className="space-y-2">
            <span className="block text-[13px] font-medium text-[var(--ink-primary)]">
              Định dạng phần Full Transcript trong file .md
            </span>
            <div
              role="radiogroup"
              aria-label="Chọn định dạng xuất Transcript"
              className="grid grid-cols-1 md:grid-cols-2 gap-3"
            >
              <button
                type="button"
                role="radio"
                aria-checked={transcriptStyle === "standard"}
                onClick={() => setTranscriptStyle("standard")}
                className="text-left p-3.5 rounded-md border transition-colors duration-150"
                style={
                  transcriptStyle === "standard"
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
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[13px] font-semibold"
                    style={{
                      color:
                        transcriptStyle === "standard"
                          ? "var(--accent-primary)"
                          : "var(--ink-primary)",
                    }}
                  >
                    Standard Markdown
                  </span>
                  <span className="font-mono-data text-[11px] text-[var(--ink-secondary)]">
                    ## Full Transcript
                  </span>
                </div>
                <p className="text-[12px] text-[var(--ink-secondary)] mt-1 leading-snug">
                  Mục phẳng ở cuối file. Hiển thị chuẩn trên VS Code, GitHub và mọi trình đọc Markdown.
                </p>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={transcriptStyle === "obsidian_callout"}
                onClick={() => setTranscriptStyle("obsidian_callout")}
                className="text-left p-3.5 rounded-md border transition-colors duration-150"
                style={
                  transcriptStyle === "obsidian_callout"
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
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[13px] font-semibold"
                    style={{
                      color:
                        transcriptStyle === "obsidian_callout"
                          ? "var(--accent-primary)"
                          : "var(--ink-primary)",
                    }}
                  >
                    Obsidian Callout
                  </span>
                  <span className="font-mono-data text-[11px] text-[var(--ink-secondary)]">
                    &gt; [!note]-
                  </span>
                </div>
                <p className="text-[12px] text-[var(--ink-secondary)] mt-1 leading-snug">
                  Gập gọn transcript bằng cú pháp Callout của Obsidian (không dùng thẻ HTML &lt;details&gt;).
                </p>
              </button>
            </div>
          </div>

          <hr className="border-0 border-t border-[var(--border-hairline)]" />

          {/* Keep Full Playback Recording */}
          <label className="flex items-start justify-between gap-4 cursor-pointer rounded-xl border border-white/75 bg-white/38 px-4 py-3 hover:bg-white/56 transition-colors duration-150">
            <div className="space-y-0.5 flex-1 min-w-0">
              <span className="block text-[13px] font-semibold text-[var(--ink-primary)]">
                Giữ lại bản ghi âm đầy đủ để nghe lại (full.mp3)
              </span>
              <span className="block text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                Sau khi bóc băng xong, trộn gọn 2 kênh mic + loa thành 1 file{" "}
                <span className="font-mono-data">full.mp3</span> (16kHz Mono 32kbps ≈ 14 MB/giờ) và xóa file PCM thô. Nút phát audio chỉ nạp khi bạn bấm mở nên không tốn RAM khi đọc ghi chú.
              </span>
            </div>
            <input
              type="checkbox"
              checked={keepFullRecording}
              onChange={(e) => setKeepFullRecording(e.target.checked)}
              className="mt-1 w-4 h-4 accent-[#4370EA] shrink-0"
            />
          </label>

          {/* MP3 Retention Days */}
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1 flex-1 min-w-[240px]">
              <label
                htmlFor="settings-retention-days"
                className="block text-[13px] font-medium text-[var(--ink-primary)]"
              >
                Thời gian giữ các đoạn MP3 tạm (ngày)
              </label>
              <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                File PCM gốc (<span className="font-mono-data">mic.pcm</span>,{" "}
                <span className="font-mono-data">sys.pcm</span>) chỉ tự động dọn sau khi mọi chunk của phiên đạt{" "}
                <span className="font-mono-data">completed</span>. Các đoạn MP3 nén (16kHz, 32kbps) được giữ để chạy lại AI trong số ngày này.
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <input
                id="settings-retention-days"
                type="number"
                min={1}
                max={365}
                value={retentionDays}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  setRetentionDays(Number.isNaN(parsed) ? 1 : parsed);
                }}
                className="w-20 h-9 px-2.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-strong)] font-mono-data text-[13px] text-right text-[var(--ink-primary)] focus:border-[var(--accent-primary)]"
              />
              <span className="text-[12.5px] text-[var(--ink-secondary)]">ngày</span>
            </div>
          </div>

          {/* Save Bar */}
          <div className="pt-3 border-t border-[var(--border-hairline)] flex flex-wrap items-center justify-between gap-3">
            <span className="text-[12px] text-[var(--ink-secondary)]">
              {settingsSavedFlag ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--accent-success)] font-medium">
                  <Check className="w-3.5 h-3.5" strokeWidth={2} />
                  Đã lưu thay đổi cài đặt
                </span>
              ) : isDirty ? (
                "Có thay đổi chưa được lưu."
              ) : (
                "Tất cả cài đặt đã được đồng bộ."
              )}
            </span>

            <div className="flex items-center gap-2">
              {isDirty ? (
                <button
                  type="button"
                  disabled={savingSettings}
                  onClick={handleResetDraft}
                  className="h-9 px-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] transition-colors duration-150"
                >
                  Hoàn tác
                </button>
              ) : null}
              <button
                type="button"
                disabled={!isDirty || savingSettings}
                onClick={() => void handleSaveGeneralSettings()}
                className="h-9 px-4 rounded-xl text-[13px] font-semibold text-white btn-periwinkle active:opacity-95 inline-flex items-center gap-1.5 transition-all duration-150 disabled:opacity-45"
              >
                {savingSettings ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                    Đang lưu...
                  </>
                ) : (
                  "Lưu cài đặt"
                )}
              </button>
            </div>
          </div>
        </section>

        {/* Section 3: System Diagnostics */}
        <section
          aria-label="Chẩn đoán hệ thống"
          className="glass-panel rounded-2xl px-6 py-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
              Chẩn đoán hệ thống
            </h2>
            <button
              type="button"
              disabled={diagnosticsLoading}
              onClick={() => void onRefreshDiagnostics()}
              className="h-8 px-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--border-strong)] inline-flex items-center gap-1.5 transition-colors duration-150 disabled:opacity-55"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${diagnosticsLoading ? "animate-spin" : ""}`}
                strokeWidth={1.75}
              />
              Kiểm tra lại
            </button>
          </div>

          <dl className="divide-y divide-[var(--border-hairline)] border-t border-b border-[var(--border-hairline)] text-[13px]">
            <div className="py-3 flex flex-wrap items-center justify-between gap-3">
              <dt className="flex items-center gap-2 font-medium text-[var(--ink-primary)]">
                <Terminal className="w-4 h-4 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                FFmpeg (nén MP3 16kHz 32kbps & nhập file)
              </dt>
              <dd className="text-right">
                {diagnostics?.ffmpeg_available ? (
                  <div className="space-y-0.5">
                    <span
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium"
                      style={{ color: "var(--accent-success)" }}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                      Sẵn sàng
                    </span>
                    {diagnostics.ffmpeg_version ? (
                      <p className="font-mono-data text-[11.5px] text-[var(--ink-secondary)] max-w-[380px] truncate">
                        {diagnostics.ffmpeg_version}
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    <span
                      className="inline-flex items-center gap-1.5 text-[12.5px] font-medium"
                      style={{ color: "var(--accent-record)" }}
                    >
                      <AlertCircle className="w-3.5 h-3.5" strokeWidth={1.75} />
                      Chưa phát hiện FFmpeg
                    </span>
                    <p className="text-[11.5px] text-[var(--ink-secondary)]">
                      Cài đặt FFmpeg vào PATH Windows hoặc đặt sidecar kèm ứng dụng.
                    </p>
                  </div>
                )}
              </dd>
            </div>

            <div className="py-3 flex flex-wrap items-center justify-between gap-3">
              <dt className="flex items-center gap-2 font-medium text-[var(--ink-primary)]">
                <ShieldCheck className="w-4 h-4 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                Windows Credential Manager (Gemini API Key)
              </dt>
              <dd>
                {diagnostics?.api_key_configured || apiKeyStatus.configured ? (
                  <span
                    className="inline-flex items-center gap-1.5 text-[12.5px] font-medium"
                    style={{ color: "var(--accent-success)" }}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                    Đã cấu hình
                  </span>
                ) : (
                  <span
                    className="inline-flex items-center gap-1.5 text-[12.5px] font-medium"
                    style={{ color: "var(--accent-warn)" }}
                  >
                    <AlertCircle className="w-3.5 h-3.5" strokeWidth={1.75} />
                    Chưa thiết lập
                  </span>
                )}
              </dd>
            </div>

            <div className="py-3 flex flex-wrap items-center justify-between gap-3">
              <dt className="flex items-center gap-2 font-medium text-[var(--ink-primary)]">
                <HardDrive className="w-4 h-4 text-[var(--ink-secondary)]" strokeWidth={1.75} />
                Đường dẫn Vault hiện tại
              </dt>
              <dd className="font-mono-data text-[12px] text-[var(--ink-secondary)] max-w-[420px] truncate">
                {diagnostics?.vault_dir || settings?.vault_dir || "(Chưa cấu hình)"}
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  );
}
