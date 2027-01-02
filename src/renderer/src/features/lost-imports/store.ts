import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { reportError } from "../../lib/errorReports";
import { setImportsLeft } from "../../lib/importing";
import { onImportStop } from "../../lib/importStops";
import { invoke } from "../../lib/ipc";
import { canTryAgain, offerFor, type LostPlace, type LostProblem } from "./offer";

/** The one run that adds lost files again: at work, or over and still on screen. */
export type LostRun =
  | {
      phase: "adding";
      place: LostPlace;
      /** The imports whose files it adds. */
      ids: string[];
      done: number;
      total: number;
      name: string;
      stopping: boolean;
    }
  | {
      phase: "done";
      place: LostPlace;
      added: number;
      reused: number;
      problems: LostProblem[];
      /** The imports whose files are still on record: they were not found, or wait for the OCR data. */
      left: string[];
    };

/** How long the line that says the files are in stays before it leaves by itself. */
const DONE_MS = 6000;

/**
 * The imports this page started. They are on core's record while they run, and only the page knows they did not stop.
 * A page that is reloaded or starts again has none, so whatever is on record then was cut short.
 */
const started = new Set<string>();
/** The files whose subject this page already asked for: trying again must not restart a sort the student stopped. */
const sorted = new Set<string>();

export const lostImportsQuery = queryOptions({
  queryKey: ["lost-imports"],
  queryFn: () => invoke("sources.lostImports", {}),
  // A drive plugged back in brings its files back.
  refetchOnWindowFocus: true,
});

/**
 * Records an import before its first file, and answers each file's id. The import goes on without a record when core
 * cannot write one: the record only matters if Pyxis closes before the end.
 */
export async function recordImport(input: {
  id: string;
  paths: string[];
  folder?: string;
  sort?: boolean;
}): Promise<Array<string | null>> {
  started.add(input.id);
  try {
    return (await invoke("sources.importBegin", input)).files;
  } catch (err) {
    reportError(err);
    return [];
  }
}

/**
 * Ticks off a file that `sources.import` did not: already in the Library, or failed for its own reasons. One that can still
 * go in (`canTryAgain`) stays on record.
 */
export async function settleFile(
  file: string | null | undefined,
  result: { sourceId: string } | { error: string },
): Promise<void> {
  if ("error" in result && canTryAgain(result.error)) return;
  if (file) await invoke("sources.importSettle", { file, ...result }).catch(reportError);
}

/** The import is over with the page still open: the student saw how it went, so nothing of it is offered later. */
export async function endImport(id: string): Promise<void> {
  await invoke("sources.importForget", { ids: [id] }).catch(reportError);
}

let run: LostRun | null = null;
let leaves: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function setRun(next: LostRun | null): void {
  run = next;
  clearTimeout(leaves);
  // Only a run with nothing to read leaves by itself.
  if (next?.phase === "done" && !next.problems.length) leaves = setTimeout(() => setRun(null), DONE_MS);
  for (const listener of listeners) listener();
}

/** Keeps the line on screen while the pointer or the focus is on it, and lets it leave afterwards. */
export function holdDone(hold: boolean): void {
  if (run?.phase !== "done" || run.problems.length) return;
  clearTimeout(leaves);
  if (!hold) leaves = setTimeout(() => setRun(null), DONE_MS);
}

/** The run at work now, if one is. */
const adding = () => (run?.phase === "adding" ? run : null);

const messageKeyOf = (err: unknown): string =>
  err && typeof err === "object" && "messageKey" in err
    ? String((err as { messageKey: unknown }).messageKey)
    : "sources.importFailed";

/**
 * Adds the lost files of one place again, one by one. Closing Pyxis meanwhile asks first, as for any import, and a file
 * not reached stays on record, and so does one that can go in later (`canTryAgain`). `kept`: the imports a run that is over
 * left files of, to try those again.
 */
async function addAgain(client: QueryClient, place: LostPlace, kept?: string[]): Promise<void> {
  if (adding()) return;
  const batches = await client.fetchQuery({ ...lostImportsQuery, staleTime: 0 });
  const offer = offerFor(batches, place, started, kept);
  if (adding()) return;
  if (!offer) return setRun(null);
  const files = offer.waiting;
  const problems: LostProblem[] = [];
  const added: string[] = [];
  let reused = 0;
  let stopped = false;
  // "Ferma" in Attività on the readings of these files stops the run as its own button does.
  let halted = false;
  const over = onImportStop(offer.ids, () => (halted = true));
  try {
    for (const [index, file] of files.entries()) {
      stopped = halted || adding()?.stopping === true;
      if (stopped) break;
      setImportsLeft("lost", files.length - index);
      setRun({ phase: "adding", place, ids: offer.ids, done: index, total: files.length, name: file.name, stopping: false });
      try {
        const value = await invoke("sources.importLost", { file: file.id });
        // Null: the file is not on record any more.
        if (!value) continue;
        if (value.existing) reused += 1;
        else added.push(value.sourceId);
        if (halted && value.jobId) await invoke("jobs.cancel", { jobId: value.jobId }).catch(reportError);
      } catch (err) {
        const key = messageKeyOf(err);
        problems.push({ name: file.name, key });
        await settleFile(file.id, { error: key });
      }
    }
  } catch (err) {
    setImportsLeft("lost", 0);
    throw err;
  } finally {
    over();
  }
  // The subjects are chosen as they would have been: also for the files that got in before the import was cut short, but
  // not for one that was in the Library already, whose subject the student may have stopped Pyxis from choosing.
  const cut = batches.filter((batch) => offer.ids.includes(batch.id) && batch.sort);
  const sorting = (cut.length ? [...added, ...cut.flatMap((batch) => batch.added.filter((file) => !file.reused).map((file) => file.sourceId))] : [])
    .filter((id) => !sorted.has(id));
  for (let from = 0; from < sorting.length; from += 2000) {
    const sourceIds = sorting.slice(from, from + 2000);
    await invoke("sources.sortSubjects", { sourceIds }).then(() => sourceIds.forEach((id) => sorted.add(id)), reportError);
  }
  // Only now: with nothing left Pyxis closes, if the student asked to, and the sort has to get out first.
  setImportsLeft("lost", 0);
  void client.invalidateQueries({ queryKey: ["sources"] });
  void client.invalidateQueries({ queryKey: ["jobs"] });
  // Without an answer, the imports of the files that did not go in count as still on record, so they can be tried again.
  const now = await client.fetchQuery({ ...lostImportsQuery, staleTime: 0 }).catch(() => (problems.length ? batches : []));
  // Stopped with files to go: the offer is back, with the ones left.
  if (stopped || added.length + reused + problems.length === 0) return setRun(null);
  setRun({
    phase: "done",
    place,
    added: added.length,
    reused,
    problems,
    left: offerFor(now, place, started, offer.ids)?.ids ?? [],
  });
}

/** What one place shows of the lost files, and what the student can do there. */
export function useLostImports(place: LostPlace) {
  const client = useQueryClient();
  const query = useQuery(lostImportsQuery);
  const current = useSyncExternalStore(subscribe, () => run);
  const here = current?.place === place ? current : null;
  // What a run in the other place is about is shown there only.
  const there = current && !here ? (current.phase === "adding" ? current.ids : current.left) : [];
  const offer = offerFor(query.data ?? [], place, new Set([...started, ...there]));
  const change = async (name: "sources.importForget" | "sources.importsAside", ids: string[]) => {
    try {
      if (ids.length) await invoke(name, { ids });
    } catch (err) {
      reportError(err);
    }
    await client.invalidateQueries({ queryKey: lostImportsQuery.queryKey });
  };
  return {
    /** The offer was on hand when the place first drew, so it is part of the page and nothing moves. */
    ready: !query.isPending,
    run: here,
    offer: here ? null : offer,
    /** A run started in the other place is still going: one at a time. */
    busy: current?.phase === "adding" && !here,
    add: () => void addAgain(client, place, here?.phase === "done" ? here.left : undefined).catch((err: unknown) => {
      reportError(err);
      setRun(null);
    }),
    stop: () => {
      if (run?.phase === "adding") setRun({ ...run, stopping: true });
    },
    setAside: () => change("sources.importsAside", offer?.ids ?? []),
    /** Closes what is shown. The files it was about are not offered again. */
    close: async () => {
      const ids = here?.phase === "done" ? here.left : (offer?.ids ?? []);
      await change("sources.importForget", ids);
      if (here) setRun(null);
    },
  };
}

export type Lost = ReturnType<typeof useLostImports>;
