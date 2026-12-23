import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { invoke, onBroadcast } from "../../lib/ipc";
import { enginesQuery } from "../../lib/queries";
import { staleBatcher, staleFamilies } from "./jobInvalidation";

export function useJobs() {
  return useQuery({
    queryKey: ["jobs"],
    queryFn: () => invoke("jobs.list", {}),
  });
}

/** Jobs that finished today and were not cleared, for the jobs list. */
export function useFinishedJobs() {
  return useQuery({
    queryKey: ["jobs-finished"],
    queryFn: () => invoke("jobs.finished", {}),
  });
}

export function JobsSync() {
  const client = useQueryClient();
  useEffect(() => {
    // A build or an import sends an update at the start and end of every step; refetch only what that job changes,
    // and once per burst.
    const stale = staleBatcher((families) => {
      for (const { key, refetch } of families)
        void client.invalidateQueries({
          queryKey: [key],
          refetchType: refetch ? "active" : "none",
        });
    });
    const offJob = onBroadcast("job.updated", (job) => stale.add(staleFamilies(job)));
    // A study write changed mastery: the next visit to an exam list, plan or Progress tab reads it again.
    const offEvidence = onBroadcast("plans.evidence", () => {
      for (const key of ["plans", "plan", "series"])
        void client.invalidateQueries({ queryKey: [key], refetchType: "none" });
    });
    // A linked folder changed without a job, such as a file moved or deleted there: the Library reads its list again,
    // and the subjects too, since a subject's last file can be the one that left, and the linked folders, which count them.
    const offSources = onBroadcast("sources.changed", () => {
      void client.invalidateQueries({ queryKey: ["sources"] });
      void client.invalidateQueries({ queryKey: ["subjects"] });
      void client.invalidateQueries({ queryKey: ["linked-folders"] });
    });
    // A tool ran out of requests, or has them again: the rows that offer another tool read the tools again.
    const offStatus = onBroadcast("engine.status", () => {
      void client.invalidateQueries({ queryKey: enginesQuery.queryKey });
    });
    const offPort = window.pyxis.onPort(() => {
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void client.invalidateQueries({ queryKey: ["lost-imports"] });
    });
    return () => {
      offJob();
      stale.cancel();
      offEvidence();
      offSources();
      offStatus();
      offPort();
    };
  }, [client]);
  return null;
}
