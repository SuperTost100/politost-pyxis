import type Database from "better-sqlite3";
import { oneLine } from "../profile/context";
import { planBuildState } from "../plans/jobs";
import type { ToolTurn } from "./server";

/**
 * Exams the student created whose path is not ready yet. Every exam tool leaves them out, since they have no topics to
 * work on, so without a word about them the model reads "no exam" and tells the student there is none.
 */
export type BuildingExam = { title: string; subject: string | null; /** Its build failed or was stopped: nothing is at work on it. */ stopped: boolean };

/** The exams being built: the chat's own, else its subject's, else (with no place) every one. */
export function buildingExams(db: Database.Database, place?: ReturnType<ToolTurn["place"]>): BuildingExam[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.title, s.name AS subject FROM plans p LEFT JOIN subjects s ON s.id = p.subject_id
        WHERE p.status = 'building' AND p.archived_at IS NULL ORDER BY p.created_at, p.id`,
    )
    .all() as Array<{ id: string; title: string; subject: string | null }>;
  const subject = place?.subject?.trim().toLocaleLowerCase();
  return rows
    .filter((row) => !place || (place.planId ? row.id === place.planId : subject !== undefined && row.subject?.toLocaleLowerCase() === subject))
    .map((row) => ({ title: oneLine(row.title), subject: row.subject && oneLine(row.subject), stopped: ["failed", "cancelled", "interrupted"].includes(planBuildState(db, row.id)?.state ?? "") }));
}

/** What a tool that found no ready exam says of those being built, or "" when there are none. */
export function buildingText(exams: readonly BuildingExam[]): string {
  return exams
    .map((exam) =>
      exam.stopped
        ? `The building of the student's exam ${exam.title} stopped before it was ready: they can start it again from Esami.`
        : `The student's exam ${exam.title} is still being built, and is in Esami once it is ready.`,
    )
    .join(" ");
}

/** The context block's line on exams being built: the chat's exam, or every one in a chat of no exam. */
export function buildingContext(db: Database.Database, planId: string | null): string {
  const exams = buildingExams(db, planId ? { planId, subject: null } : undefined);
  const list = (stopped: boolean) =>
    exams
      .filter((exam) => exam.stopped === stopped)
      .map((exam) => (exam.subject ? `${exam.title} (${exam.subject})` : exam.title))
      .join(", ");
  const working = list(false);
  const stopped = list(true);
  return [
    working && `Exam still being built: ${working}.`,
    stopped && `Exam whose building stopped before it was ready: ${stopped}. The student can start it again from Esami.`,
    exams.length > 0 && "It exists, so never say that there is no such exam; it has no topics, quizzes or results yet.",
  ]
    .filter(Boolean)
    .join(" ");
}
