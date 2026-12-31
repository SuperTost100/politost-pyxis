/**
 * A program core started, as core tells main (`src/core/tool-processes.ts`), so main can end it if core dies.
 * `ticks` is the start time the Linux kernel gives the process, `at` the clock when it started: with the pid, either one
 * tells the process from a later one that was given the same pid.
 */
export type ToolProcess = { pid: number; ticks: string | null; at: number };

/** From the text of `/proc/<pid>/stat`: the process group and the start time in clock ticks. Null when it is not one. */
export function procStat(text: string): { group: number; ticks: string } | null {
  // The name comes second, in brackets, and may hold spaces and brackets of its own.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const group = Number(fields[2]);
  const ticks = fields[19];
  return Number.isInteger(group) && ticks && /^\d+$/.test(ticks) ? { group, ticks } : null;
}
