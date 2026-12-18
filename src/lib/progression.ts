/**
 * Progressive-overload prescription for straight sets in the 8–12 rep range.
 * One weight for every set, never lower than last time's working weight (the
 * heaviest weight logged). Any set under 12 → same weight, each set's reps + 1
 * (capped at 12). Every set at 12+ → weight up via an e1RM solve (Epley),
 * clamped to [+1 increment, +10%], with 8 reps per set.
 */
import type { ExerciseHistoryEntry, Segment, SetType } from "@/types";

const REP_MIN = 8;
const REP_MAX = 12;
const TARGET_RIR = 1;
const DEFAULT_RIR = 1;
const WEEKLY_GAIN = 0.01;
const EPLEY_K = 30;
const MAX_CHANGE = 0.1;

export interface LastSet {
  set_number: number;
  set_type: SetType;
  actual_weight: number | null;
  actual_reps: number | null;
  actual_rir: number | null;
}

export interface Prescription {
  set_type: SetType;
  weight: number | null;
  reps: number | null;
  /** Cardio only: the metrics to start the segment from (reps holds its seconds). */
  metrics?: Partial<Segment>;
}

// Round down to the increment, then to 2 decimals so 3 × 2.5 never shows as 7.499999.
const roundDown = (x: number, inc: number) => Math.round(Math.floor(x / inc + 1e-9) * inc * 100) / 100;

/**
 * The last session this exercise was actually done in. A session where it sat
 * on the card but every set was skipped (no reps, no time) doesn't count — otherwise
 * skipping it once would wipe its sets and suggestions next time. History
 * comes newest first; `sessionId` is the workout in progress.
 */
export function lastPerformed<T extends Pick<ExerciseHistoryEntry, "workout_session_id" | "sets">>(
  history: T[] | null | undefined,
  sessionId?: string,
): T | undefined {
  return history?.find((h) => h.workout_session_id !== sessionId && h.sets.some((s) => s.actual_reps !== null || s.duration_seconds != null));
}

export interface Prescribed {
  weight: number;
  repTargets: number[];
  reason: "same_weight_more_reps" | "weight_up" | "no_history";
}

/**
 * Last week's working sets (in set order) → this week's one weight and a rep
 * target per set. `sets` = how many sets this week (default: same as last week).
 */
export function prescribe(
  last: { weight: number; reps: number; rir?: number | null }[],
  config: { increment: number; sets?: number },
): Prescribed {
  const n = config.sets ?? last.length;
  const fit = (targets: number[]) =>
    Array.from({ length: n }, (_, i) => targets[Math.min(i, targets.length - 1)]);
  if (last.length === 0) return { weight: 0, repTargets: fit([REP_MIN]), reason: "no_history" };

  const w = Math.max(...last.map((s) => s.weight));
  if (last.some((s) => s.reps < REP_MAX)) {
    return {
      weight: w,
      repTargets: fit(last.map((s) => Math.min(REP_MAX, s.reps + 1))),
      reason: "same_weight_more_reps",
    };
  }

  const { weight: w1, reps, rir } = last[0];
  const e1rm = w1 * (1 + (reps + (rir ?? DEFAULT_RIR)) / EPLEY_K) * (1 + WEEKLY_GAIN);
  const ideal = e1rm / (1 + (REP_MIN + TARGET_RIR) / EPLEY_K);
  // Rounded relative to last week's weight so an off-grid load stays on its own steps.
  const lo = Math.round((w + config.increment) * 100) / 100;
  const hi = Math.max(lo, Math.round((w + roundDown(w * MAX_CHANGE, config.increment)) * 100) / 100);
  const rounded = Math.round((w + roundDown(ideal - w, config.increment)) * 100) / 100;
  return { weight: Math.min(hi, Math.max(lo, rounded)), repTargets: fit([REP_MIN]), reason: "weight_up" };
}

/**
 * Last session's sets → this session's presets, one per performed set (same
 * count, same set types). A set with no reps was never done (history carries
 * no `completed` flag, see QA_AUDIT EX-004) and is dropped. Only weighted
 * standard sets are progressed; warm-ups, drop sets, failure sets, bodyweight and
 * timed sets are carried over as they were.
 */
export function prescribeSession(
  last: LastSet[],
  opts: { weighted: boolean; increment: number },
): Prescription[] {
  const done = last.filter((s) => s.actual_reps !== null).sort((a, b) => a.set_number - b.set_number);
  const working = done.filter(
    (s) => opts.weighted && s.set_type === "standard" && s.actual_weight && s.actual_reps,
  );
  const rx = prescribe(
    working.map((s) => ({ weight: s.actual_weight!, reps: s.actual_reps!, rir: s.actual_rir })),
    { increment: opts.increment },
  );
  let i = 0;
  return done.map((s) => {
    if (!working.includes(s)) return { set_type: s.set_type, weight: s.actual_weight, reps: s.actual_reps };
    return { set_type: s.set_type, weight: rx.weight, reps: rx.repTargets[i++] };
  });
}
