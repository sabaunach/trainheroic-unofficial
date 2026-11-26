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
import type { TrainHeroicClient } from "./client";
import type { ProgramWorkout } from "@trainheroic-unofficial/dto";

/** The calendar endpoint that updates template exercise rows (by `id`). */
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
 * `makeExercise` and references/workout-creation.md). `id` is the row updated in place.
 * `param_count` (mirrored by `set_num`) is the set count the app shows.
 */
export function buildTemplateRowPayload(args: {
  id: number;
  exerciseId: number;
  workoutSetId: number;
  order: number;
  title?: string;
  instruction?: string;
  param1Type: number;
  param2Type: number;
  sets: readonly PlannedSet[];
  key: string;
  /** Kept from the existing row so an update does not clear them. */
  videoUrl?: string;
  thumbnailUrl?: string;
  tags?: unknown[];
  referenceMaxExerciseId?: number | null;
  templateId?: number | null;
}): Record<string, unknown> {
  const count = args.sets.length;
  if (count < 1 || count > MAX_PARAM_SLOTS) {
    throw new Error(`A planned exercise needs 1–${MAX_PARAM_SLOTS} sets; got ${count}.`);
  }
  const entry: Record<string, unknown> = {
    id: args.id,
    exercise_id: args.exerciseId,
    workout_set_id: args.workoutSetId,
    set_id: args.workoutSetId,
    setKey: args.workoutSetId,
    title: args.title ?? "",
    instruction: args.instruction ?? "",
    order: args.order,
    param_1_type: args.param1Type,
    param_2_type: args.param2Type,
    workout_set_exercise_template_id: args.templateId ?? null,
    no_sets: 0,
    param_count: count,
    set_num: count,
    key: args.key,
    video_url: args.videoUrl ?? "",
    thumbnail_url: args.thumbnailUrl ?? "",
    tags: args.tags ?? [],
    reference_max_exercise_id: args.referenceMaxExerciseId ?? null,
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
  { row, block }: TemplateLocation,
  sets: readonly PlannedSet[],
): Record<string, unknown> {
  const id = coerceInt(row.id);
  const exerciseId = coerceInt(row.exercise_id);
  const workoutSetId = coerceInt(row.set_id) ?? coerceInt(block.id);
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
    videoUrl: str(row.video_url) ?? "",
    thumbnailUrl: str(row.thumbnail_url) ?? "",
    tags: Array.isArray(row.tags) ? row.tags : [],
    referenceMaxExerciseId: coerceInt(row.reference_max_exercise_id),
    templateId: coerceInt(row.workout_set_exercise_template_id),
  });
}

/**
 * For a set prescription on a personal session, build the template-row updates that carry each
 * exercise's planned sets into the plan, so the app shows the real set count and targets. Pure:
 * call it before any write so a bad plan row fails without leaving a half-applied prescription.
 * Returns no rows when the workout is coach-scheduled (its template is the coach's) or a saved
 * row has no template on the day's read.
 */
export function planPersonalPlanRows(
  workouts: readonly ProgramWorkout[],
  savedWorkoutSetId: number,
  results: ReadonlyArray<{ savedWorkoutSetExerciseId: number; sets: readonly PlannedSet[] }>,
): Record<string, unknown>[] {
  const located = findSavedSet(workouts, savedWorkoutSetId);
  if (!located || !isPersonalSession(located.programWorkout)) return [];
  const savedRows = blockRows(located.savedSet);
  const payloads: Record<string, unknown>[] = [];
  for (const result of results) {
    const saved = savedRows.find((r) => coerceInt(r.id) === result.savedWorkoutSetExerciseId);
    const templateId = saved ? coerceInt(saved.workout_set_exercise_id) : null;
    const template = templateId === null ? null : findTemplateRow(workouts, templateId);
    if (!template) continue;
    payloads.push(templateRowUpdate(template, result.sets));
  }
  return payloads;
}

/** POST the rows from {@link planPersonalPlanRows}; returns how many were written (0 sends nothing). */
export async function writePlanRows(
  client: TrainHeroicClient,
  payloads: readonly Record<string, unknown>[],
): Promise<number> {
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
