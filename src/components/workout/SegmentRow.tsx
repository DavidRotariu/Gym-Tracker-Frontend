"use client";

import { CompleteButton, NumberField } from "@/components/workout/SetRow";
import { setInclineUnit, useInclineUnit } from "@/hooks/use-incline-unit";
import {
  METRICS,
  fieldPatch,
  fieldValue,
  formatSegment,
  knownFields,
  segmentSeconds,
  showsMetres,
  toDuration,
} from "@/lib/cardio";
import { cn } from "@/lib/utils";
import type { CardioField, ExerciseHistoryEntry, InclineUnit, Set } from "@/types";
import { useRef, useState } from "react";

interface SegmentRowProps {
  set: Set;
  /** Position on the card — set numbers can have gaps after a removal. */
  index: number;
  fields: CardioField[];
  exerciseName: string;
  /** The same segment last time this exercise was trained. */
  previous?: ExerciseHistoryEntry["sets"][number];
  onChange: (patch: Partial<Set>) => void;
  /** Omitted for the only segment left, which can't be removed. */
  onDelete?: () => void;
  readOnly?: boolean;
}

const FIELD_CLASS = "h-14 text-title";
const MAX_MINUTES = 999;

/** One cardio segment: time plus the metrics the exercise's cardio_fields ask for. */
export function SegmentRow({
  set,
  index,
  fields,
  exerciseName,
  previous,
  onChange,
  onDelete,
  readOnly,
}: SegmentRowProps) {
  const inclineUnit = useInclineUnit();
  const openMinutes = useRef<(() => void) | null>(null);
  const [timeMissing, setTimeMissing] = useState(false);
  const opts = { inclineUnit, metres: showsMetres(exerciseName) };

  if (readOnly) {
    return (
      <div
        className={cn(
          "flex min-h-11 items-center gap-3 rounded-control px-3 py-2",
          set.completed ? "bg-green-soft" : "bg-background",
        )}
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-pill bg-fill text-caption font-bold text-label-secondary">
          {index}
        </span>
        <span className="tabular min-w-0 flex-1 text-body font-medium text-label">
          {formatSegment(set, opts) ?? "Not logged"}
        </span>
      </div>
    );
  }

  const logged = segmentSeconds(set);
  // Last time's duration, shown as a placeholder and logged by ✓ if untouched.
  const suggested = set.target_reps || null;
  const seconds = logged ?? suggested;
  const previousText = previous && formatSegment(previous, opts);
  // The server doesn't know this id yet — see SetRow.
  const unsaved = set.id.startsWith("optimistic-");

  function changeTime(minutes: number | null, secs: number | null) {
    const duration = toDuration(minutes, secs);
    if (duration !== null) setTimeMissing(false);
    onChange({
      duration_seconds: duration,
      // A finished segment can't be without a time, so clearing it reopens it.
      ...(duration === null && set.completed ? { completed: false, completed_at: null } : {}),
    });
  }

  const label = (text: string, unit?: string) => (
    <span className="truncate text-caption font-medium text-label-secondary">
      {text}
      {unit && <span className="text-label-tertiary"> · {unit}</span>}
    </span>
  );

  return (
    <div
      role="group"
      aria-label={`Segment ${index}`}
      className={cn(
        "flex flex-col gap-3 rounded-control p-3 transition-colors duration-200",
        unsaved && "pointer-events-none opacity-70",
        set.completed ? "bg-green-soft" : "bg-background",
      )}
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-body font-semibold text-label">Segment {index}</p>
          {previousText && (
            <p className="tabular text-caption text-label-tertiary">Last time {previousText}</p>
          )}
        </div>
        {onDelete && (
          <button
            type="button"
            onClick={onDelete}
            aria-label={`Remove segment ${index}`}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-pill text-label-tertiary active:text-red"
          >
            <svg width="15" height="15" viewBox="0 0 20 20" fill="none" aria-hidden>
              <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
            </svg>
          </button>
        )}
        <CompleteButton
          completed={set.completed}
          label={
            set.completed
              ? `Segment ${index} complete`
              : `Mark segment ${index} complete — starts the rest timer`
          }
          canComplete={() => {
            if (seconds) return true;
            setTimeMissing(true);
            openMinutes.current?.();
            return false;
          }}
          onToggle={() =>
            onChange({
              completed: !set.completed,
              completed_at: set.completed ? null : new Date().toISOString(),
              ...(!set.completed ? { duration_seconds: seconds } : {}),
            })
          }
        />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          {label("Time", "min")}
          <NumberField
            className={FIELD_CLASS}
            value={logged === null ? null : Math.floor(logged / 60)}
            placeholder={suggested === null ? "—" : String(Math.floor(suggested / 60))}
            integer
            max={MAX_MINUTES}
            step={1}
            openRef={openMinutes}
            onCommit={(v) => changeTime(v, seconds === null ? null : seconds % 60)}
            label={`Segment ${index} minutes`}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          {label("Time", "sec")}
          <NumberField
            className={FIELD_CLASS}
            value={logged === null ? null : logged % 60}
            placeholder={suggested === null ? "—" : String(suggested % 60)}
            integer
            max={59}
            step={5}
            onCommit={(v) => changeTime(seconds === null ? null : Math.floor(seconds / 60), v)}
            label={`Segment ${index} seconds`}
          />
        </div>
        {timeMissing && !seconds && (
          <p role="alert" className="col-span-2 text-caption text-red">
            Enter a time above 0 to log this segment.
          </p>
        )}

        {knownFields(fields).map((field) => {
          const metric = METRICS[field];
          const distance = field === "distance";
          const unit = distance ? (opts.metres ? "m" : "km") : metric.unit;
          const input = (
            <NumberField
              className={FIELD_CLASS}
              value={fieldValue(set, field, opts)}
              placeholder="—"
              integer={metric.integer}
              decimals={distance ? 3 : 2}
              max={
                distance && opts.metres ? 999999 : field === "incline" && inclineUnit === "degrees" ? 45 : metric.max
              }
              step={distance && opts.metres ? 50 : metric.step}
              onCommit={(v) => onChange(fieldPatch(field, v, opts))}
              label={`Segment ${index} ${metric.label.toLowerCase()} ${field === "incline" ? inclineUnit : unit}`.trim()}
            />
          );
          return field === "incline" ? (
            <div key={field} className="col-span-2 flex flex-col gap-1">
              {label(metric.label)}
              <div className="grid grid-cols-2 gap-3">
                {input}
                <InclineToggle unit={inclineUnit} />
              </div>
            </div>
          ) : (
            <div key={field} className="flex min-w-0 flex-col gap-1">
              {label(metric.label, unit === field ? undefined : unit)}
              {input}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function InclineToggle({ unit }: { unit: InclineUnit }) {
  return (
    <div role="group" aria-label="Incline unit" className="grid h-14 grid-cols-2 gap-1 rounded-control bg-fill p-1">
      {(["percent", "degrees"] as const).map((u) => (
        <button
          key={u}
          type="button"
          aria-pressed={u === unit}
          aria-label={u === "percent" ? "Percent" : "Degrees"}
          onClick={() => setInclineUnit(u)}
          className={cn(
            "cursor-pointer rounded-control text-body font-semibold transition-colors duration-150",
            u === unit ? "bg-accent text-accent-foreground" : "text-label-secondary",
          )}
        >
          {u === "percent" ? "%" : "°"}
        </button>
      ))}
    </div>
  );
}
