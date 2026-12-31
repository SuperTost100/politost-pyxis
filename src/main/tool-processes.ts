import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { procStat, type ToolProcess } from "../shared/tool-process";

/** How far the start time `ps` gives, in whole seconds, may be from the moment core saw the tool start. */
const START_SLACK_MS = 2_000;

type System = {
  platform: NodeJS.Platform;
  /** The text of `/proc/<pid>/stat`. Throws when there is no such process. */
  stat(pid: number): string;
  /** `ps` for one process: its group and start time in UTC. Throws when there is no such process. */
  ps(pid: number): string;
  /** Ends a whole process group. */
  killGroup(pid: number): void;
};

const system: System = {
  platform: process.platform,
  stat: (pid) => readFileSync(`/proc/${pid}/stat`, "utf8"),
  ps: (pid) =>
    execFileSync("/bin/ps", ["-o", "pgid=,lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }),
  killGroup: (pid) => process.kill(-pid, "SIGKILL"),
};

/**
 * Whether `tool` still runs and leads its own process group. A pid says nothing by itself: once the tool has ended the
 * system may give it to any other program, so the start time has to match too. When it can't be read the answer is no,
 * because a tool left running is better than ending a program Pyxis didn't start.
 */
export function stillRunning(tool: ToolProcess, on: Pick<System, "platform" | "stat" | "ps"> = system): boolean {
  try {
    if (on.platform === "linux") {
      const now = procStat(on.stat(tool.pid));
      return now !== null && tool.ticks !== null && now.ticks === tool.ticks && now.group === tool.pid;
    }
    const [, group, started] = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(on.ps(tool.pid)) ?? [];
    const at = Date.parse(`${started} UTC`);
    return Number(group) === tool.pid && Math.abs(at - tool.at) <= START_SLACK_MS;
  } catch {
    return false;
  }
}

/**
 * The programs one core started that have not ended, as core tells it. When core ends they end: an orderly stop has
 * already ended them, and a crash or a kill has not. Core can't do it itself then, and a tool in its own process group
 * outlives it with the student's sign-in or question still open.
 */
export function toolProcesses(on: System = system) {
  const running = new Map<number, ToolProcess>();
  let over = false;
  const end = (tool: ToolProcess) => {
    if (!stillRunning(tool, on)) return;
    try {
      on.killGroup(tool.pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.warn("pyxis: a tool could not be ended", (error as Error).message);
    }
  };
  return {
    started(tool: ToolProcess): void {
      // A message core sent just before it died can arrive after its exit.
      if (over) end(tool);
      else running.set(tool.pid, tool);
    },
    ended(pid: number): void {
      running.delete(pid);
    },
    coreEnded(): void {
      over = true;
      for (const tool of running.values()) end(tool);
      running.clear();
    },
  };
}
