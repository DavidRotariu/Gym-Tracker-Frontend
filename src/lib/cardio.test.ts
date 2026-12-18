import assert from "node:assert/strict";
import { test } from "node:test";
import {
  convertIncline,
  copyMetrics,
  fieldPatch,
  fieldValue,
  formatClock,
  formatSegment,
  knownFields,
  segmentSeconds,
  showsMetres,
  toDuration,
} from "./cardio.ts";
import { hasLoggedSets } from "./format.ts";
import { lastPerformed } from "./progression.ts";
import type { CardioField, WorkoutSession } from "../types/index.ts";

const pct = { inclineUnit: "percent", metres: false } as const;
const deg = { inclineUnit: "degrees", metres: false } as const;

test("incline converts both ways, and switching back shows the original", () => {
  assert.ok(Math.abs(convertIncline(45, "degrees", "percent") - 100) < 1e-9);
  assert.ok(Math.abs(convertIncline(100, "percent", "degrees") - 45) < 1e-9);
  const set = { incline_value: 12.25, incline_unit: "percent" } as const;
  assert.equal(fieldValue(set, "incline", deg), 7);
  assert.equal(fieldValue(set, "incline", pct), 12.25);
});

test("incline value and unit are saved and cleared together", () => {
  assert.deepEqual(fieldPatch("incline", 5, deg), { incline_value: 5, incline_unit: "degrees" });
  assert.deepEqual(fieldPatch("incline", 0, pct), { incline_value: 0, incline_unit: "percent" });
  assert.deepEqual(fieldPatch("incline", null, pct), { incline_value: null, incline_unit: null });
});

test("time must be above zero", () => {
  assert.equal(toDuration(20, null), 1200);
  assert.equal(toDuration(null, 45), 45);
  assert.equal(toDuration(1, 30), 90);
  assert.equal(toDuration(0, 0), null);
  assert.equal(toDuration(null, null), null);
});

test("distance is km, except metres for the short-distance exercises", () => {
  assert.deepEqual(fieldPatch("distance", 5.125, pct), { distance_m: 5125 });
  assert.deepEqual(fieldPatch("distance", 1.1, pct), { distance_m: 1100 });
  assert.deepEqual(fieldPatch("distance", 400, { ...pct, metres: true }), { distance_m: 400 });
  assert.equal(fieldValue({ distance_m: 5125 }, "distance", pct), 5.125);
  assert.deepEqual(["Swimming", "Rowing Machine", "Sprints", "Treadmill"].map(showsMetres), [true, true, true, false]);
});

test("a copied segment keeps explicit zeros, drops blanks, the time and unlisted metrics", () => {
  const set = { duration_seconds: 300, incline_value: 0, incline_unit: "percent", speed_kmh: null, level: 4 } as const;
  assert.deepEqual(copyMetrics(set, ["incline", "speed"]), { incline_value: 0, incline_unit: "percent" });
  assert.deepEqual(knownFields(["speed", "heart_rate" as CardioField]), ["speed"]);
});

test("log lines", () => {
  const set = { duration_seconds: 1200, incline_value: 12, incline_unit: "percent", speed_kmh: 5.5, distance_m: null } as const;
  assert.equal(formatSegment(set, pct), "20:00 · 5.5 km/h · 12%");
  assert.equal(formatSegment(set, deg), "20:00 · 5.5 km/h · 6.8°");
  assert.equal(formatSegment({ duration_seconds: 60, incline_value: 0, incline_unit: "percent" }, pct), "1:00 · 0%");
  assert.equal(formatSegment({ speed_kmh: 5 }, pct), null); // prefilled, never done
  assert.equal(formatClock(3900), "1:05:00");
});

test("old cardio logs keep their time", () => {
  const old = { duration_seconds: null, actual_reps: 600 };
  assert.equal(segmentSeconds(old), 600);
  assert.equal(formatSegment(old, pct), "10:00");
});

test("a segment counts as done by its time, not by prefilled metrics", () => {
  const set = { set_number: 1, set_type: "standard", actual_weight: null, actual_reps: null, actual_rir: null } as const;
  const skipped = { workout_session_id: "b", date: "", sets: [{ ...set, speed_kmh: 5 }] };
  const done = { workout_session_id: "a", date: "", sets: [{ ...set, duration_seconds: 60 }] };
  assert.equal(lastPerformed([skipped, done]), done);
  const session = (s: object) => ({ exercises: [{ sets: [{ ...set, completed: false, ...s }] }] }) as unknown as WorkoutSession;
  assert.equal(hasLoggedSets(session({ speed_kmh: 5 })), false);
  assert.equal(hasLoggedSets(session({ duration_seconds: 60 })), true);
});
