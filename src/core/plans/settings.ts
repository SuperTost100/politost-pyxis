import { ONLY_IN_EXAM } from "../sources/shared";
import type Database from "better-sqlite3";
import { z } from "zod";
import { PLAN_TITLE_MAX } from "../../shared/plan-file";
import { examSessionsSchema } from "../../shared/exam-sessions";
import { partTextSql } from "../study/partText";
import { saveSessions } from "./sessions";
import { unfinishedActivities } from "./unfinished";

export const planSettingsSchema = z.object({
  planId: z.string().min(1),
  title: z.string().trim().min(1).max(PLAN_TITLE_MAX),
  target: z.number().finite().min(0.5).max(1),
  /** The plan's exam sessions, replacing the old list. Empty is "No date yet". */
  sessions: examSessionsSchema,
});

export function savePlanSettings(
  db: Database.Database,
  input: z.input<typeof planSettingsSchema>,
  now = Date.now(),
) {
  const settings = planSettingsSchema.parse(input);
  return db.transaction(() => {
    const result = db
      .prepare(
        "UPDATE plans SET title=?,target=?,updated_at=? WHERE id=? AND status!='building'",
      )
      .run(settings.title, settings.target, now, settings.planId);
    if (!result.changes) throw new Error("plan-missing-or-building");
    saveSessions(db, settings.planId, settings.sessions, now);
    return { ok: true as const };
  })();
}

/** Sets a finished exam aside, or brings it back. An archived plan drops out of review queues, counts and recommendations. */
export function setPlanArchived(
  db: Database.Database,
  planId: string,
  archived: boolean,
  now = Date.now(),
) {
  const result = db
    .prepare(
      "UPDATE plans SET archived_at=?,updated_at=? WHERE id=? AND status!='building'",
    )
    .run(archived ? now : null, now, planId);
  if (!result.changes) throw new Error("plan-missing-or-building");
  return { ok: true as const };
}

/**
 * What deleting a plan takes with it, for the confirmation that lists it: its topics, the lessons Pyxis wrote, the
 * quizzes, diagnostics and reviews and the simulations the student handed in, its flashcards, its maps, the exercises
 * written for it and the activities not handed in yet ("Da finire"). Everything the delete removes counts: an archived
 * plan, topics a rebuild set aside with their lessons and cards, and cards the student removed but could still restore.
 * A lesson in parts counts once, as soon as one of its parts is written, however many parts it has, and every text of
 * a part (one per level it was written at) is part of it (`partTextSql`).
 *
 * `files` are the ones the student has nowhere else in Pyxis: an imported exam keeps its files out of the Library.
 */
export function planFootprint(db: Database.Database, planId: string) {
  const row = db
    .prepare(
      `SELECT
        (SELECT count(*) FROM topics WHERE plan_id = @plan) AS topics,
        (SELECT count(*) FROM items i WHERE i.plan_id = @plan AND i.kind = 'lesson'
          AND NOT EXISTS (SELECT 1 FROM lesson_parts lp WHERE ${partTextSql("lp", "i")}))
          + (SELECT count(*) FROM lesson_outlines o WHERE o.plan_id = @plan
            AND EXISTS (SELECT 1 FROM lesson_parts lp WHERE lp.outline_id = o.id AND lp.item_id IS NOT NULL)) AS lessons,
        (SELECT count(*) FROM attempts a JOIN items i ON i.id = a.item_id
          WHERE a.plan_id = @plan AND a.submitted_at IS NOT NULL AND i.kind IN ('quiz', 'diagnostic', 'review')) AS quizzes,
        (SELECT count(*) FROM attempts a JOIN items i ON i.id = a.item_id
          WHERE a.plan_id = @plan AND a.submitted_at IS NOT NULL AND i.kind = 'simulation') AS simulations,
        (SELECT count(*) FROM cards WHERE plan_id = @plan) AS cards,
        (SELECT count(*) FROM maps WHERE plan_id = @plan) AS maps,
        -- A book's exercises stay with the book, and one another exam has too moves to it (leaveSharedExercises).
        (SELECT count(*) FROM exercises WHERE smartbook_id IS NULL
          AND (json_extract(locator_json, '$.topicId') IN (SELECT id FROM topics WHERE plan_id = @plan)
            OR (json_extract(locator_json, '$.planId') = @plan
              AND coalesce(json_array_length(locator_json, '$.alsoPlanIds'), 0) = 0))) AS exercises,
        (SELECT count(DISTINCT s.blob_sha) FROM plan_sources ps JOIN sources s ON s.id = ps.source_id
          WHERE ps.plan_id = @plan AND ${ONLY_IN_EXAM}) AS files
      FROM plans WHERE id = @plan`,
    )
    .get({ plan: planId }) as
    | { topics: number; lessons: number; quizzes: number; simulations: number; cards: number; maps: number; exercises: number; files: number }
    | undefined;
  if (!row) throw new Error("plan-missing");
  return { ...row, unfinished: unfinishedActivities(db, planId).length };
}
