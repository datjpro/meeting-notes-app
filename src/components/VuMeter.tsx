import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Mic, RefreshCw, Volume2 } from "lucide-react";

interface VuMeterProps {
  label: string;
  channel: "mic" | "sys";
  level: number;
  active: boolean;
  paused?: boolean;
  warning?: string | null;
  reconnects?: number;
  deviceHint?: string;
}

const SEGMENT_COUNT = 26;
const MIN_DB = -60;
const PEAK_HOLD_MS = 650;

function amplitudeToDb(level: number): number | null {
  if (!Number.isFinite(level) || level <= 0.0008) {
    return null;
  }
  const clamped = Math.min(1, Math.max(0.0008, level));
  const db = 20 * Math.log10(clamped);
  return Math.max(MIN_DB, Math.min(0, db));
}

function dbToNormalized(db: number | null): number {
  if (db === null) {
    return 0;
  }
  return Math.max(0, Math.min(1, (db - MIN_DB) / Math.abs(MIN_DB)));
}

function segmentColor(index: number): string {
  const ratio = (index + 1) / SEGMENT_COUNT;
  if (ratio > 0.86) {
    return "#E5435B";
  }
  if (ratio > 0.7) {
    return "#E59824";
  }
  return "#27AD74";
}

export function VuMeter({
  label,
  channel,
  level,
  active,
  paused = false,
  warning = null,
  reconnects = 0,
  deviceHint,
}: VuMeterProps) {
  const effectiveLevel = active && !paused ? level : 0;
  const db = amplitudeToDb(effectiveLevel);
  const ratio = dbToNormalized(db);

  const [peakRatio, setPeakRatio] = useState(0);
  const peakHoldUntilRef = useRef<number>(0);

  useEffect(() => {
    if (!active || paused) {
      setPeakRatio(0);
      return;
    }
    setPeakRatio((prev) => {
      if (ratio >= prev) {
        peakHoldUntilRef.current = Date.now() + PEAK_HOLD_MS;
        return ratio;
      }
      return prev;
    });
  }, [active, paused, ratio]);

  useEffect(() => {
    if (!active || paused) {
      return;
    }
    const timer = window.setInterval(() => {
      if (Date.now() < peakHoldUntilRef.current) {
        return;
      }
      setPeakRatio((prev) => {
        if (prev <= 0.01) {
          return 0;
        }
        return Math.max(0, prev - 0.05);
      });
    }, 80);

    return () => {
      window.clearInterval(timer);
    };
  }, [active, paused]);

  const litCount = Math.round(ratio * SEGMENT_COUNT);
  const peakIndex =
    peakRatio > 0.02
      ? Math.min(
          SEGMENT_COUNT - 1,
          Math.max(0, Math.round(peakRatio * SEGMENT_COUNT) - 1),
        )
      : -1;

  const dbLabel =
    !active || paused
      ? "--.- dB"
      : db === null
        ? "-∞ dB"
        : `${db.toFixed(1)} dB`;

  const Icon = channel === "mic" ? Mic : Volume2;

  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Icon
            className="w-4 h-4 shrink-0"
            strokeWidth={1.85}
            style={{
              color: warning
                ? "var(--accent-warn)"
                : active && !paused
                  ? "var(--accent-primary)"
                  : "var(--ink-primary)",
            }}
          />
          <span className="text-[13px] font-semibold text-[var(--ink-primary)] shrink-0">
            {label}
          </span>
          {deviceHint ? (
            <span
              title={deviceHint}
              className="text-[11.5px] text-[var(--ink-secondary)] truncate"
            >
              {deviceHint}
            </span>
          ) : null}
        </div>
        <span
          className="font-mono-data text-[12px] font-semibold min-w-[64px] text-right shrink-0"
          style={{
            color:
              ratio > 0.86
                ? "var(--accent-record)"
                : active && !paused
                  ? "var(--ink-primary)"
                  : "var(--ink-secondary)",
          }}
        >
          {dbLabel}
        </span>
      </div>

      <div
        role="meter"
        aria-label={`Mức tín hiệu ${label}`}
        aria-valuemin={MIN_DB}
        aria-valuemax={0}
        aria-valuenow={db !== null ? Math.round(db) : MIN_DB}
        aria-valuetext={dbLabel}
        className="flex items-center gap-[3px] h-6 px-2 py-1.5 rounded-lg bg-[#E9EEFC]/80 border border-[#C7D3F1]"
      >
        {Array.from({ length: SEGMENT_COUNT }, (_, idx) => {
          const isLit = idx < litCount;
          const isPeak = idx === peakIndex && !isLit && active && !paused;
          const color = segmentColor(idx);

          return (
            <span
              key={idx}
              className="flex-1 h-full rounded-[2px] transition-colors duration-75"
              style={{
                backgroundColor: isLit || isPeak ? color : "#BCC7E9",
                opacity: isPeak ? 0.92 : isLit ? 1 : 0.78,
              }}
            />
          );
        })}
      </div>

      <div className="flex items-center justify-between text-[10.5px] font-mono-data text-[var(--ink-secondary)] px-0.5 select-none">
        <span>-60</span>
        <span>-36</span>
        <span>-18</span>
        <span>-6</span>
        <span>0 dB</span>
      </div>

      {warning ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[12px] leading-snug"
          style={{
            backgroundColor: "var(--accent-warn-tint)",
            borderColor: "var(--accent-warn-border)",
            color: "#7C4706",
          }}
        >
          <AlertTriangle
            className="w-3.5 h-3.5 shrink-0 mt-0.5"
            strokeWidth={1.75}
            style={{ color: "var(--accent-warn)" }}
          />
          <span>{warning}</span>
        </div>
      ) : null}

      {reconnects > 0 ? (
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)] tabular-nums-ui">
          <RefreshCw
            className="w-3 h-3 shrink-0 text-[var(--accent-primary)]"
            strokeWidth={1.75}
          />
          <span>Đã tự kết nối lại thiết bị {reconnects} lần</span>
        </div>
      ) : null}
    </div>
  );
}
