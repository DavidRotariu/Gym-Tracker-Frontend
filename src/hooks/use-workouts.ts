import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import * as workoutsApi from "@/lib/api/workouts";
import { ApiRequestError } from "@/lib/api/client";
import { MAX_WORKOUT_MS, hasLoggedSets, workoutEndTime } from "@/lib/format";
import type { WorkoutPatch } from "@/lib/api/workouts";
import type { WorkoutSession, WorkoutSessionSummary } from "@/types";
import { sessionWrite, sessionWriteKey } from "./use-workout-session";

/**
 * Ends an abandoned workout: saved if anything was logged, deleted if not.
 * Decides on the server's copy, never the cache — a tab left open since the
 * start still shows it empty, and used to delete workouts logged elsewhere.
 * Returns the finished session, or null if it's gone.
 */
async function closeOutWorkout(qc: QueryClient, id: string): Promise<WorkoutSession | null> {
  const latest = await workoutsApi.getWorkout(id).catch((err) => {
    if (err instanceof ApiRequestError && err.status === 404) return null;
    throw err;
  });
  if (!latest) return null;
  if (!latest.completed_at) {
    if (!hasLoggedSets(latest)) {
      await workoutsApi.deleteWorkout(id);
      return null;
    }
    latest.completed_at = workoutEndTime(latest, Date.now());
    await workoutsApi.patchWorkout(id, { completed_at: latest.completed_at });
    invalidateExerciseHistory(qc);
  }
  qc.setQueryData(["workouts", id], latest);
  return latest;
}

/**
 * Loading the list also closes out abandoned workouts, so a forgotten Finish
 * shows up in History, the streak and "Up next" as soon as the app is opened.
 */
const historyQuery = {
  queryKey: ["workouts"],
  queryFn: async ({ client: qc }: { client: QueryClient }) => {
    const list = await workoutsApi.getWorkouts({ limit: 50 });
    const closed = await Promise.all(
      list.map(async (s) => {
        // Edits still queued on this device: the server's copy isn't complete yet.
        if (s.completed_at || isLiveSession(s) || qc.isMutating({ mutationKey: sessionWriteKey(s.id) })) return s;
        try {
          const done = await closeOutWorkout(qc, s.id);
          return done && { ...s, completed_at: done.completed_at };
        } catch {
          return s; // still open; the next load tries again
        }
      }),
    );
    return closed.filter((s) => s !== null);
  },
};

/** A finished/deleted workout changes every exercise's "previous" values and PRs. */
export function invalidateExerciseHistory(qc: QueryClient) {
  // Mark stale only: whatever is mounted right now (the cards behind the finish
  // summary, or the page being discarded) is about to go away, so refetching it
  // would be wasted requests. Anything that mounts later refetches as stale.
  qc.invalidateQueries({ queryKey: ["exercise-history"], refetchType: "none" });
  qc.invalidateQueries({ queryKey: ["last-set"], refetchType: "none" });
}

export function useWorkoutHistory() {
  return useQuery(historyQuery);
}

export function useWorkout(id: string | null) {
  const qc = useQueryClient();
  // Coming back to the app (or back online) mid-write would refetch pre-write
  // server state over the optimistic values — the write queue's own drain
  // refetch (see sessionWrite) covers it instead.
  const idle = () => id === null || qc.isMutating({ mutationKey: sessionWriteKey(id) }) === 0;
  return useQuery({
    queryKey: ["workouts", id],
    queryFn: () => workoutsApi.getWorkout(id as string),
    enabled: id !== null,
    refetchOnWindowFocus: idle,
    refetchOnReconnect: idle,
  });
}

/**
 * Sessions this tab just created (not resumed). The workout page presets their
 * split's exercises with last time's sets once, on first open — never again,
 * so sets deleted on purpose don't come back on a reload.
 */
export const freshlyStarted = new Set<string>();

export function useStartWorkout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (splitId: string | null) => workoutsApi.startWorkout(splitId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["workouts"] }),
  });
}

/**
 * The one way to start a workout: resumes the in-progress session if there
 * is one instead of creating a second (orphaned) one, waits for the history
 * list if it hasn't loaded yet rather than assuming "none in progress", and
 * ignores a second tap while the first is still starting.
 */
export function useStartOrResumeWorkout() {
  const qc = useQueryClient();
  const router = useRouter();
  const start = useStartWorkout();
  const busy = useRef(false);
  // Own state, not start.isPending: the history check before the start
  // request is part of the same action, and it has to show as pending and
  // be able to fail visibly too.
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(
    splitId: string | null,
    opts: { replace?: boolean; onDone?: () => void } = {},
  ) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      // Always ask the server, never trust the cache: ensureQueryData returns a
      // stale list as-is, so a second tab (or device) that had loaded the list
      // before a workout was started elsewhere went on to start another one.
      const history = await qc.fetchQuery({ ...historyQuery, staleTime: 0 });
      // Abandoned ones (past the 3h cap) were closed out by that fetch.
      let id = history.find((s) => isLiveSession(s))?.id;
      if (!id) {
        id = (await start.mutateAsync(splitId)).id;
        freshlyStarted.add(id);
      }
      opts.onDone?.();
      const url = `/workout/${id}`;
      if (opts.replace) router.replace(url);
      else router.push(url);
    } catch (err) {
      setError(
        err instanceof Error && err.message ? err.message : "Couldn't start the workout. Try again.",
      );
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return { run, isPending: pending, error };
}

/** An unfinished session still within the auto-end window — i.e. one that
 *  "Resume workout" should actually go back to. */
export function isLiveSession(s: WorkoutSessionSummary, now = Date.now()): boolean {
  return !s.completed_at && now - new Date(s.started_at).getTime() <= MAX_WORKOUT_MS;
}

export function usePatchWorkout(id: string) {
  const qc = useQueryClient();
  const write = sessionWrite(qc, id);
  return useMutation({
    // Same queue as the session's set writes, so Finish only lands after
    // every edit made before it has reached the server.
    mutationKey: write.mutationKey,
    scope: write.scope,
    meta: { failure: "Workout not finished — it's still open." },
    mutationFn: (patch: WorkoutPatch) => workoutsApi.patchWorkout(id, patch),
    onSuccess: (_data, patch) => {
      if (patch.completed_at) invalidateExerciseHistory(qc);
      // The home screen's "Resume workout" button reads the cached list, and
      // that query is inactive while you're on the workout page — invalidating
      // alone leaves a stale in-progress entry showing until refetch lands.
      // Write the change into the list directly so there's no stale window.
      qc.setQueryData<WorkoutSessionSummary[]>(["workouts"], (list) =>
        list?.map((s) => (s.id === id ? { ...s, ...patch } : s)),
      );
      qc.invalidateQueries({ queryKey: ["workouts"] });
      qc.invalidateQueries({ queryKey: ["workouts", id] });
    },
  });
}

/** The session page's 3h auto-end. Queued behind its set writes, so the
 *  server's copy is complete by the time closeOutWorkout reads it. */
export function useCloseOutWorkout(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: sessionWriteKey(id),
    scope: sessionWrite(qc, id).scope,
    meta: { failure: "Workout not finished — it's still open." },
    mutationFn: () => closeOutWorkout(qc, id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["workouts"], exact: true }),
  });
}

/**
 * `sessionId` puts the delete in that session's write queue, so a discard
 * lands after every queued edit instead of racing it (edits sent after a
 * delete would 404 into error toasts).
 */
export function useDeleteWorkout(sessionId?: string) {
  const qc = useQueryClient();
  return useMutation({
    ...(sessionId ? { mutationKey: sessionWriteKey(sessionId), scope: sessionWrite(qc, sessionId).scope } : {}),
    meta: {
      failure: sessionId
        ? "Workout not discarded — it's still open."
        : "Workout not deleted — it's still in your history.",
    },
    mutationFn: (id: string) => workoutsApi.deleteWorkout(id),
    // Drop it from the cached list immediately so a discarded workout can't
    // keep showing up as "in progress" while the delete is in flight.
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: ["workouts"], exact: true });
      const previous = qc.getQueryData<WorkoutSessionSummary[]>(["workouts"]);
      qc.setQueryData<WorkoutSessionSummary[]>(["workouts"], (list) =>
        list?.filter((s) => s.id !== id),
      );
      return { removed: previous?.find((s) => s.id === id) };
    },
    onError: (_err, _id, context) => {
      const removed = context?.removed;
      if (!removed) return;
      qc.setQueryData<WorkoutSessionSummary[]>(["workouts"], (list) =>
        list && !list.some((s) => s.id === removed.id) ? [...list, removed] : list,
      );
    },
    onSuccess: () => invalidateExerciseHistory(qc),
    onSettled: () => qc.invalidateQueries({ queryKey: ["workouts"], exact: true }),
  });
}
