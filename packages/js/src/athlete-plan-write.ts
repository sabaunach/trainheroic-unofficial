// Writes to the plan (template) layer of the logged-in athlete's own personal sessions.
//
// A personal session has two layers. The workout template (`summarizedSavedWorkout.workout`) holds
// the plan the app renders: each block (`workoutSet`) and, per exercise (`workoutSetExercise`), the
// set count (`param_count`) and the per-set targets (`param_N_data_M`). The saved copy
// (`saved_workout`) holds the athlete's entered values. The app reads the set count from the
// template, so writing targets only into the saved copy leaves a session showing "1 sets". The
// athlete owns the template of a personal session, and the same calendar endpoint the coach
// builder uses (`saveWorkoutSetExercises`) accepts it from an athlete login; a coach-scheduled
// workout's template is the coach's and is never written here.
// Runtime-agnostic: no `node:*`, so this runs on workerd.

import {
  coerceInt,
  isPersonalSession,
  isRecord,
  MAX_PARAM_SLOTS,
  savedWorkoutOf,
  str,
} from "./exercise-util";
import { fetchAthleteWorkouts } from "./athlete";
import type { TrainHeroicClient } from "./client";
import type { ProgramWorkout } from "@trainheroic-unofficial/dto";

/** The calendar endpoint that inserts (no `id`) or updates (with `id`) template exercise rows. */
export const SAVE_SET_EXERCISES_PATH = "/2.0/coach/calendar/saveWorkoutSetExercises";

/** One planned set: `param1` is the first tracked value (e.g. reps or seconds), `param2` the second. */
export type PlannedSet = { param1?: number | string; param2?: number | string };

type TemplateLocation = {
  programWorkout: ProgramWorkout;
  block: Record<string, unknown>;
  row: Record<string, unknown>;
};

function templateBlocks(pw: ProgramWorkout): Record<string, unknown>[] {
  if (!isRecord(pw)) return [];
  const ssw = isRecord(pw.summarizedSavedWorkout) ? pw.summarizedSavedWorkout : {};
  const workout = isRecord(ssw.workout) ? ssw.workout : {};
  return Array.isArray(workout.workoutSets) ? workout.workoutSets.filter(isRecord) : [];
}

function blockRows(block: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(block.workoutSetExercises) ? block.workoutSetExercises.filter(isRecord) : [];
}

/** Find the template row (`workoutSetExercise`) with this id among the day's workouts. */
export function findTemplateRow(
  workouts: readonly ProgramWorkout[],
  workoutSetExerciseId: number,
): TemplateLocation | null {
  for (const programWorkout of workouts) {
    for (const block of templateBlocks(programWorkout)) {
      const row = blockRows(block).find((r) => coerceInt(r.id) === workoutSetExerciseId);
      if (row) return { programWorkout, block, row };
    }
  }
  return null;
}

/** Find the program workout and saved set for a savedWorkoutSetId among the day's workouts. */
function findSavedSet(
  workouts: readonly ProgramWorkout[],
  savedWorkoutSetId: number,
): { programWorkout: ProgramWorkout; savedSet: Record<string, unknown> } | null {
  for (const programWorkout of workouts) {
    const sw = savedWorkoutOf(programWorkout);
    const sets = sw && Array.isArray(sw.workoutSets) ? sw.workoutSets.filter(isRecord) : [];
    const savedSet = sets.find((s) => coerceInt(s.id) === savedWorkoutSetId);
    if (savedSet) return { programWorkout, savedSet };
  }
  return null;
}

function slotValue(value: number | string | undefined): string {
  return value === undefined ? "" : String(value);
}

/**
 * Build the full `saveWorkoutSetExercises` entry for one template row. The endpoint returns HTTP
 * 500 when any of these fields is missing, so every one is always sent (see the coach builder's
 * `makeExercise` and references/workout-creation.md). Omit `id` to insert a new row into the block
 * named by `workoutSetId`; pass it to update that row in place. `param_count` (mirrored by
 * `set_num`) is the set count the app shows.
 */
export function buildTemplateRowPayload(args: {
  id?: number;
  exerciseId: number;
  workoutSetId: number;
  order: number;
  title?: string;
  instruction?: string;
  param1Type: number;
  param2Type: number;
  sets: readonly PlannedSet[];
  key: string;
}): Record<string, unknown> {
  const count = args.sets.length;
  if (count < 1 || count > MAX_PARAM_SLOTS) {
    throw new Error(`A planned exercise needs 1–${MAX_PARAM_SLOTS} sets; got ${count}.`);
  }
  const entry: Record<string, unknown> = {
    ...(args.id === undefined ? {} : { id: args.id }),
    exercise_id: args.exerciseId,
    workout_set_id: args.workoutSetId,
    set_id: args.workoutSetId,
    setKey: args.workoutSetId,
    title: args.title ?? "",
    instruction: args.instruction ?? "",
    order: args.order,
    param_1_type: args.param1Type,
    param_2_type: args.param2Type,
    workout_set_exercise_template_id: null,
    no_sets: 0,
    param_count: count,
    set_num: count,
    key: args.key,
    video_url: "",
    thumbnail_url: "",
    tags: [],
    eType: "e",
    use_count: 0,
  };
  for (let slot = 1; slot <= MAX_PARAM_SLOTS; slot += 1) {
    const set = args.sets[slot - 1];
    entry[`param_1_data_${slot}`] = set ? slotValue(set.param1) : "";
    entry[`param_2_data_${slot}`] = set ? slotValue(set.param2) : "";
  }
  return entry;
}

/** Update-in-place payload for an existing template row, keeping its exercise, types and cue. */
function templateRowUpdate(
  row: Record<string, unknown>,
  sets: readonly PlannedSet[],
): Record<string, unknown> {
  const id = coerceInt(row.id);
  const exerciseId = coerceInt(row.exercise_id);
  const workoutSetId = coerceInt(row.set_id);
  if (id === null || exerciseId === null || workoutSetId === null) {
    throw new Error("The session's plan row is missing its id, exercise_id or set_id.");
  }
  return buildTemplateRowPayload({
    id,
    exerciseId,
    workoutSetId,
    order: coerceInt(row.order) ?? 1,
    title: str(row.title) ?? "",
    instruction: str(row.instruction) ?? "",
    param1Type: coerceInt(row.param_1_type) ?? 0,
    param2Type: coerceInt(row.param_2_type) ?? 0,
    sets,
    key: `k::${id}`,
  });
}

/**
 * For a set prescription on a personal session, write each exercise's planned sets into the
 * template as well, so the app shows the real set count and targets. Returns the number of
 * template rows written: 0 when the workout is coach-scheduled (its template is the coach's) or
 * has no template on the day's read, in which case nothing is sent.
 */
export async function writePersonalPlanRows(
  client: TrainHeroicClient,
  workouts: readonly ProgramWorkout[],
  savedWorkoutSetId: number,
  results: ReadonlyArray<{ savedWorkoutSetExerciseId: number; sets: readonly PlannedSet[] }>,
): Promise<number> {
  const located = findSavedSet(workouts, savedWorkoutSetId);
  if (!located || !isPersonalSession(located.programWorkout)) return 0;
  const savedRows = blockRows(located.savedSet);
  const payloads: Record<string, unknown>[] = [];
  for (const result of results) {
    const saved = savedRows.find((r) => coerceInt(r.id) === result.savedWorkoutSetExerciseId);
    const templateId = saved ? coerceInt(saved.workout_set_exercise_id) : null;
    const template = templateId === null ? null : findTemplateRow(workouts, templateId);
    if (!template) continue;
    payloads.push(templateRowUpdate(template.row, result.sets));
  }
  if (payloads.length === 0) return 0;
  const res = await client.request("POST", SAVE_SET_EXERCISES_PATH, { body: payloads });
  if (!res.ok) {
    throw new Error(
      `The entered values were saved, but updating the session plan failed (HTTP ${res.status}), ` +
        "so the app may still show the old set count.",
    );
  }
  return payloads.length;
}

export type BlockExerciseAdded = {
  exerciseId: number;
  title: string | null;
  /** The new row's savedWorkoutSetExerciseId, for athlete_log_set; null if the saved copy has none yet. */
  savedWorkoutSetExerciseId: number | null;
};

export type AddToBlockResult = {
  savedWorkoutSetId: number;
  exercisesInBlock: number;
  added: BlockExerciseAdded[];
};

/**
 * Add library exercises to an existing block of one of the athlete's personal sessions, turning
 * the block into a superset (TrainHeroic has no separate superset object: a block holding several
 * exercises renders as A1, A2, ...). Each exercise is inserted into the block's template with its
 * planned sets. The exercise's default units are stored by the insert, so `param1`/`param2` follow
 * them (see athlete_exercises). Refuses a coach-scheduled workout. Re-reads the day afterwards to
 * return the new rows' savedWorkoutSetExerciseIds.
 */
export async function addExercisesToBlock(
  client: TrainHeroicClient,
  args: {
    date: string;
    savedWorkoutSetId: number;
    exercises: ReadonlyArray<{ exerciseId: number; sets: readonly PlannedSet[] }>;
  },
): Promise<AddToBlockResult> {
  const workouts = await fetchAthleteWorkouts(client, args.date, args.date);
  const located = findSavedSet(workouts, args.savedWorkoutSetId);
  if (!located) {
    throw new Error(
      `Saved workout set ${args.savedWorkoutSetId} not found on ${args.date}. Read the ids from athlete_log_targets.`,
    );
  }
  if (!isPersonalSession(located.programWorkout)) {
    throw new Error(
      "That block is in a coach-scheduled workout, not a personal session. Only personal sessions can be regrouped.",
    );
  }
  const workoutSetId = coerceInt(located.savedSet.workout_set_id);
  const block =
    workoutSetId === null
      ? undefined
      : templateBlocks(located.programWorkout).find((b) => coerceInt(b.id) === workoutSetId);
  if (workoutSetId === null || !block) {
    throw new Error(`The plan for saved workout set ${args.savedWorkoutSetId} could not be read.`);
  }
  const lastOrder = Math.max(0, ...blockRows(block).map((r) => coerceInt(r.order) ?? 0));
  // Rows already in the block, so the read-back below only reports the ones this call added.
  const existingSavedIds = new Set(
    blockRows(located.savedSet)
      .map((r) => coerceInt(r.id))
      .filter((id): id is number => id !== null),
  );
  const payloads = args.exercises.map((ex, i) =>
    buildTemplateRowPayload({
      exerciseId: ex.exerciseId,
      workoutSetId,
      order: lastOrder + i + 1,
      // The insert stores the exercise's library units whatever is sent here.
      param1Type: 0,
      param2Type: 0,
      sets: ex.sets,
      key: `k::${workoutSetId}${lastOrder + i + 1}`,
    }),
  );
  const res = await client.request("POST", SAVE_SET_EXERCISES_PATH, { body: payloads });
  if (!res.ok) throw new Error(`Adding exercises to the block failed (HTTP ${res.status}).`);

  const after = await fetchAthleteWorkouts(client, args.date, args.date);
  const savedAfter = findSavedSet(after, args.savedWorkoutSetId);
  const savedRows = savedAfter ? blockRows(savedAfter.savedSet) : [];
  const templateAfter = savedAfter
    ? templateBlocks(savedAfter.programWorkout).find((b) => coerceInt(b.id) === workoutSetId)
    : undefined;
  const templateRows = templateAfter ? blockRows(templateAfter) : [];
  const claimed = new Set<number>(existingSavedIds);
  const added = args.exercises.map((ex) => {
    const saved = savedRows.find((r) => {
      const id = coerceInt(r.id);
      return id !== null && !claimed.has(id) && coerceInt(r.exercise_id) === ex.exerciseId;
    });
    const savedId = saved ? coerceInt(saved.id) : null;
    if (savedId !== null) claimed.add(savedId);
    const template = templateRows.find((r) => coerceInt(r.exercise_id) === ex.exerciseId);
    return {
      exerciseId: ex.exerciseId,
      title: str(template?.title) ?? str(saved?.exercise_title) ?? null,
      savedWorkoutSetExerciseId: savedId,
    };
  });
  return {
    savedWorkoutSetId: args.savedWorkoutSetId,
    exercisesInBlock: templateRows.length,
    added,
  };
}
