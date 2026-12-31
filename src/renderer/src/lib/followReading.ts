import type { JobView } from "../../../shared/ipc";
import type { SharedFile } from "../../../shared/shared-file";
import { readingNow } from "./sharedFile";

const STOPPED: ReadonlySet<SharedFile["reading"]> = new Set(["failed", "cancelled", "interrupted"]);

/** `since`: only jobs read after this time are news to the source. */
export type Followed = { shared: SharedFile; reading: SharedFile["reading"]; since: number };

/** What is shown of a file's reading, from the source as last read and the jobs as read at `jobsAt`. */
export function followReading(
  seen: Followed | null,
  shared: SharedFile,
  jobs: ReadonlyArray<Pick<JobView, "kind" | "ref" | "state">>,
  jobsAt: number,
  sourceId: string,
): Followed {
  // A source read as stopped is ahead of the jobs read until then, which can still have its job running.
  const next = seen?.shared === shared ? seen : { shared, reading: shared.reading, since: STOPPED.has(shared.reading) ? jobsAt : -1 };
  const now = jobsAt > next.since ? readingNow(jobs, sourceId) : null;
  return now ? { ...next, reading: now } : next;
}
