/** The runs under way that can be stopped, with the requests (`batch`) whose files each adds. */
const stoppable = new Set<{ batches: string[]; stop: () => void }>();

/** Registers what stops a run that adds files one by one. Returns what ends the registration, once the run is over. */
export function onImportStop(batches: string[], stop: () => void): () => void {
  const run = { batches, stop };
  stoppable.add(run);
  return () => void stoppable.delete(run);
}

/**
 * The student stopped these jobs in Attività, or every job (none given): a page still adding files of the same request
 * adds no more of them.
 */
export function stopImports(jobs?: Array<{ group?: { id: string } }>): void {
  const groups = jobs && new Set(jobs.map((job) => job.group?.id));
  for (const run of stoppable) if (!groups || run.batches.some((batch) => groups.has(`batch:${batch}`))) run.stop();
}
