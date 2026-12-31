import { useRef } from "react";
import type { SharedFile } from "@shared/shared-file";
import { useJobs } from "../features/jobs/queries";
import { followReading, type Followed } from "./followReading";

/**
 * A shared file with its reading as it is now. A list of an exam's sources is read again only when a job ends, so a
 * reading that starts meanwhile is followed here. Once its job has left the list, the last state seen stays until the
 * source itself is read again. Only what shows a file still being read uses this, so nothing else follows the jobs.
 */
export function useSharedReading(sourceId: string, shared: SharedFile): SharedFile {
  const { data: jobs = [], dataUpdatedAt } = useJobs();
  const seen = useRef<Followed | null>(null);
  seen.current = followReading(seen.current, shared, jobs, dataUpdatedAt, sourceId);
  return { ...shared, reading: seen.current.reading };
}
