import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import {
  IDLE_RECORDING_STATUS,
  deleteApiKey,
  deleteSession,
  formatApiError,
  getApiKeyStatus,
  getDiagnostics,
  getRecordingStatus,
  getSessionDetail,
  getSettings,
  importAudioFile,
  isTauriRuntime,
  listAudioDevices,
  listSessions,
  onNativeFileDrop,
  onPipelineProgress,
  onRecordingStatus,
  onRecordingStopped,
  onSessionsUpdated,
  openPathInOs,
  openWindowsMicSettings,
  pauseRecording,
  pickAudioFile,
  renameSession,
  reprocessSession,
  resumeRecording,
  retryChunk,
  saveApiKey,
  saveSettings,
  startRecording,
  stopRecording,
  testApiKey,
} from "./api";
import bgSakuraTwilight from "./assets/bg-sakura-twilight.png";
import { SessionView } from "./components/SessionView";
import { SettingsView } from "./components/SettingsView";
import { Sidebar, type CategoryFilter } from "./components/Sidebar";
import { StudioView } from "./components/StudioView";
import type {
  ApiKeyStatus,
  AppSettings,
  AudioDevicesSnapshot,
  DeviceSelection,
  PipelineProgressEvent,
  RecordingStatusEvent,
  SessionCategory,
  SessionDetail,
  SessionRecord,
  SystemDiagnostics,
} from "./types";

type ActiveView =
  | { kind: "studio" }
  | { kind: "session"; sessionId: string }
  | { kind: "settings" };

type ToastTone = "info" | "success" | "error";

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

const SUPPORTED_AUDIO_EXTS = new Set([
  "mp3",
  "wav",
  "m4a",
  "mp4",
  "mkv",
  "ogg",
  "flac",
  "webm",
  "pcm",
]);

function hasSupportedMediaExt(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) {
    return false;
  }
  const ext = filePath.slice(dot + 1).toLowerCase();
  return SUPPORTED_AUDIO_EXTS.has(ext);
}

function titleFromFilePath(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  const fileName = parts[parts.length - 1] ?? "Bài giảng nhập sẵn";
  const withoutExt = fileName.replace(/\.[^.]+$/, "");
  const cleaned = withoutExt.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || "Bài giảng nhập sẵn";
}

export function App() {
  const [activeView, setActiveView] = useState<ActiveView>({ kind: "studio" });
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");

  const [selectedDetail, setSelectedDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [recordingStatus, setRecordingStatus] = useState<RecordingStatusEvent>(
    IDLE_RECORDING_STATUS,
  );
  const [pipelineBySession, setPipelineBySession] = useState<
    Record<string, PipelineProgressEvent>
  >({});

  const [devices, setDevices] = useState<AudioDevicesSnapshot>({
    mics: [],
    speakers: [],
  });
  const [devicesLoading, setDevicesLoading] = useState(false);

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [apiKeyStatus, setApiKeyStatus] = useState<ApiKeyStatus>({
    configured: false,
    masked_hint: null,
  });
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);

  const [studioTitle, setStudioTitle] = useState("");
  const [studioCategory, setStudioCategory] = useState<SessionCategory>("meeting");
  const [studioBusy, setStudioBusy] = useState<
    "start" | "pause" | "resume" | "stop" | "import" | null
  >(null);
  const [studioError, setStudioError] = useState<string | null>(null);
  const [fileDragHover, setFileDragHover] = useState(false);
  const [retryingChunkId, setRetryingChunkId] = useState<string | null>(null);
  const [reprocessing, setReprocessing] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const toastCounterRef = useRef<number>(1);
  const activeViewRef = useRef<ActiveView>(activeView);
  const selectedDetailIdRef = useRef<string | null>(null);
  const sessionsRef = useRef<SessionRecord[]>(sessions);
  const filterRef = useRef<{ query: string; category: CategoryFilter }>({
    query: "",
    category: "all",
  });
  const studioDraftRef = useRef<{
    title: string;
    category: SessionCategory;
    recordingState: RecordingStatusEvent["state"];
    busy: "start" | "pause" | "resume" | "stop" | "import" | null;
  }>({
    title: "",
    category: "meeting",
    recordingState: "idle",
    busy: null,
  });

  activeViewRef.current = activeView;
  selectedDetailIdRef.current = selectedDetail?.session.id ?? null;
  sessionsRef.current = sessions;
  filterRef.current = { query: debouncedQuery, category: categoryFilter };
  studioDraftRef.current = {
    title: studioTitle,
    category: studioCategory,
    recordingState: recordingStatus.state,
    busy: studioBusy,
  };

  const inTauri = isTauriRuntime();

  const notify = useCallback((message: string, tone: ToastTone = "info") => {
    const id = toastCounterRef.current;
    toastCounterRef.current += 1;
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const fetchSessions = useCallback(
    async (query: string, category: CategoryFilter, silent = false) => {
      if (!silent) {
        setSessionsLoading(true);
      }
      try {
        const list = await listSessions(
          query,
          category === "all" ? undefined : category,
        );
        setSessions(list);
      } catch (err) {
        if (!silent) {
          notify(`Không thể tải danh sách phiên: ${formatApiError(err)}`, "error");
        }
      } finally {
        if (!silent) {
          setSessionsLoading(false);
        }
      }
    },
    [notify],
  );

  const fetchSessionDetail = useCallback(
    async (sessionId: string, silent = false) => {
      if (!silent) {
        setDetailLoading(true);
      }
      try {
        const detail = await getSessionDetail(sessionId);
        // Only apply if this session is still the selected one
        if (
          activeViewRef.current.kind === "session" &&
          activeViewRef.current.sessionId === sessionId
        ) {
          setSelectedDetail(detail);
        }
      } catch (err) {
        if (!silent) {
          notify(`Không thể đọc chi tiết phiên: ${formatApiError(err)}`, "error");
          setSelectedDetail(null);
        }
      } finally {
        if (!silent) {
          setDetailLoading(false);
        }
      }
    },
    [notify],
  );

  const refreshDevices = useCallback(async () => {
    setDevicesLoading(true);
    try {
      const snapshot = await listAudioDevices();
      setDevices(snapshot);
    } catch (err) {
      notify(`Không thể liệt kê thiết bị âm thanh: ${formatApiError(err)}`, "error");
    } finally {
      setDevicesLoading(false);
    }
  }, [notify]);

  const refreshDiagnostics = useCallback(async () => {
    setDiagnosticsLoading(true);
    try {
      const [diag, keyStatus] = await Promise.all([
        getDiagnostics(),
        getApiKeyStatus(),
      ]);
      setDiagnostics(diag);
      setApiKeyStatus(keyStatus);
    } catch (err) {
      notify(`Không thể kiểm tra chẩn đoán hệ thống: ${formatApiError(err)}`, "error");
    } finally {
      setDiagnosticsLoading(false);
    }
  }, [notify]);

  // Debounce live FTS5 search input
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 200);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchQuery]);

  // Re-query sessions whenever debounced search or category changes
  useEffect(() => {
    void fetchSessions(debouncedQuery, categoryFilter);
  }, [debouncedQuery, categoryFilter, fetchSessions]);

  // Initial app bootstrap (settings, devices, recording status, key status, diagnostics)
  useEffect(() => {
    let cancelled = false;

    const bootstrap = async () => {
      const [statusRes, settingsRes, keyRes, diagRes, devRes] =
        await Promise.allSettled([
          getRecordingStatus(),
          getSettings(),
          getApiKeyStatus(),
          getDiagnostics(),
          listAudioDevices(),
        ]);

      if (cancelled) {
        return;
      }

      if (statusRes.status === "fulfilled") {
        setRecordingStatus(statusRes.value);
      }
      if (settingsRes.status === "fulfilled") {
        setSettings(settingsRes.value);
      }
      if (keyRes.status === "fulfilled") {
        setApiKeyStatus(keyRes.value);
      }
      if (diagRes.status === "fulfilled") {
        setDiagnostics(diagRes.value);
      }
      if (devRes.status === "fulfilled") {
        setDevices(devRes.value);
      }
    };

    void bootstrap();

    return () => {
      cancelled = true;
    };
  }, []);

  // Load session detail when switching to a session
  useEffect(() => {
    if (activeView.kind !== "session") {
      return;
    }
    const targetId = activeView.sessionId;
    if (selectedDetailIdRef.current !== targetId) {
      setSelectedDetail(null);
      void fetchSessionDetail(targetId, false);
    } else {
      void fetchSessionDetail(targetId, true);
    }
  }, [activeView, fetchSessionDetail]);

  // Subscribe to Tauri push events
  useEffect(() => {
    let active = true;
    const unlisteners: (() => void)[] = [];

    const subscribe = async () => {
      try {
        const unlistenRec = await onRecordingStatus((event) => {
          if (!active) {
            return;
          }
          setRecordingStatus(event);
        });
        if (active) {
          unlisteners.push(unlistenRec);
        } else {
          unlistenRec();
        }

        const unlistenPipe = await onPipelineProgress((event) => {
          if (!active) {
            return;
          }
          setPipelineBySession((prev) => ({
            ...prev,
            [event.session_id]: event,
          }));

          const stageLower = event.stage.toLowerCase();
          if (stageLower === "completed" || stageLower === "done") {
            notify(event.message || "Đã hoàn tất xử lý AI và xuất file Markdown.", "success");
          } else if (stageLower === "failed") {
            notify(event.message || "Pipeline AI gặp lỗi. Bạn có thể bấm thử lại từng chunk.", "error");
          }

          if (
            stageLower.includes("complete") ||
            stageLower.includes("done") ||
            stageLower.includes("fail") ||
            stageLower.includes("error")
          ) {
            void fetchSessions(
              filterRef.current.query,
              filterRef.current.category,
              true,
            );
            if (
              activeViewRef.current.kind === "session" &&
              activeViewRef.current.sessionId === event.session_id
            ) {
              void fetchSessionDetail(event.session_id, true);
            }
          }
        });
        if (active) {
          unlisteners.push(unlistenPipe);
        } else {
          unlistenPipe();
        }

        const unlistenSessions = await onSessionsUpdated((updatedId) => {
          if (!active) {
            return;
          }
          void fetchSessions(
            filterRef.current.query,
            filterRef.current.category,
            true,
          );
          if (
            activeViewRef.current.kind === "session" &&
            (!updatedId || activeViewRef.current.sessionId === updatedId)
          ) {
            void fetchSessionDetail(activeViewRef.current.sessionId, true);
          }
        });
        if (active) {
          unlisteners.push(unlistenSessions);
        } else {
          unlistenSessions();
        }
        const unlistenStopped = await onRecordingStopped((stoppedSessionId) => {
          if (!active) {
            return;
          }
          setRecordingStatus(IDLE_RECORDING_STATUS);
          setStudioTitle("");
          setActiveView({ kind: "session", sessionId: stoppedSessionId });
          void fetchSessions(
            filterRef.current.query,
            filterRef.current.category,
            true,
          );
          void fetchSessionDetail(stoppedSessionId, true);
        });
        if (active) {
          unlisteners.push(unlistenStopped);
        } else {
          unlistenStopped();
        }

        const unlistenDrop = await onNativeFileDrop({
          onHoverChange: (hovering) => {
            if (!active) {
              return;
            }
            setFileDragHover(hovering);
          },
          onDrop: (paths) => {
            if (!active) {
              return;
            }
            const draft = studioDraftRef.current;
            if (draft.recordingState !== "idle" || draft.busy !== null) {
              notify("Hãy dừng ghi âm hoặc đợi tác vụ hiện tại xong trước khi thả file.", "info");
              return;
            }
            const matchedPath = paths.find(hasSupportedMediaExt);
            if (!matchedPath) {
              notify(
                "Định dạng file chưa được hỗ trợ. Hãy thả file .mp3, .wav, .m4a, .mp4, .mkv, .ogg hoặc .flac.",
                "error",
              );
              return;
            }
            const effectiveTitle =
              draft.title.trim() || titleFromFilePath(matchedPath);
            setStudioBusy("import");
            void importAudioFile(matchedPath, effectiveTitle, draft.category)
              .then((detail) => {
                setStudioTitle("");
                setSelectedDetail(detail);
                setActiveView({ kind: "session", sessionId: detail.session.id });
                void fetchSessions(
                  filterRef.current.query,
                  filterRef.current.category,
                  true,
                );
                notify(
                  `Đã nhập "${effectiveTitle}" và khởi chạy pipeline AI.`,
                  "success",
                );
              })
              .catch((err) => {
                notify(
                  `Không thể nhập file âm thanh: ${formatApiError(err)}`,
                  "error",
                );
              })
              .finally(() => {
                setStudioBusy(null);
              });
          },
        });
        if (active) {
          unlisteners.push(unlistenDrop);
        } else {
          unlistenDrop();
        }
      } catch {
        // Ignore subscription errors outside Tauri runtime
      }
    };

    void subscribe();

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [fetchSessionDetail, fetchSessions, notify]);

  // Global keyboard shortcuts (Ctrl+K search, Ctrl+N studio, Ctrl+, settings)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (key === "n") {
        event.preventDefault();
        setActiveView({ kind: "studio" });
      } else if (event.key === ",") {
        event.preventDefault();
        setActiveView({ kind: "settings" });
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Studio actions
  const handleUpdateDeviceSelection = useCallback(
    async (kind: "mic" | "sys", selection: DeviceSelection) => {
      const base: AppSettings = settings ?? {
        vault_dir: "",
        gemini_model: "gemini-2.5-flash",
        transcript_style: "standard",
        mp3_retention_days: 7,
        mic_selection: { mode: "system_default" },
        sys_selection: { mode: "system_default" },
      };

      const next: AppSettings =
        kind === "mic"
          ? { ...base, mic_selection: selection }
          : { ...base, sys_selection: selection };

      setSettings(next);
      try {
        const saved = await saveSettings(next);
        setSettings(saved);
        notify(
          selection.mode === "system_default"
            ? `Đã chuyển ${kind === "mic" ? "Micro" : "Loa hệ thống"} sang System Default.`
            : `Đã cố định ${kind === "mic" ? "Micro" : "Loa hệ thống"}: ${selection.name}.`,
          "info",
        );
      } catch (err) {
        setSettings(base);
        notify(`Không thể lưu cấu hình thiết bị: ${formatApiError(err)}`, "error");
      }
    },
    [notify, settings],
  );

  const handleStartRecording = useCallback(
    async (title: string, category: SessionCategory) => {
      setStudioBusy("start");
      setStudioError(null);
      try {
        const created = await startRecording(title, category);
        const status = await getRecordingStatus();
        setRecordingStatus(status);
        void fetchSessions(filterRef.current.query, filterRef.current.category, true);
        notify(`Đang ghi âm "${created.title}".`, "success");
      } catch (err) {
        const msg = formatApiError(err);
        setStudioError(msg);
        notify(`Không thể bắt đầu ghi âm: ${msg}`, "error");
      } finally {
        setStudioBusy(null);
      }
    },
    [fetchSessions, notify],
  );

  const handleOpenWindowsMicSettings = useCallback(async () => {
    try {
      await openWindowsMicSettings();
    } catch (err) {
      notify(
        `Không thể mở Cài đặt quyền Micro Windows: ${formatApiError(err)}`,
        "error",
      );
    }
  }, [notify]);

  const handlePauseRecording = useCallback(async () => {
    setStudioBusy("pause");
    try {
      const status = await pauseRecording();
      setRecordingStatus(status);
      notify("Đã tạm dừng ghi âm.", "info");
    } catch (err) {
      notify(`Không thể tạm dừng: ${formatApiError(err)}`, "error");
    } finally {
      setStudioBusy(null);
    }
  }, [notify]);

  const handleResumeRecording = useCallback(async () => {
    setStudioBusy("resume");
    try {
      const status = await resumeRecording();
      setRecordingStatus(status);
      notify("Đã tiếp tục ghi âm.", "info");
    } catch (err) {
      notify(`Không thể tiếp tục ghi âm: ${formatApiError(err)}`, "error");
    } finally {
      setStudioBusy(null);
    }
  }, [notify]);

  const handleStopRecording = useCallback(async () => {
    setStudioBusy("stop");
    try {
      const detail = await stopRecording();
      setRecordingStatus(IDLE_RECORDING_STATUS);
      setStudioTitle("");
      setSelectedDetail(detail);
      setActiveView({ kind: "session", sessionId: detail.session.id });
      void fetchSessions(filterRef.current.query, filterRef.current.category, true);
      notify("Đã chốt file ghi âm và đưa vào hàng đợi xử lý AI.", "success");
    } catch (err) {
      notify(`Lỗi khi dừng ghi âm: ${formatApiError(err)}`, "error");
    } finally {
      setStudioBusy(null);
    }
  }, [fetchSessions, notify]);

  const handleImportAudioFile = useCallback(
    async (titleInput: string, category: SessionCategory) => {
      try {
        const filePath = await pickAudioFile();
        if (!filePath) {
          return;
        }
        const effectiveTitle = titleInput || titleFromFilePath(filePath);
        setStudioBusy("import");
        const detail = await importAudioFile(filePath, effectiveTitle, category);
        setStudioTitle("");
        setSelectedDetail(detail);
        setActiveView({ kind: "session", sessionId: detail.session.id });
        void fetchSessions(filterRef.current.query, filterRef.current.category, true);
        notify(`Đã nhập "${effectiveTitle}" và khởi chạy pipeline AI.`, "success");
      } catch (err) {
        notify(`Không thể nhập file âm thanh: ${formatApiError(err)}`, "error");
      } finally {
        setStudioBusy(null);
      }
    },
    [fetchSessions, notify],
  );

  // Session actions
  const handleRenameSession = useCallback(
    async (sessionId: string, newTitle: string) => {
      try {
        const updated = await renameSession(sessionId, newTitle);
        setSelectedDetail(updated);
        void fetchSessions(filterRef.current.query, filterRef.current.category, true);
        notify("Đã cập nhật tiêu đề phiên.", "success");
      } catch (err) {
        notify(`Không thể đổi tên phiên: ${formatApiError(err)}`, "error");
        throw err;
      }
    },
    [fetchSessions, notify],
  );

  const handleRetryChunk = useCallback(
    async (sessionId: string, chunkId: string) => {
      setRetryingChunkId(chunkId);
      try {
        const updated = await retryChunk(sessionId, chunkId);
        setSelectedDetail(updated);
        void fetchSessions(filterRef.current.query, filterRef.current.category, true);
        notify("Đã đưa chunk vào hàng đợi thử lại...", "info");
      } catch (err) {
        notify(`Thử lại chunk thất bại: ${formatApiError(err)}`, "error");
        void fetchSessionDetail(sessionId, true);
      } finally {
        setRetryingChunkId(null);
      }
    },
    [fetchSessionDetail, fetchSessions, notify],
  );

  const handleReprocessSession = useCallback(
    async (sessionId: string) => {
      setReprocessing(true);
      try {
        const updated = await reprocessSession(sessionId);
        setSelectedDetail(updated);
        void fetchSessions(filterRef.current.query, filterRef.current.category, true);
        notify("Đã khởi chạy lại pipeline AI cho phiên này.", "info");
      } catch (err) {
        notify(`Không thể chạy lại phiên: ${formatApiError(err)}`, "error");
      } finally {
        setReprocessing(false);
      }
    },
    [fetchSessions, notify],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      setDeleting(true);
      try {
        await deleteSession(sessionId);
        setSelectedDetail(null);
        setPipelineBySession((prev) => {
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
        setSessions(remaining);
        const nextSession = remaining[0];
        if (nextSession) {
          setActiveView({ kind: "session", sessionId: nextSession.id });
        } else {
          setActiveView({ kind: "studio" });
        }
        notify("Đã xóa phiên ghi âm.", "info");
      } catch (err) {
        notify(`Không thể xóa phiên: ${formatApiError(err)}`, "error");
      } finally {
        setDeleting(false);
      }
    },
    [notify],
  );

  const handleOpenPath = useCallback(
    async (path: string) => {
      try {
        await openPathInOs(path);
      } catch (err) {
        notify(`Không thể mở đường dẫn: ${formatApiError(err)}`, "error");
      }
    },
    [notify],
  );

  // Settings actions
  const handleSaveSettings = useCallback(
    async (next: AppSettings) => {
      try {
        const saved = await saveSettings(next);
        setSettings(saved);
        void refreshDiagnostics();
        notify("Đã lưu cài đặt ứng dụng.", "success");
      } catch (err) {
        notify(`Không thể lưu cài đặt: ${formatApiError(err)}`, "error");
        throw err;
      }
    },
    [notify, refreshDiagnostics],
  );

  const handleSaveApiKey = useCallback(
    async (apiKey: string) => {
      try {
        const status = await saveApiKey(apiKey);
        setApiKeyStatus(status);
        void refreshDiagnostics();
        notify("Đã lưu Gemini API Key vào Windows Credential Manager.", "success");
      } catch (err) {
        notify(`Không thể lưu API Key: ${formatApiError(err)}`, "error");
        throw err;
      }
    },
    [notify, refreshDiagnostics],
  );

  const handleDeleteApiKey = useCallback(async () => {
    try {
      const status = await deleteApiKey();
      setApiKeyStatus(status);
      void refreshDiagnostics();
      notify("Đã xóa Gemini API Key khỏi Windows Credential Manager.", "info");
    } catch (err) {
      notify(`Không thể xóa API Key: ${formatApiError(err)}`, "error");
      throw err;
    }
  }, [notify, refreshDiagnostics]);

  const activeSessionProgress =
    activeView.kind === "session"
      ? pipelineBySession[activeView.sessionId] ?? null
      : null;

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* Graceful Preview Notice when opened outside Tauri */}
      {!inTauri ? (
        <div
          role="status"
          className="shrink-0 px-4 py-1.5 bg-[var(--accent-warn-tint)] border-b border-[var(--accent-warn-border)] text-[12px] text-[#764306] flex items-center justify-center gap-2"
        >
          <Info className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
          <span>
            Đang xem giao diện trên trình duyệt web. Để thu âm WASAPI, lưu Windows Credential Manager và chạy FFmpeg, hãy khởi chạy ứng dụng Tauri desktop.
          </span>
        </div>
      ) : null}

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <Sidebar
          sessions={sessions}
          loading={sessionsLoading}
          activeView={activeView.kind}
          selectedSessionId={
            activeView.kind === "session" ? activeView.sessionId : null
          }
          searchQuery={searchQuery}
          categoryFilter={categoryFilter}
          recordingStatus={recordingStatus}
          apiKeyStatus={apiKeyStatus}
          searchInputRef={searchInputRef}
          onSearchChange={setSearchQuery}
          onCategoryFilterChange={setCategoryFilter}
          onSelectStudio={() => setActiveView({ kind: "studio" })}
          onSelectSession={(sessionId) =>
            setActiveView({ kind: "session", sessionId })
          }
          onSelectSettings={() => {
            setActiveView({ kind: "settings" });
            void refreshDiagnostics();
          }}
        />

        <main
          className="flex-1 min-w-0 h-full overflow-hidden bg-cover bg-center"
          style={{
            backgroundColor: "var(--bg-canvas)",
            backgroundImage: `url(${bgSakuraTwilight})`,
          }}
        >
          {activeView.kind === "studio" ? (
            <StudioView
              title={studioTitle}
              category={studioCategory}
              recordingStatus={recordingStatus}
              devices={devices}
              devicesLoading={devicesLoading}
              settings={settings}
              apiKeyStatus={apiKeyStatus}
              busyAction={studioBusy}
              startError={studioError}
              fileDragHover={fileDragHover}
              onTitleChange={setStudioTitle}
              onCategoryChange={setStudioCategory}
              onRefreshDevices={refreshDevices}
              onUpdateDeviceSelection={handleUpdateDeviceSelection}
              onStartRecording={handleStartRecording}
              onPauseRecording={handlePauseRecording}
              onResumeRecording={handleResumeRecording}
              onStopRecording={handleStopRecording}
              onImportAudioFile={handleImportAudioFile}
              onDismissStartError={() => setStudioError(null)}
              onOpenWindowsMicSettings={handleOpenWindowsMicSettings}
              onOpenSettings={() => {
                setActiveView({ kind: "settings" });
                void refreshDiagnostics();
              }}
            />
          ) : activeView.kind === "session" ? (
            <SessionView
              detail={selectedDetail}
              loading={detailLoading}
              pipelineProgress={activeSessionProgress}
              apiKeyConfigured={apiKeyStatus.configured}
              retryingChunkId={retryingChunkId}
              reprocessing={reprocessing}
              deleting={deleting}
              onRenameSession={handleRenameSession}
              onRetryChunk={handleRetryChunk}
              onReprocessSession={handleReprocessSession}
              onDeleteSession={handleDeleteSession}
              onOpenPath={handleOpenPath}
              onOpenSettings={() => {
                setActiveView({ kind: "settings" });
                void refreshDiagnostics();
              }}
              onOpenStudio={() => setActiveView({ kind: "studio" })}
              onNotify={notify}
            />
          ) : (
            <SettingsView
              settings={settings}
              apiKeyStatus={apiKeyStatus}
              diagnostics={diagnostics}
              diagnosticsLoading={diagnosticsLoading}
              onSaveSettings={handleSaveSettings}
              onSaveApiKey={handleSaveApiKey}
              onDeleteApiKey={handleDeleteApiKey}
              onTestApiKey={testApiKey}
              onRefreshDiagnostics={refreshDiagnostics}
              onOpenPath={handleOpenPath}
            />
          )}
        </main>
      </div>

      {/* Bottom-right Toast Notifications */}
      {toasts.length > 0 ? (
        <div
          aria-live="polite"
          aria-label="Thông báo hệ thống"
          className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-[380px] pointer-events-none"
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              role={toast.tone === "error" ? "alert" : "status"}
              className="pointer-events-auto toast-surface rounded-lg px-3.5 py-2.5 flex items-start gap-2.5 text-[12.5px] leading-snug"
            >
              {toast.tone === "success" ? (
                <CheckCircle2
                  className="w-4 h-4 shrink-0 mt-0.5"
                  strokeWidth={1.75}
                  style={{ color: "var(--accent-success)" }}
                />
              ) : toast.tone === "error" ? (
                <AlertCircle
                  className="w-4 h-4 shrink-0 mt-0.5"
                  strokeWidth={1.75}
                  style={{ color: "var(--accent-record)" }}
                />
              ) : (
                <Info
                  className="w-4 h-4 shrink-0 mt-0.5"
                  strokeWidth={1.75}
                  style={{ color: "var(--accent-primary)" }}
                />
              )}
              <span className="flex-1 text-[var(--ink-primary)] break-words">
                {toast.message}
              </span>
              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                aria-label="Đóng thông báo"
                className="p-0.5 rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] transition-colors duration-150 shrink-0"
              >
                <X className="w-3.5 h-3.5" strokeWidth={1.75} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default App;
