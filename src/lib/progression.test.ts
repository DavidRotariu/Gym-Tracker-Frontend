import assert from "node:assert/strict";
import { test } from "node:test";
import { lastPerformed, prescribe, prescribeSession, type LastSet } from "./progression.ts";

const rx = (sets: [number, number][], inc = 2.5, rir: number | null = 1) =>
  prescribe(sets.map(([weight, reps]) => ({ weight, reps, rir })), { increment: inc });

test("acceptance cases", () => {
  assert.deepEqual(rx([[85, 7], [85, 6]]), { weight: 85, repTargets: [8, 7], reason: "same_weight_more_reps" });
  assert.deepEqual(rx([[85, 10], [85, 9], [85, 8]]), { weight: 85, repTargets: [11, 10, 9], reason: "same_weight_more_reps" });
  assert.deepEqual(rx([[85, 12], [85, 12], [85, 11]]), { weight: 85, repTargets: [12, 12, 12], reason: "same_weight_more_reps" });
  assert.deepEqual(rx([[80, 12], [80, 12], [80, 12]]), { weight: 87.5, repTargets: [8, 8, 8], reason: "weight_up" });
  assert.deepEqual(rx([[80, 15], [80, 13]], 2.5, 2), { weight: 87.5, repTargets: [8, 8], reason: "weight_up" }); // 10% cap
  assert.deepEqual(rx([[8, 12], [8, 12], [8, 12]], 2), { weight: 10, repTargets: [8, 8, 8], reason: "weight_up" }); // 1 inc > 10%
  assert.deepEqual(rx([[100, 5], [100, 4]], 2.5, 0), { weight: 100, repTargets: [6, 5], reason: "same_weight_more_reps" }); // never lower
});

test("no history, and changed set counts", () => {
  assert.deepEqual(prescribe([], { increment: 2.5, sets: 3 }), { weight: 0, repTargets: [8, 8, 8], reason: "no_history" });
  const more = prescribe([{ weight: 85, reps: 7 }, { weight: 85, reps: 6 }], { increment: 2.5, sets: 3 });
  assert.deepEqual(more.repTargets, [8, 7, 7]); // extra set copies the last target
  const fewer = prescribe([{ weight: 85, reps: 9 }, { weight: 85, reps: 8 }, { weight: 85, reps: 7 }], { increment: 2.5, sets: 2 });
  assert.deepEqual(fewer.repTargets, [10, 9]);
});

test("old mixed-weight data uses the heaviest weight", () => {
  assert.equal(rx([[80, 10], [85, 9], [75, 8]]).weight, 85);
});

test("property: never lower, one weight, valid reps", () => {
  const rnd = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo + 1));
  for (let i = 0; i < 5000; i++) {
    const inc = [1.25, 2, 2.5, 5][rnd(0, 3)];
    const sets = Array.from({ length: rnd(1, 4) }, () => ({
      weight: rnd(1, 80) * inc,
      reps: rnd(1, 20),
      rir: [0, 1, 2, null][rnd(0, 3)],
    }));
    const out = prescribe(sets, { increment: inc, sets: rnd(1, 5) });
    assert.ok(out.weight >= Math.max(...sets.map((s) => s.weight)), JSON.stringify({ sets, out }));
    assert.ok(out.repTargets.every((r) => Number.isInteger(r) && r >= 1 && r <= 12), JSON.stringify({ sets, out }));
  }
});

const set = (n: number, type: LastSet["set_type"], w: number | null, r: number | null, rir: number | null = 1): LastSet => ({
  set_number: n,
  set_type: type,
  actual_weight: w,
  actual_reps: r,
  actual_rir: rir,
});

test("prescribeSession keeps set count/types and only progresses weighted standard sets", () => {
  const out = prescribeSession(
    [set(2, "standard", 80, 10), set(1, "warmup", 40, 10, null), set(3, "standard", 80, 12), set(4, "failure", 70, 8, 0)],
    { weighted: true, increment: 2.5 },
  );
  assert.deepEqual(out, [
    { set_type: "warmup", weight: 40, reps: 10 },
    { set_type: "standard", weight: 80, reps: 11 },
    { set_type: "standard", weight: 80, reps: 12 },
    { set_type: "failure", weight: 70, reps: 8 },
  ]);
  const bw = prescribeSession([set(1, "standard", null, 10, null)], { weighted: false, increment: 2.5 });
  assert.deepEqual(bw, [{ set_type: "standard", weight: null, reps: 10 }]);
});

test("sets never performed last time (no reps) aren't carried over", () => {
  const out = prescribeSession(
    [set(1, "standard", 80, 10), set(2, "standard", null, null), set(3, "standard", 80, null)],
    { weighted: true, increment: 2.5 },
  );
  assert.equal(out.length, 1);
  assert.deepEqual(prescribeSession([], { weighted: true, increment: 2.5 }), []);
});

test("lastPerformed skips the live workout and sessions where the exercise was skipped", () => {
  const h = (id: string, reps: (number | null)[]) => ({
    workout_session_id: id,
    sets: reps.map((r, i) => set(i + 1, "standard", 50, r)),
  });
  const history = [h("live", [10]), h("skipped", [null, null]), h("done", [null, 9]), h("older", [12])];
  assert.equal(lastPerformed(history, "live")?.workout_session_id, "done");
  assert.equal(lastPerformed([h("skipped", [null])], "live"), undefined);
  assert.equal(lastPerformed(null, "live"), undefined);
});
