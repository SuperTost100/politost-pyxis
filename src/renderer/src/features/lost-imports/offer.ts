import type { RequestOutput } from "../../../../shared/ipc";
import { isOcrRefusal } from "../../components/ocrErrors";

/**
 * Whether a file that was not added can still go in as it is: it is not where it was picked, it waits for the OCR data, or
 * core restarted or was paused while it was added. Such a file stays on record. Any other failure is the file's own.
 */
export const canTryAgain = (key: string): boolean =>
  key === "sources.lost.missing" || key === "errors.coreRestarted" || key === "errors.corePaused" || isOcrRefusal(key);

/** Where the offer of an import's lost files is: the first screen, or Attività once the student set it aside. */
export type LostPlace = "start" | "jobs";
type Batch = RequestOutput<"sources.lostImports">[number];
export type LostFile = Batch["waiting"][number];
export type LostProblem = { name: string; key: string };

/** The offer in one place. Imports cut short at different times are one offer, since the student does the same with each. */
export type LostOffer = {
  ids: string[];
  /** The files of those imports, whatever happened to each. */
  total: number;
  waiting: LostFile[];
  added: string[];
  failed: LostProblem[];
  /** None of the files is where it was picked, so adding them again can only fail. */
  gone: boolean;
};

/**
 * The offer for one place, from what core has on record. Null when nothing was lost there. A file that several imports
 * lost is in it once. When an import on the first screen lacks a file that one set aside lacks too, they are all one offer
 * there, or the file would be offered in both places. `kept` are the imports of an offer already on screen there: it goes
 * on with what is left of them, wherever each would be offered by itself.
 */
export function offerFor(batches: Batch[], place: LostPlace, mine: ReadonlySet<string>, kept?: readonly string[]): LostOffer | null {
  const lost = batches.filter((batch) => !mine.has(batch.id) && batch.waiting.length > 0);
  const aside = new Set(lost.filter((batch) => batch.later).flatMap((batch) => batch.waiting.map((file) => file.file)));
  const together = lost.some((batch) => !batch.later && batch.waiting.some((file) => aside.has(file.file)));
  const cut = lost.filter((batch) => (kept ? kept.includes(batch.id) : (together || !batch.later ? "start" : "jobs") === place));
  if (!cut.length) return null;
  // The newest record of a file is the one to add again, among those whose path still leads to it if there are any.
  const records = new Map<string, LostFile>();
  for (const file of cut.flatMap((batch) => batch.waiting))
    if (file.bytes !== null || (records.get(file.file)?.bytes ?? null) === null) records.set(file.file, file);
  const waiting = [...records.values()];
  const named = cut.flatMap((batch) => [...batch.waiting, ...batch.added, ...batch.failed]);
  const seen = new Set(waiting.map((file) => file.file));
  const once = <T extends { file: string }>(files: T[]) => files.filter(({ file }) => !seen.has(file) && seen.add(file));
  const added = once(cut.flatMap((batch) => batch.added));
  const failed = once(cut.flatMap((batch) => batch.failed));
  return {
    ids: cut.map((batch) => batch.id),
    total: cut.reduce((sum, batch) => sum + batch.total, 0) - (named.length - seen.size),
    waiting,
    added: added.map((file) => file.name),
    failed: failed.map(({ name, key }) => ({ name, key })),
    gone: waiting.every((file) => file.bytes === null),
  };
}
