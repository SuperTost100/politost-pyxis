import type { JobView } from "../../../shared/ipc";
import type { SharedFile } from "../../../shared/shared-file";
import { readingNow } from "./sharedFile";

const isStopped = (state: string | null) => state === "failed" || state === "cancelled" || state === "interrupted";

/** `since`: only jobs read after this time are news to the source. `job`: the one whose reading is shown. */
export type Followed = { shared: SharedFile; reading: SharedFile["reading"]; since: number; job?: string };

/** What is shown of a file's reading, from the source as last read and the jobs as read at `jobsAt`. */
export function followReading(
  seen: Followed | null,
  shared: SharedFile,
  jobs: ReadonlyArray<Pick<JobView, "id" | "kind" | "ref" | "state">>,
  jobsAt: number,
  sourceId: string,
): Followed {
  // A source read as stopped is ahead of the jobs read until then, which can still have its job running.
  const next = seen?.shared === shared ? seen : { shared, reading: shared.reading, since: isStopped(shared.reading) ? jobsAt : -1 };
  if (jobsAt <= next.since) return next;
  const now = readingNow(jobs, sourceId);
  if (now) return { ...next, ...now };
  // One started again that stopped as before brings no new source, but its job stays in the list and says how it ended.
  const ended = next.job && jobs.find((job) => job.id === next.job)?.state;
  return ended && isStopped(ended) ? { ...next, reading: ended } : next;
}
