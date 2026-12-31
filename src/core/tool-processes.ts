import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { procStat, type ToolProcess } from "../shared/tool-process";

type Tell = (message: { type: "tool-started"; tool: ToolProcess } | { type: "tool-ended"; pid: number }) => void;

/**
 * Tells main of every program core starts and of its end. On macOS and Linux the AI tools and their installers lead a
 * process group of their own, which nothing ends when core dies without running its exit handlers: main does it then
 * (`src/main/tool-processes.ts`). Node announces each child process it makes, so this also covers the ones cli-funnel
 * starts. Windows is left as it is.
 */
export function reportToolProcesses(tell: Tell, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  subscribe("child_process", (message) => {
    const child = (message as { process?: ChildProcess }).process;
    child?.once("spawn", () => {
      const pid = child.pid;
      if (pid === undefined) return;
      // The child cannot have been reaped yet, so the pid is still its own.
      tell({ type: "tool-started", tool: { pid, ticks: platform === "linux" ? startTicks(pid) : null, at: Date.now() } });
      child.once("exit", () => tell({ type: "tool-ended", pid }));
    });
  });
}

function startTicks(pid: number): string | null {
  try {
    return procStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.ticks ?? null;
  } catch {
    return null;
  }
}
