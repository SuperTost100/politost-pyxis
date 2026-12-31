import type { SharedFile } from "../../../shared/shared-file";
import type { JobView } from "../../../shared/ipc";

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The parts of a source its state and its line under the title are told from. */
export type SharedSource = { kind: string; status: string; sections?: number; shared?: SharedFile | null };

/** Whether the file is waiting for its reading or being read, so the rest of its text is on its way. */
export const isArriving = (shared: SharedFile | null | undefined): boolean =>
  shared?.state === "partial" && (shared.reading === "queued" || shared.reading === "extracting");

/**
 * The state a source is shown in, as a key of `sources.status`. The stored status of a shared exam's file stays `ready`
 * while its cited text is in use, so a file that didn't come, or whose text is still to be read, says that instead.
 */
export function shownStatus(source: Pick<SharedSource, "status" | "shared">): string {
  if (!source.shared) return source.status;
  return source.shared.state === "missing" ? "missing" : (source.shared.reading ?? source.status);
}

/**
 * What a list says of a source: its type, null for a file that didn't come, whose type nobody can open, and how much of
 * it there is. `picked`: the student has just given Pyxis the file, so what counts is that it is being read.
 */
export function sourceWords(source: SharedSource, t: Translate, picked = false): { kind: string | null; text: string | null } {
  const { shared } = source;
  const kind = t(`sources.kind.${source.kind}`, { defaultValue: source.kind });
  const sections = source.sections == null ? null : t("sources.sectionCount", { count: source.sections });
  const join = (...parts: Array<string | null>) => parts.filter(Boolean).join(" · ");
  if (shared?.state === "missing")
    return { kind: null, text: shared.passages ? join(t("sources.sharedFile.passagesOnly"), sections) : t("sources.sharedFile.noPassage") };
  if (isArriving(shared))
    return {
      kind,
      text: picked || !shared!.passages ? t("sources.sharedFile.reading") : t("sources.sharedFile.passagesSoFar", { count: shared!.passages }),
    };
  if (shared) return { kind, text: join(t("sources.sharedFile.passagesOnlyInline"), sections) };
  return { kind, text: sections };
}

/** What taking a file out of the exam leaves, for its question: the Library may have it as this source or as another. */
export const removeHelp = (source: { library: boolean; twinId: string | null; shared?: SharedFile | null }): string =>
  source.library || source.twinId
    ? "planOverview.removeSourceHelp"
    : source.shared?.state === "missing"
      ? "planOverview.removeSourceHelpMissing"
      : "planOverview.removeSourceHelpHere";

const IMPORTS = new Set(["source-import", "source-import-vision"]);

/** Where the reading of a source is now and the job that does it, or null when none is waiting or running. */
export function readingNow(
  jobs: ReadonlyArray<Pick<JobView, "id" | "kind" | "ref" | "state">>,
  sourceId: string,
): { reading: "queued" | "extracting"; job: string } | null {
  const mine = jobs.filter((job) => job.ref === sourceId && IMPORTS.has(job.kind));
  const job = mine.find((one) => one.state === "running") ?? mine.find((one) => one.state === "queued");
  return job ? { reading: job.state === "running" ? "extracting" : "queued", job: job.id } : null;
}
