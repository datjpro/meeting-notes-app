import { memo, useEffect, useRef } from "react";
import { AlertTriangle, Mic, RefreshCw, Volume2 } from "lucide-react";

export interface VuLevels {
  mic: number;
  sys: number;
}

export type SubscribeVuLevels = (listener: (levels: VuLevels) => void) => () => void;

interface VuMeterProps {
  label: string;
  channel: "mic" | "sys";
  subscribeLevels: SubscribeVuLevels;
  active: boolean;
  paused?: boolean;
  warning?: string | null;
  reconnects?: number;
  deviceHint?: string;
}

const SEGMENT_COUNT = 26;
const MIN_DB = -60;
const PEAK_HOLD_MS = 650;

const SEGMENT_INDICES = Array.from({ length: SEGMENT_COUNT }, (_, i) => i);

const SEGMENT_COLORS = SEGMENT_INDICES.map((index) => {
  const ratio = (index + 1) / SEGMENT_COUNT;
  if (ratio > 0.86) {
    return "#E5435B";
  }
  if (ratio > 0.7) {
    return "#E59824";
  }
  return "#27AD74";
});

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

export const VuMeter = memo(function VuMeter({
  label,
  channel,
  subscribeLevels,
  active,
  paused = false,
  warning = null,
  reconnects = 0,
  deviceHint,
}: VuMeterProps) {
  const meterRef = useRef<HTMLDivElement | null>(null);
  const dbLabelRef = useRef<HTMLSpanElement | null>(null);
  const barRefs = useRef<(HTMLSpanElement | null)[]>([]);

  const peakRatioRef = useRef<number>(0);
  const peakHoldUntilRef = useRef<number>(0);
  const prevLitRef = useRef<number>(-1);
  const prevPeakRef = useRef<number>(-1);
  const prevDbTextRef = useRef<string>("");

  const paintLevel = (rawLevel: number, isRunning: boolean) => {
    const effectiveLevel = isRunning ? rawLevel : 0;
    const db = amplitudeToDb(effectiveLevel);
    const ratio = dbToNormalized(db);
    const now = Date.now();

    if (!isRunning) {
      peakRatioRef.current = 0;
      peakHoldUntilRef.current = 0;
    } else if (ratio >= peakRatioRef.current) {
      peakRatioRef.current = ratio;
      peakHoldUntilRef.current = now + PEAK_HOLD_MS;
    } else if (now >= peakHoldUntilRef.current) {
      peakRatioRef.current =
        peakRatioRef.current <= 0.01
          ? 0
          : Math.max(0, peakRatioRef.current - 0.06);
    }

    const litCount = isRunning ? Math.round(ratio * SEGMENT_COUNT) : 0;
    const peakIndex =
      isRunning && peakRatioRef.current > 0.02
        ? Math.min(
            SEGMENT_COUNT - 1,
            Math.max(0, Math.round(peakRatioRef.current * SEGMENT_COUNT) - 1),
          )
        : -1;

    if (litCount !== prevLitRef.current || peakIndex !== prevPeakRef.current) {
      for (let idx = 0; idx < SEGMENT_COUNT; idx += 1) {
        const bar = barRefs.current[idx];
        if (!bar) {
          continue;
        }
        const isLit = idx < litCount;
        const isPeak = idx === peakIndex && !isLit;
        if (isLit) {
          bar.style.backgroundColor = SEGMENT_COLORS[idx] ?? "#27AD74";
          bar.style.opacity = "1";
        } else if (isPeak) {
          bar.style.backgroundColor = SEGMENT_COLORS[idx] ?? "#27AD74";
          bar.style.opacity = "0.92";
        } else {
          bar.style.backgroundColor = "";
          bar.style.opacity = "";
        }
      }
      prevLitRef.current = litCount;
      prevPeakRef.current = peakIndex;
    }

    const dbLabel = !isRunning
      ? "--.- dB"
      : db === null
        ? "-∞ dB"
        : `${db.toFixed(1)} dB`;

    if (dbLabel !== prevDbTextRef.current) {
      if (dbLabelRef.current) {
        dbLabelRef.current.textContent = dbLabel;
        dbLabelRef.current.style.color =
          ratio > 0.86
            ? "var(--accent-record)"
            : isRunning
              ? "var(--ink-primary)"
              : "";
      }
      if (meterRef.current) {
        meterRef.current.setAttribute(
          "aria-valuenow",
          String(db !== null ? Math.round(db) : MIN_DB),
        );
        meterRef.current.setAttribute("aria-valuetext", dbLabel);
      }
      prevDbTextRef.current = dbLabel;
    }
  };

  // Subscribe directly to 10 Hz levels while actively recording (zero React re-renders).
  useEffect(() => {
    const running = active && !paused;
    if (!running) {
      paintLevel(0, false);
      return;
    }
    paintLevel(0, true);
    return subscribeLevels((levels) => {
      paintLevel(channel === "mic" ? levels.mic : levels.sys, true);
    });
  }, [subscribeLevels, active, paused, channel]);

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
          ref={dbLabelRef}
          className="font-mono-data text-[12px] font-semibold min-w-[64px] text-right shrink-0 text-[var(--ink-secondary)]"
        />
      </div>

      <div
        ref={meterRef}
        role="meter"
        aria-label={`Mức tín hiệu ${label}`}
        aria-valuemin={MIN_DB}
        aria-valuemax={0}
        aria-valuenow={MIN_DB}
        aria-valuetext="--.- dB"
        className="flex items-center gap-[3px] h-6 px-2 py-1.5 rounded-lg bg-[#E6ECFC]/78 border border-[#C6D5F4] shadow-[inset_0_1px_2px_rgba(42,58,132,0.06)]"
      >
        {SEGMENT_INDICES.map((idx) => (
          <span
            key={idx}
            ref={(el) => {
              barRefs.current[idx] = el;
            }}
            className="flex-1 h-full rounded-[2px] bg-[#BFCBE8]/85"
          />
        ))}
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
});
