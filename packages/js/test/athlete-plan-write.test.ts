import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTemplateRowPayload, SAVE_SET_EXERCISES_PATH } from "../src/athlete-plan-write";
import { prescribeAthleteSet } from "../src/athlete-set-write";
import { TrainHeroicClient } from "../src/client";

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const DATE = "2026-11-26";
// savedWorkoutSetId, the template block it copies (its workout_set_id), the saved row
// (savedWorkoutSetExerciseId), and the template row it copies (its workout_set_exercise_id).
const SAVED_SET_ID = 5000;
const BLOCK_ID = 700;
const SAVED_ROW_ID = 9000;
const TEMPLATE_ROW_ID = 800;
const WALL_SIT = 371;

function emptySlots(prefix: "param_1" | "param_2"): Record<string, string> {
  const slots: Record<string, string> = {};
  for (let i = 1; i <= 10; i += 1) slots[`${prefix}_data_${i}`] = "";
  return slots;
}

/** A template row as the range read returns it: a fresh personal-session row is one empty set. */
function templateRow(id: number, exerciseId: number, order: number, title: string) {
  return {
    id,
    set_id: BLOCK_ID,
    exercise_id: exerciseId,
    order,
    title,
    instruction: "",
    no_sets: 0,
    param_1_type: 4,
    param_2_type: 0,
    param_count: 1,
    workout_set_exercise_template_id: null,
    ...emptySlots("param_1"),
    ...emptySlots("param_2"),
  };
}

function savedRow(id: number, templateId: number, exerciseId: number, title: string) {
  const row: Record<string, unknown> = {
    id,
    saved_workout_set_id: SAVED_SET_ID,
    workout_set_exercise_id: templateId,
    exercise_id: exerciseId,
    exercise_title: title,
    param_1_type: 4,
    no_sets: 0,
  };
  for (let i = 1; i <= 10; i += 1) {
    row[`param_1_data_${i}`] = "";
    row[`param_${i}_made`] = 0;
  }
  return row;
}

/** One day holding a single session whose block has the given template and saved rows. */
function day(
  personal: boolean,
  templateRows: Record<string, unknown>[],
  savedRows: Record<string, unknown>[],
) {
  return [
    {
      id: 12345,
      date: DATE,
      personal_cal: personal,
      summarizedSavedWorkout: {
        workout: {
          id: 600,
          workoutSets: [
            { id: BLOCK_ID, workout_id: 600, order: 1, workoutSetExercises: templateRows },
          ],
        },
        saved_workout: {
          id: 8000,
          workoutSets: [
            {
              id: SAVED_SET_ID,
              workout_set_id: BLOCK_ID,
              saved_workout_id: 8000,
              is_super_set: 0,
              workoutSetExercises: savedRows,
            },
          ],
        },
      },
    },
  ];
}

type Captured = { method: string; url: string; body: unknown };

/** Stub fetch: each range read returns the next day in `reads` (the last one repeats). */
function stubFetch(reads: unknown[], planStatus = 200): Captured[] {
  const writes: Captured[] = [];
  let readCount = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth")) return json({ id: 1, session_id: "s" });
      if (url.includes("/3.0/athlete/programworkout/range")) {
        const next = reads[Math.min(readCount, reads.length - 1)];
        readCount += 1;
        return json(next);
      }
      if (init?.method === "PUT" || init?.method === "POST") {
        const body = init.body ? JSON.parse(String(init.body)) : null;
        writes.push({ method: init.method, url, body });
        if (url.includes(SAVE_SET_EXERCISES_PATH)) return json([], planStatus);
        return json({ ok: 1 });
      }
      return json({});
    }),
  );
  return writes;
}

const client = () => new TrainHeroicClient("a@b.com", "pw");
const threeHolds = [{ param1: 30 }, { param1: 30 }, { param1: 30 }];

describe("prescribeAthleteSet on a personal session", () => {
  it("also writes the set count and targets to the session plan", async () => {
    const writes = stubFetch([
      day(
        true,
        [templateRow(TEMPLATE_ROW_ID, WALL_SIT, 1, "Wall Sit")],
        [savedRow(SAVED_ROW_ID, TEMPLATE_ROW_ID, WALL_SIT, "Wall Sit")],
      ),
    ]);

    const result = await prescribeAthleteSet(client(), {
      date: DATE,
      savedWorkoutSetId: SAVED_SET_ID,
      results: [{ savedWorkoutSetExerciseId: SAVED_ROW_ID, sets: threeHolds }],
    });

    expect(result).toEqual({
      savedWorkoutSetId: SAVED_SET_ID,
      exercisesPrescribed: 1,
      planRowsUpdated: 1,
    });
    // The saved-copy write still happens, unchanged.
    expect(writes.some((w) => w.url.includes(`/savedworkoutsetexercise/${SAVED_ROW_ID}`))).toBe(
      true,
    );
    const plan = writes.find((w) => w.url.includes(SAVE_SET_EXERCISES_PATH));
    expect(plan?.method).toBe("POST");
    const [row] = (plan?.body ?? []) as Record<string, unknown>[];
    expect(row).toMatchObject({
      id: TEMPLATE_ROW_ID,
      exercise_id: WALL_SIT,
      workout_set_id: BLOCK_ID,
      set_id: BLOCK_ID,
      setKey: BLOCK_ID,
      param_1_type: 4,
      param_2_type: 0,
      no_sets: 0,
      param_count: 3,
      set_num: 3,
      param_1_data_1: "30",
      param_1_data_3: "30",
      param_1_data_4: "",
      param_2_data_1: "",
      eType: "e",
    });
  });

  it("leaves a coach-scheduled plan alone", async () => {
    const writes = stubFetch([
      day(
        false,
        [templateRow(TEMPLATE_ROW_ID, WALL_SIT, 1, "Wall Sit")],
        [savedRow(SAVED_ROW_ID, TEMPLATE_ROW_ID, WALL_SIT, "Wall Sit")],
      ),
    ]);

    const result = await prescribeAthleteSet(client(), {
      date: DATE,
      savedWorkoutSetId: SAVED_SET_ID,
      results: [{ savedWorkoutSetExerciseId: SAVED_ROW_ID, sets: threeHolds }],
    });

    expect(result.planRowsUpdated).toBe(0);
    expect(writes.some((w) => w.url.includes(SAVE_SET_EXERCISES_PATH))).toBe(false);
  });

  it("says the plan write failed after the saved values went through", async () => {
    stubFetch(
      [
        day(
          true,
          [templateRow(TEMPLATE_ROW_ID, WALL_SIT, 1, "Wall Sit")],
          [savedRow(SAVED_ROW_ID, TEMPLATE_ROW_ID, WALL_SIT, "Wall Sit")],
        ),
      ],
      500,
    );

    await expect(
      prescribeAthleteSet(client(), {
        date: DATE,
        savedWorkoutSetId: SAVED_SET_ID,
        results: [{ savedWorkoutSetExerciseId: SAVED_ROW_ID, sets: threeHolds }],
      }),
    ).rejects.toThrow(/updating the session plan failed \(HTTP 500\)/);
  });
});

describe("prescribeAthleteSet plan-write safety", () => {
  it("keeps the row's video, tags, reference max and template link instead of clearing them", async () => {
    const row = {
      ...templateRow(TEMPLATE_ROW_ID, WALL_SIT, 1, "Wall Sit"),
      video_url: "https://video.example/wall-sit",
      thumbnail_url: "https://img.example/wall-sit.jpg",
      tags: ["legs"],
      reference_max_exercise_id: 55,
      workout_set_exercise_template_id: 77,
    };
    const writes = stubFetch([
      day(true, [row], [savedRow(SAVED_ROW_ID, TEMPLATE_ROW_ID, WALL_SIT, "Wall Sit")]),
    ]);
    await prescribeAthleteSet(client(), {
      date: DATE,
      savedWorkoutSetId: SAVED_SET_ID,
      results: [{ savedWorkoutSetExerciseId: SAVED_ROW_ID, sets: threeHolds }],
    });
    const plan = writes.find((w) => w.url.includes(SAVE_SET_EXERCISES_PATH));
    const [sent] = (plan?.body ?? []) as Record<string, unknown>[];
    expect(sent).toMatchObject({
      video_url: "https://video.example/wall-sit",
      thumbnail_url: "https://img.example/wall-sit.jpg",
      tags: ["legs"],
      reference_max_exercise_id: 55,
      workout_set_exercise_template_id: 77,
    });
  });

  it("falls back to the block id when the plan row has no set_id", async () => {
    const { set_id: _dropped, ...row } = templateRow(TEMPLATE_ROW_ID, WALL_SIT, 1, "Wall Sit");
    const writes = stubFetch([
      day(true, [row], [savedRow(SAVED_ROW_ID, TEMPLATE_ROW_ID, WALL_SIT, "Wall Sit")]),
    ]);
    await prescribeAthleteSet(client(), {
      date: DATE,
      savedWorkoutSetId: SAVED_SET_ID,
      results: [{ savedWorkoutSetExerciseId: SAVED_ROW_ID, sets: threeHolds }],
    });
    const plan = writes.find((w) => w.url.includes(SAVE_SET_EXERCISES_PATH));
    const [sent] = (plan?.body ?? []) as Record<string, unknown>[];
    expect(sent).toMatchObject({ set_id: BLOCK_ID, workout_set_id: BLOCK_ID });
  });

  it("fails before any write when a plan row is unusable", async () => {
    const { id: _id, ...row } = templateRow(TEMPLATE_ROW_ID, WALL_SIT, 1, "Wall Sit");
    const broken = { ...row, id: TEMPLATE_ROW_ID, exercise_id: null };
    const writes = stubFetch([
      day(true, [broken], [savedRow(SAVED_ROW_ID, TEMPLATE_ROW_ID, WALL_SIT, "Wall Sit")]),
    ]);
    await expect(
      prescribeAthleteSet(client(), {
        date: DATE,
        savedWorkoutSetId: SAVED_SET_ID,
        results: [{ savedWorkoutSetExerciseId: SAVED_ROW_ID, sets: threeHolds }],
      }),
    ).rejects.toThrow(/missing its id, exercise_id or set_id/);
    expect(writes).toHaveLength(0);
  });
});

describe("buildTemplateRowPayload", () => {
  const base = {
    id: 9,
    exerciseId: 1,
    workoutSetId: 2,
    order: 1,
    param1Type: 3,
    param2Type: 1,
    key: "k::1",
  };

  it("fills all ten slots of both params", () => {
    const row = buildTemplateRowPayload({ ...base, sets: [{ param1: 5, param2: 225 }] });
    for (let i = 1; i <= 10; i += 1) {
      expect(row).toHaveProperty(`param_1_data_${i}`);
      expect(row).toHaveProperty(`param_2_data_${i}`);
    }
    expect(row.param_2_data_1).toBe("225");
  });

  it("rejects zero or more than ten sets", () => {
    expect(() => buildTemplateRowPayload({ ...base, sets: [] })).toThrow(/1–10 sets/);
    const eleven = Array.from({ length: 11 }, () => ({ param1: 1 }));
    expect(() => buildTemplateRowPayload({ ...base, sets: eleven })).toThrow(/1–10 sets/);
  });
});
