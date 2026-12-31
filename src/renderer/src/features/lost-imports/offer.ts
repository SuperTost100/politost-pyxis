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

/** The offer for one place, from what core has on record. Null when nothing was lost there. */
export function offerFor(batches: Batch[], place: LostPlace, mine: ReadonlySet<string>): LostOffer | null {
  const cut = batches.filter(
    (batch) => !mine.has(batch.id) && batch.later === (place === "jobs") && batch.waiting.length > 0,
  );
  if (!cut.length) return null;
  const waiting = cut.flatMap((batch) => batch.waiting);
  return {
    ids: cut.map((batch) => batch.id),
    total: cut.reduce((sum, batch) => sum + batch.total, 0),
    waiting,
    added: cut.flatMap((batch) => batch.added.map((file) => file.name)),
    failed: cut.flatMap((batch) => batch.failed),
    gone: waiting.every((file) => file.bytes === null),
  };
}
