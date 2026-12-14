import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_WORKOUT_MS, hasCompletedSets, hasLoggedSets, matchesEquipment, workoutEndTime } from "./format.ts";
import type { WorkoutSession } from "../types/index.ts";

const set = (completed: boolean, completed_at: string | null = null) =>
  ({ id: "s", completed, completed_at }) as unknown as WorkoutSession["exercises"][number]["sets"][number];

const session = (sets: ReturnType<typeof set>[], started_at: string): WorkoutSession =>
  ({
    id: "1",
    started_at,
    completed_at: null,
    exercises: sets.length ? [{ id: "e", sets }] : [],
  }) as unknown as WorkoutSession;

test("an empty or untouched session has nothing completed", () => {
  assert.equal(hasCompletedSets(session([], "2026-01-01T10:00:00Z")), false);
  assert.equal(hasCompletedSets(session([set(false), set(false)], "2026-01-01T10:00:00Z")), false);
});

test("one completed set is enough to count as a workout", () => {
  assert.equal(hasCompletedSets(session([set(false), set(true, "2026-01-01T10:30:00Z")], "2026-01-01T10:00:00Z")), true);
});

test("typed numbers count as logged even when no set is ticked; suggestions don't", () => {
  const s = (fields: object) =>
    session([{ ...set(false), actual_weight: null, actual_reps: null, target_weight: 60, target_reps: 10, ...fields }], "2026-01-01T10:00:00Z");
  assert.equal(hasLoggedSets(s({})), false);
  assert.equal(hasLoggedSets(s({ actual_weight: 60 })), true);
  assert.equal(hasLoggedSets(s({ actual_reps: 10 })), true);
  assert.equal(hasLoggedSets(s({ completed: true })), true);
});

test("a workout past the 3h cap ends at its last completed set, not now", () => {
  const started = "2026-01-01T10:00:00Z";
  const s = session([set(true, "2026-01-01T11:00:00Z"), set(true, "2026-01-01T10:40:00Z")], started);
  const now = new Date(started).getTime() + MAX_WORKOUT_MS + 60_000;
  assert.equal(workoutEndTime(s, now), "2026-01-01T11:00:00.000Z");
});

test("within the cap it ends right now", () => {
  const started = "2026-01-01T10:00:00Z";
  const now = new Date(started).getTime() + 30 * 60_000;
  assert.equal(workoutEndTime(session([], started), now), new Date(now).toISOString());
});

test("matchesEquipment matches name or equipment field, case-insensitively", () => {
  assert.equal(matchesEquipment({ name: "Barbell Row" }, "Barbell"), true);
  assert.equal(matchesEquipment({ name: "Bench Press", equipment: "barbell" }, "Barbell"), true);
  assert.equal(matchesEquipment({ name: "Cable Fly", equipment: null }, "Barbell"), false);
});
