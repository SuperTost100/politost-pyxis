import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportToolProcesses } from "../core/tool-processes";
import { procStat, type ToolProcess } from "../shared/tool-process";
import { stillRunning, toolProcesses } from "./tool-processes";

const at = Date.UTC(2026, 11, 31, 7, 42, 27, 640);
const stat = (group: number, ticks: string, name = "claude") =>
  `4242 (${name}) S 1 ${group} ${group} 0 -1 4194304 131 0 0 0 1 2 3 4 20 0 1 0 ${ticks} 12345 67 8`;
const linux = (text: string) => ({ platform: "linux" as const, stat: () => text, ps: () => "" });
const mac = (text: string) => ({ platform: "darwin" as const, stat: () => "", ps: () => text });

describe("telling a tool from a later process with its pid", () => {
  it("reads the group and the start time after a name with spaces and brackets", () => {
    expect(procStat(stat(4242, "987654", "a) S 1 (b"))).toEqual({ group: 4242, ticks: "987654" });
    expect(procStat("")).toBeNull();
  });

  it("on Linux wants the same start time and a group of its own", () => {
    const tool: ToolProcess = { pid: 4242, ticks: "987654", at };
    expect(stillRunning(tool, linux(stat(4242, "987654")))).toBe(true);
    expect(stillRunning(tool, linux(stat(4242, "987655")))).toBe(false);
    expect(stillRunning(tool, linux(stat(77, "987654")))).toBe(false);
    expect(stillRunning({ ...tool, ticks: null }, linux(stat(4242, "987654")))).toBe(false);
  });

  it("on macOS wants a start time within the second ps rounds to", () => {
    const tool: ToolProcess = { pid: 4242, ticks: null, at };
    expect(stillRunning(tool, mac(" 4242 Thu Dec 31 07:42:27 2026    \n"))).toBe(true);
    expect(stillRunning(tool, mac(" 4242 Thu Dec 31 07:43:27 2026\n"))).toBe(false);
    expect(stillRunning(tool, mac(" 4242 Thu Dec 31 07:41:27 2026\n"))).toBe(false);
    expect(stillRunning(tool, mac(" 77 Thu Dec 31 07:42:27 2026\n"))).toBe(false);
    expect(stillRunning(tool, mac(""))).toBe(false);
    expect(
      stillRunning(tool, {
        ...mac(""),
        ps: () => {
          throw new Error("ps: exit 1");
        },
      }),
    ).toBe(false);
  });
});

describe("the tools of a core", () => {
  const setup = () => {
    const killed: number[] = [];
    const tools = toolProcesses({ ...linux(stat(4242, "1")), killGroup: (pid) => void killed.push(pid) });
    return { killed, tools };
  };

  it("end when core does, except the ones that had ended", () => {
    const { killed, tools } = setup();
    tools.started({ pid: 4242, ticks: "1", at });
    tools.ended(4242);
    tools.coreEnded();
    expect(killed).toEqual([]);
    const other = setup();
    other.tools.started({ pid: 4242, ticks: "1", at });
    other.tools.started({ pid: 4243, ticks: "2", at });
    other.tools.coreEnded();
    other.tools.coreEnded();
    expect(other.killed).toEqual([4242]);
  });

  it("end too when core's last message arrives after its exit", () => {
    const { killed, tools } = setup();
    tools.coreEnded();
    tools.started({ pid: 4242, ticks: "1", at });
    expect(killed).toEqual([4242]);
  });
});

describe.skipIf(process.platform === "win32")("with real processes", () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });

  it("ends the reported tool and what it started, and leaves a process that is not in a group of its own", async () => {
    const told: ToolProcess[] = [];
    const ended: number[] = [];
    reportToolProcesses((message) => (message.type === "tool-started" ? told.push(message.tool) : ended.push(message.pid)));
    const tool = spawn("/bin/sh", ["-c", "sleep 60 & echo $!; wait"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const plain = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    children.push(tool, plain);
    const under = Number(String((await once(tool.stdout!, "data"))[0]));
    await vi.waitFor(() => expect(told.map(({ pid }) => pid)).toEqual([tool.pid, plain.pid]));
    // The `ps` way, which macOS uses, tells the same thing here.
    if (process.platform === "linux") {
      const { execFileSync } = await import("node:child_process");
      const ps = (pid: number) => execFileSync("ps", ["-o", "pgid=,lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC", PATH: process.env.PATH } });
      expect(stillRunning(told[0]!, { platform: "darwin", stat: () => "", ps })).toBe(true);
      expect(stillRunning({ ...told[0]!, at: told[0]!.at - 60_000 }, { platform: "darwin", stat: () => "", ps })).toBe(false);
    }
    const tools = toolProcesses();
    for (const one of told) tools.started(one);
    const gone = once(tool, "exit");
    tools.coreEnded();
    await gone;
    expect(ended).toEqual([tool.pid]);
    await vi.waitFor(() => expect(() => process.kill(under, 0)).toThrow());
    expect(plain.exitCode).toBeNull();
    expect(plain.signalCode).toBeNull();
  });
});
