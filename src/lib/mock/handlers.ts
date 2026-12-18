import { http, HttpResponse, type JsonBodyType } from "msw";
import { getDb, saveDb } from "./db";
import type {
  Exercise,
  ExerciseHistoryEntry,
  LastSet,
  Membership,
  Segment,
  Set,
  Split,
  WorkoutExercise,
  WorkoutSession,
} from "@/types";

/** Mirrors the deployed API's error shape ({error: {code, message}},
 *  verified against the live Lambda) so client-side error parsing works
 *  unchanged against the mocks. */
function errorResponse(status: number, message: string) {
  return HttpResponse.json({ error: { code: String(status), message } }, { status });
}

/**
 * Demo token model, so the client's refresh flow can be exercised:
 *   access token   mock-token-<id>~<epoch>   valid only while epoch === overload_mock_valid_epoch
 *   refresh token  mock-refresh-<id>-<nonce> single-use (rotates on every refresh)
 * Bump overload_mock_valid_epoch from the console to "expire" every access
 * token at once; set overload_mock_refresh_invalid = "1" to expire the refresh
 * token too. overload_mock_refresh_calls counts calls to /auth/refresh.
 */
const validEpoch = () => localStorage.getItem("overload_mock_valid_epoch") ?? "0";
const issueAccess = (id: string) => `mock-token-${id}~${validEpoch()}`;
function issueRefresh(id: string) {
  const nonce = crypto.randomUUID().slice(0, 8);
  localStorage.setItem(`overload_mock_refresh_nonce_${id}`, nonce);
  return `mock-refresh-${id}-${nonce}`;
}

function auth(request: Request): string | null {
  const header = request.headers.get("Authorization");
  const match = header?.match(/^Bearer mock-token-([^~]+)(?:~(.+))?$/);
  if (!match) return null;
  if ((match[2] ?? "0") !== validEpoch()) return null;
  return match[1];
}

function requireAuth(request: Request): string | HttpResponse<JsonBodyType> {
  const userId = auth(request);
  if (userId === null) {
    return errorResponse(401, "Sign in to continue.");
  }
  return userId;
}

function isErr(v: unknown): v is HttpResponse<JsonBodyType> {
  return v instanceof HttpResponse;
}

// ponytail: in-memory only, not persisted through the localStorage-backed
// mock DB (it can't hold a Blob) — QR uploads don't survive a page reload.
const qrFiles = new Map<string, Blob>();

// Same in-memory-only caveat as qrFiles above.
const profilePictures = new Map<string, Blob>();
const PROFILE_PICTURE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const PROFILE_PICTURE_MAX_BYTES = 5 * 1024 * 1024;

// The live API's SetType enum, spelled out rather than taken from the app's own
// list: the mock must reject what the server would, or a mismatch stays hidden.
const API_SET_TYPES = ["standard", "warmup", "drop", "failure"];
const badSetType = (body: Partial<Set>) =>
  body.set_type !== undefined && !API_SET_TYPES.includes(body.set_type);

const NO_SEGMENT: Segment = {
  duration_seconds: null,
  incline_value: null,
  incline_unit: null,
  speed_kmh: null,
  distance_m: null,
  elevation_gain_m: null,
  resistance: null,
  level: null,
  cadence_rpm: null,
  floors: null,
  steps: null,
  jumps: null,
};
const segmentKeys = Object.keys(NO_SEGMENT) as (keyof Segment)[];

/** The segment rules from docs/API_ARCHITECTURE.md, checked on the set as it would be saved. */
function badSegment(set: Partial<Set>, exercise: Exercise | undefined): boolean {
  if (!exercise?.cardio_fields) return segmentKeys.some((k) => set[k] != null);
  if ((set.incline_value == null) !== (set.incline_unit == null)) return true;
  if (segmentKeys.some((k) => k !== "incline_unit" && set[k] != null && !(Number(set[k]) >= 0))) return true;
  if (set.duration_seconds != null && !(Number.isInteger(set.duration_seconds) && set.duration_seconds > 0)) return true;
  return !!set.completed && set.duration_seconds == null && set.actual_reps == null;
}

export const handlers = [
  http.post("/auth/signup", async ({ request }) => {
    const body = (await request.json()) as { email: string; password: string };
    const db = getDb();
    if (db.users.some((u) => u.email === body.email)) {
      return errorResponse(409, "An account with this email already exists.");
    }
    const id = String(db.nextId.user++);
    db.users.push({
      id,
      email: body.email,
      password: body.password,
      qr_code_url: null,
      profile_picture_url: null,
      membership_paid_at: null,
    });
    saveDb(db);
    return HttpResponse.json(
      { access_token: issueAccess(id), refresh_token: issueRefresh(id), user: { id, email: body.email } },
      { status: 201 },
    );
  }),

  http.post("/auth/login", async ({ request }) => {
    const body = (await request.json()) as { email: string; password: string };
    const db = getDb();
    const user = db.users.find((u) => u.email === body.email && u.password === body.password);
    if (!user) {
      return errorResponse(401, "Email or password is incorrect.");
    }
    return HttpResponse.json({
      access_token: issueAccess(user.id),
      refresh_token: issueRefresh(user.id),
      user: { id: user.id, email: user.email },
    });
  }),

  http.post("/auth/refresh", async ({ request }) => {
    const n = Number(localStorage.getItem("overload_mock_refresh_calls") ?? 0);
    localStorage.setItem("overload_mock_refresh_calls", String(n + 1));
    const body = (await request.json().catch(() => ({}))) as { refresh_token?: string };
    const m = body.refresh_token?.match(/^mock-refresh-(.+)-([^-]+)$/);
    if (
      !m ||
      localStorage.getItem("overload_mock_refresh_invalid") ||
      localStorage.getItem(`overload_mock_refresh_nonce_${m[1]}`) !== m[2]
    ) {
      return errorResponse(401, "Refresh token is invalid or expired.");
    }
    return HttpResponse.json({ access_token: issueAccess(m[1]), refresh_token: issueRefresh(m[1]) });
  }),

  http.get("/muscles", () => {
    const db = getDb();
    return HttpResponse.json(db.muscles);
  }),

  http.get("/exercises", ({ request }) => {
    const db = getDb();
    const url = new URL(request.url);
    const muscleId = url.searchParams.get("muscle_id");
    let list: Exercise[] = db.exercises;
    if (muscleId) list = list.filter((e) => e.muscle_id === muscleId);
    return HttpResponse.json(list);
  }),

  // Mirrors PATCH /exercises/{id} — see updateExercise() in lib/api/exercises.ts.
  http.patch("/exercises/:id", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const exercise = db.exercises.find((e) => e.id === params.id);
    if (!exercise) return errorResponse(404, "Exercise not found.");
    const body = (await request.json()) as Partial<{
      name: string;
      thumbnail_url: string | null;
      video_url: string | null;
      muscle_id: string;
      exercise_type: Exercise["exercise_type"];
      rest_time: number;
      equipment: string | null;
      tips: string | null;
      favorite: boolean;
      secondary_muscles: string[];
    }>;

    if (body.name !== undefined) exercise.name = body.name;
    if (body.thumbnail_url !== undefined) exercise.thumbnail_url = body.thumbnail_url;
    if (body.video_url !== undefined) exercise.video_url = body.video_url;
    if (body.exercise_type !== undefined) exercise.exercise_type = body.exercise_type;
    if (body.rest_time !== undefined) exercise.rest_time = body.rest_time;
    if (body.equipment !== undefined) exercise.equipment = body.equipment;
    if (body.tips !== undefined) exercise.tips = body.tips;
    if (body.muscle_id !== undefined) {
      exercise.muscle_id = body.muscle_id;
      exercise.primary_muscle = db.muscles.find((m) => m.id === body.muscle_id)?.name ?? "";
    }
    if (body.secondary_muscles !== undefined) {
      exercise.secondary_muscles = body.secondary_muscles
        .map((id) => db.muscles.find((m) => m.id === id))
        .filter((m): m is Exercise["secondary_muscles"][number] => m !== undefined);
    }
    if (body.favorite !== undefined) {
      exercise.favourite = body.favorite;
      db.favorites = db.favorites.filter(
        (f) => !(f.user_id === userId && f.exercise_id === exercise.id),
      );
      if (body.favorite) db.favorites.push({ user_id: userId, exercise_id: exercise.id });
    }

    saveDb(db);
    return HttpResponse.json(exercise);
  }),

  http.get("/exercises/:id/history", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const exerciseId = params.id as string;
    const db = getDb();
    const entries: ExerciseHistoryEntry[] = [];
    for (const session of db.workoutSessions) {
      if (session.user_id !== userId || !session.completed_at) continue;
      for (const we of session.exercises) {
        if (we.exercise_id !== exerciseId) continue;
        entries.push({
          workout_session_id: session.id,
          date: session.started_at,
          sets: we.sets.map((s) => ({
            set_number: s.set_number,
            set_type: s.set_type,
            actual_weight: s.actual_weight,
            actual_reps: s.actual_reps,
            actual_rir: s.actual_rir,
            ...(Object.fromEntries(segmentKeys.map((k) => [k, s[k] ?? null])) as unknown as Segment),
          })),
        });
      }
    }
    entries.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return HttpResponse.json(entries);
  }),

  http.get("/exercises/:id/last-set", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const exerciseId = params.id as string;
    const db = getDb();
    let best: { set: Set; date: string } | null = null;
    for (const session of db.workoutSessions) {
      if (session.user_id !== userId) continue;
      for (const we of session.exercises) {
        if (we.exercise_id !== exerciseId) continue;
        for (const s of we.sets) {
          if (!s.completed_at) continue;
          if (!best || new Date(s.completed_at) > new Date(best.date)) {
            best = { set: s, date: s.completed_at };
          }
        }
      }
    }
    if (!best) return new HttpResponse(null, { status: 204 });
    const result: LastSet = {
      actual_weight: best.set.actual_weight,
      actual_reps: best.set.actual_reps,
      actual_rir: best.set.actual_rir,
      logged_at: best.date,
    };
    return HttpResponse.json(result);
  }),

  http.post("/favorites", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const body = (await request.json()) as { exercise_id: string };
    const db = getDb();
    if (!db.favorites.some((f) => f.user_id === userId && f.exercise_id === body.exercise_id)) {
      db.favorites.push({ user_id: userId, exercise_id: body.exercise_id });
      saveDb(db);
    }
    return new HttpResponse(null, { status: 204 });
  }),

  http.delete("/favorites/:exerciseId", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const exerciseId = params.exerciseId as string;
    const db = getDb();
    db.favorites = db.favorites.filter(
      (f) => !(f.user_id === userId && f.exercise_id === exerciseId),
    );
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.get("/splits", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const splits = db.splits.filter((s) => s.user_id === userId).map(stripUser);
    return HttpResponse.json(splits);
  }),

  http.get("/splits/:id", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const split = db.splits.find((s) => s.id === params.id && s.user_id === userId);
    if (!split) return errorResponse(404, "Split not found.");
    return HttpResponse.json(stripUser(split));
  }),

  http.post("/splits", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const body = (await request.json()) as Omit<Split, "id">;
    const db = getDb();
    const split = { id: String(db.nextId.split++), user_id: userId, ...body };
    db.splits.push(split);
    saveDb(db);
    return HttpResponse.json(stripUser(split), { status: 201 });
  }),

  http.put("/splits/:id", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const idx = db.splits.findIndex((s) => s.id === params.id && s.user_id === userId);
    if (idx === -1) return errorResponse(404, "Split not found.");
    const body = (await request.json()) as Omit<Split, "id">;
    db.splits[idx] = { ...db.splits[idx], ...body };
    saveDb(db);
    return HttpResponse.json(stripUser(db.splits[idx]));
  }),

  http.delete("/splits/:id", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    db.splits = db.splits.filter((s) => !(s.id === params.id && s.user_id === userId));
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post("/workouts", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const body = (await request.json().catch(() => ({}))) as { split_id?: string | null };
    const db = getDb();
    const splitId = body.split_id ?? null;
    const split = db.splits.find((s) => s.id === splitId && s.user_id === userId);

    const exercises: WorkoutExercise[] = [];
    const defaults = (split?.default_exercise_ids ?? []).filter((id) =>
      db.exercises.some((e) => e.id === id),
    );
    if (split && defaults.length > 0) {
      for (const exerciseId of defaults) {
        exercises.push({
          id: String(db.nextId.workoutExercise++),
          exercise_id: exerciseId,
          order_index: exercises.length,
          superset_group_id: null,
          sets: [],
        });
      }
    } else if (split) {
      const favoriteIds = new Set(
        db.favorites.filter((f) => f.user_id === userId).map((f) => f.exercise_id),
      );
      for (const allocation of split.muscles) {
        const pool = db.exercises.filter((e) => e.muscle_id === allocation.muscle_id);
        const ordered = [
          ...pool.filter((e) => favoriteIds.has(e.id)),
          ...pool.filter((e) => !favoriteIds.has(e.id)),
        ];
        for (const exercise of ordered.slice(0, allocation.nr_of_exercises)) {
          exercises.push({
            id: String(db.nextId.workoutExercise++),
            exercise_id: exercise.id,
            order_index: exercises.length,
            superset_group_id: null,
            sets: [],
          });
        }
      }
    }

    const session: WorkoutSession & { user_id: string } = {
      id: String(db.nextId.workoutSession++),
      user_id: userId,
      split_id: splitId,
      started_at: new Date().toISOString(),
      completed_at: null,
      notes: null,
      exercises,
    };
    db.workoutSessions.push(session);
    saveDb(db);
    return HttpResponse.json(stripUser(session), { status: 201 });
  }),

  http.get("/workouts", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") ?? "50");
    // Cursor: only sessions that started before this timestamp (older page).
    const before = url.searchParams.get("before");
    const db = getDb();
    const sessions = db.workoutSessions
      .filter((s) => s.user_id === userId)
      .filter((s) => !before || new Date(s.started_at).getTime() < new Date(before).getTime())
      .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())
      .slice(0, limit)
      .map(({ id, split_id, started_at, completed_at, notes }) => ({
        id,
        split_id,
        started_at,
        completed_at,
        notes,
      }));
    return HttpResponse.json(sessions);
  }),

  http.get("/workouts/:id", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    return HttpResponse.json(stripUser(session));
  }),

  http.patch("/workouts/:id", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    const patch = (await request.json()) as Partial<
      Pick<WorkoutSession, "completed_at" | "notes" | "started_at">
    >;
    Object.assign(session, patch);
    saveDb(db);
    return HttpResponse.json(stripUser(session));
  }),

  http.delete("/workouts/:id", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    db.workoutSessions = db.workoutSessions.filter(
      (s) => !(s.id === params.id && s.user_id === userId),
    );
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post("/workouts/:id/exercises", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    const body = (await request.json()) as { exercise_id: string; order_index: number };
    // Mirrors the real backend's uniqueness rules so client bugs that send a
    // colliding index show up in the mock instead of only in production.
    if (session.exercises.some((e) => e.order_index === body.order_index)) {
      return errorResponse(409, "You cannot add this exercise.");
    }
    const we: WorkoutExercise = {
      id: String(db.nextId.workoutExercise++),
      exercise_id: body.exercise_id,
      order_index: body.order_index,
      superset_group_id: null,
      sets: [],
    };
    session.exercises.push(we);
    saveDb(db);
    return HttpResponse.json(we, { status: 201 });
  }),

  http.patch("/workouts/:id/exercises/:weId", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    const we = session.exercises.find((e) => e.id === params.weId);
    if (!we) return errorResponse(404, "Exercise not found.");
    const body = (await request.json()) as { exercise_id: string };
    we.exercise_id = body.exercise_id;
    we.sets = [];
    saveDb(db);
    return HttpResponse.json(we);
  }),

  http.delete("/workouts/:id/exercises/:weId", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    session.exercises = session.exercises.filter((e) => e.id !== params.weId);
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post("/workouts/:id/supersets", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    const body = (await request.json()) as { workout_exercise_ids: string[] };
    const groupId = db.nextId.supersetGroup++;
    for (const we of session.exercises) {
      if (body.workout_exercise_ids.includes(we.id)) we.superset_group_id = groupId;
    }
    saveDb(db);
    return HttpResponse.json({ superset_group_id: groupId });
  }),

  http.delete("/workouts/:id/supersets/:groupId", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const session = db.workoutSessions.find(
      (s) => s.id === params.id && s.user_id === userId,
    );
    if (!session) return errorResponse(404, "Workout not found.");
    for (const we of session.exercises) {
      if (we.superset_group_id === Number(params.groupId)) we.superset_group_id = null;
    }
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post("/workout-exercises/:weId/sets", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const weId = params.weId as string;
    const session = db.workoutSessions.find(
      (s) => s.user_id === userId && s.exercises.some((e) => e.id === weId),
    );
    if (!session) return errorResponse(404, "Exercise not found.");
    const we = session.exercises.find((e) => e.id === weId)!;
    const body = (await request.json()) as Omit<Set, "id" | "completed_at">;
    if (badSetType(body)) return errorResponse(422, "Unknown set type.");
    if (badSegment(body, db.exercises.find((e) => e.id === we.exercise_id))) {
      return errorResponse(422, "Invalid segment.");
    }
    if (we.sets.some((s) => s.set_number === body.set_number)) {
      return errorResponse(409, "You cannot add this set.");
    }
    const set: Set = {
      id: String(db.nextId.set++),
      completed_at: body.completed ? new Date().toISOString() : null,
      ...body,
    };
    we.sets.push(set);
    saveDb(db);
    return HttpResponse.json(set, { status: 201 });
  }),

  http.patch("/sets/:id", async ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const setId = params.id as string;
    let target: Set | undefined;
    let exercise: Exercise | undefined;
    for (const session of db.workoutSessions) {
      if (session.user_id !== userId) continue;
      for (const we of session.exercises) {
        const found = we.sets.find((s) => s.id === setId);
        if (found) {
          target = found;
          exercise = db.exercises.find((e) => e.id === we.exercise_id);
        }
      }
    }
    if (!target) return errorResponse(404, "Set not found.");
    const patch = (await request.json()) as Partial<Set>;
    if (badSetType(patch)) return errorResponse(422, "Unknown set type.");
    if (badSegment({ ...target, ...patch }, exercise)) return errorResponse(422, "Invalid segment.");
    Object.assign(target, patch);
    if (patch.completed && !target.completed_at) {
      target.completed_at = new Date().toISOString();
    }
    saveDb(db);
    return HttpResponse.json(target);
  }),

  http.delete("/sets/:id", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const setId = params.id as string;
    for (const session of db.workoutSessions) {
      if (session.user_id !== userId) continue;
      for (const we of session.exercises) {
        we.sets = we.sets.filter((s) => s.id !== setId);
      }
    }
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post("/users/upload-qr", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    const form = await request.formData();
    const file = form.get("file") as File | null;
    if (file) {
      qrFiles.set(userId, file);
      user.qr_code_url = "uploaded";
      saveDb(db);
    }
    return HttpResponse.json("uploaded");
  }),

  http.get("/users/qr-image", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const blob = qrFiles.get(userId);
    if (!blob) return errorResponse(404, "No QR code uploaded yet.");
    return new HttpResponse(blob, { headers: { "Content-Type": blob.type } });
  }),

  http.post("/users/profile-picture", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const form = await request.formData();
    const file = form.get("file") as File | null;
    if (!file) return errorResponse(400, "No file provided.");
    if (!PROFILE_PICTURE_TYPES.has(file.type)) {
      return errorResponse(400, "Only JPEG, PNG, or WebP images are allowed.");
    }
    if (file.size > PROFILE_PICTURE_MAX_BYTES) {
      return errorResponse(400, "Image must be 5MB or smaller.");
    }
    profilePictures.set(userId, file);
    return HttpResponse.json({ profile_picture_url: "uploaded" });
  }),

  http.get("/users/profile-picture", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    // Raw image bytes, 404 when none — what the client (apiRequestBlob) expects.
    const blob = profilePictures.get(userId);
    if (!blob) return errorResponse(404, "No profile picture.");
    return new HttpResponse(blob, { headers: { "Content-Type": blob.type } });
  }),

  http.delete("/users/profile-picture", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    profilePictures.delete(userId);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post("/users/membership", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    const body = (await request.json()) as { paid_at: string };
    user.membership_paid_at = body.paid_at;
    saveDb(db);
    const membership: Membership = {
      paid_at: body.paid_at,
      expires_at: membershipExpiry(body.paid_at),
    };
    return HttpResponse.json(membership);
  }),

  http.get("/users/membership", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user?.membership_paid_at) return errorResponse(404, "No payment logged yet.");
    const membership: Membership = {
      paid_at: user.membership_paid_at,
      expires_at: membershipExpiry(user.membership_paid_at),
    };
    return HttpResponse.json(membership);
  }),

  http.delete("/users/membership", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    user.membership_paid_at = null;
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.get("/users/rest-days", ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const user = getDb().users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    return HttpResponse.json({ dates: user.rest_dates ?? [], weekdays: user.rest_weekdays ?? [] });
  }),

  http.put("/users/rest-days/:date", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const date = String(params.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return errorResponse(400, "Date must be YYYY-MM-DD.");
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    user.rest_dates = [...new Set([...(user.rest_dates ?? []), date])].sort();
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.delete("/users/rest-days/:date", ({ params, request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    user.rest_dates = (user.rest_dates ?? []).filter((d) => d !== params.date);
    saveDb(db);
    return new HttpResponse(null, { status: 204 });
  }),

  http.put("/users/rest-weekdays", async ({ request }) => {
    const userId = requireAuth(request);
    if (isErr(userId)) return userId;
    const body = (await request.json()) as { weekdays?: unknown };
    const days = body.weekdays;
    if (!Array.isArray(days) || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      return errorResponse(400, "weekdays must be integers 0-6.");
    }
    const db = getDb();
    const user = db.users.find((u) => u.id === userId);
    if (!user) return errorResponse(404, "User not found.");
    user.rest_weekdays = [...new Set(days as number[])].sort();
    saveDb(db);
    return HttpResponse.json({ dates: user.rest_dates ?? [], weekdays: user.rest_weekdays });
  }),
];

/**
 * A 30-day membership, counted inclusively — the expiry date is still a
 * valid day (verified against real receipts: Jun 8 -> Jul 7, Aug 4 -> Sep 2,
 * Apr 30 -> May 29). Computed entirely in UTC — mixing a local-time
 * constructor with toISOString()'s UTC output silently shifts the result by
 * a day depending on the server's timezone.
 */
function membershipExpiry(paidAt: string): string {
  const [y, m, d] = paidAt.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 29)).toISOString().slice(0, 10);
}

function stripUser<T extends { user_id: string }>(obj: T): Omit<T, "user_id"> {
  const { user_id, ...rest } = obj;
  void user_id;
  return rest;
}
