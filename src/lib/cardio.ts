/**
 * Cardio logging: one segment is one set row carrying `duration_seconds` plus
 * whichever metrics the exercise's `cardio_fields` ask for.
 */
import type { CardioField, InclineUnit, Segment } from "@/types";

type SegmentLike = Partial<Segment> & { actual_reps?: number | null };

interface DisplayOptions {
  inclineUnit: InclineUnit;
  /** Distance reads in metres instead of km — see showsMetres(). */
  metres: boolean;
}

interface Metric {
  label: string;
  /** Shown beside the form label. Incline and distance depend on DisplayOptions. */
  unit: string;
  integer?: boolean;
  step: number;
  max: number;
  /** How the value reads in a compact log line. */
  format: (value: number) => string;
}

/** Key order is the order metrics appear in a log line. */
export const METRICS: Record<CardioField, Metric> = {
  speed: { label: "Speed", unit: "km/h", step: 0.5, max: 100, format: (v) => `${v} km/h` },
  incline: { label: "Incline", unit: "", step: 0.5, max: 100, format: String },
  distance: { label: "Distance", unit: "", step: 0.1, max: 1000, format: String },
  elevation_gain: { label: "Elevation gain", unit: "m", step: 10, max: 10000, format: (v) => `+${v} m` },
  resistance: { label: "Resistance", unit: "", step: 1, max: 1000, format: (v) => `Resistance ${v}` },
  level: { label: "Level", unit: "level", step: 1, max: 100, format: (v) => `Level ${v}` },
  cadence: { label: "Cadence", unit: "rpm", integer: true, step: 5, max: 999, format: (v) => `${v} rpm` },
  floors: { label: "Floors", unit: "floors", integer: true, step: 1, max: 9999, format: (v) => `${v} floors` },
  steps: { label: "Steps", unit: "steps", integer: true, step: 50, max: 999999, format: (v) => `${v} steps` },
  jumps: { label: "Jumps", unit: "jumps", integer: true, step: 10, max: 99999, format: (v) => `${v} jumps` },
};

const FIELDS = Object.keys(METRICS) as CardioField[];

const PROPERTY = {
  speed: "speed_kmh",
  incline: "incline_value",
  distance: "distance_m",
  elevation_gain: "elevation_gain_m",
  resistance: "resistance",
  level: "level",
  cadence: "cadence_rpm",
  floors: "floors",
  steps: "steps",
  jumps: "jumps",
} as const satisfies Record<CardioField, keyof Segment>;

/** Drops keys this version doesn't know, so a newer backend can't break the form. */
export function knownFields(fields: CardioField[]): CardioField[] {
  return fields.filter((f) => f in METRICS);
}

const METRES_EXERCISES = new Set(["swimming", "rowing machine", "sprints"]);

/** Distances too short for km. Matched by name: the API carries no display unit. */
export function showsMetres(exerciseName: string): boolean {
  return METRES_EXERCISES.has(exerciseName.trim().toLowerCase());
}

const round = (value: number, decimals: number) => Math.round(value * 10 ** decimals) / 10 ** decimals;

export function convertIncline(value: number, from: InclineUnit, to: InclineUnit): number {
  if (from === to) return value;
  return to === "percent"
    ? Math.tan((value * Math.PI) / 180) * 100
    : (Math.atan(value / 100) * 180) / Math.PI;
}

/** Logged time. Cardio logged before segments kept its seconds in actual_reps. */
export function segmentSeconds(set: SegmentLike): number | null {
  return set.duration_seconds ?? set.actual_reps ?? null;
}

/** Minutes + seconds → duration_seconds; null when there's no time, since 0 isn't a valid one. */
export function toDuration(minutes: number | null, seconds: number | null): number | null {
  return (minutes ?? 0) * 60 + (seconds ?? 0) || null;
}

/** "5:00" / "1:05:00" */
export function formatClock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** What a form field shows. The stored incline is never rewritten by switching
 *  units, only converted here, so switching back shows the original number. */
export function fieldValue(set: SegmentLike, field: CardioField, opts: DisplayOptions): number | null {
  const value = set[PROPERTY[field]] ?? null;
  if (value === null) return null;
  if (field === "distance") return opts.metres ? value : round(value / 1000, 3);
  if (field === "incline") {
    const from = set.incline_unit ?? "percent";
    return from === opts.inclineUnit ? value : round(convertIncline(value, from, opts.inclineUnit), 1);
  }
  return value;
}

/** A form field's new value → what to save. Incline always travels with its unit. */
export function fieldPatch(field: CardioField, value: number | null, opts: DisplayOptions): Partial<Segment> {
  if (field === "incline") {
    return { incline_value: value, incline_unit: value === null ? null : opts.inclineUnit };
  }
  if (field === "distance" && value !== null && !opts.metres) return { distance_m: round(value * 1000, 2) };
  return { [PROPERTY[field]]: value };
}

/** The metrics (not the time) to start a new segment from; blanks are left out. */
export function copyMetrics(set: SegmentLike, fields: CardioField[]): Partial<Segment> {
  const out: Partial<Segment> = {};
  for (const field of knownFields(fields)) {
    const value = set[PROPERTY[field]];
    if (value == null) continue;
    out[PROPERTY[field]] = value;
    if (field === "incline") out.incline_unit = set.incline_unit ?? "percent";
  }
  return out;
}

/** "20:00 · 5.5 km/h · 12%" — null when no time was ever logged. */
export function formatSegment(set: SegmentLike, opts: DisplayOptions): string | null {
  const seconds = segmentSeconds(set);
  if (seconds === null) return null;
  const parts = [formatClock(seconds)];
  for (const field of FIELDS) {
    const value = fieldValue(set, field, opts);
    if (value === null) continue;
    if (field === "incline") parts.push(`${round(value, 1)}${opts.inclineUnit === "percent" ? "%" : "°"}`);
    else if (field === "distance") parts.push(`${value} ${opts.metres ? "m" : "km"}`);
    else parts.push(METRICS[field].format(value));
  }
  return parts.join(" · ");
}
