import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadShellPath,
  parseShellPath,
  resetShellPath,
  shellPathReady,
} from "./shell-path";

const dirs: string[] = [];
afterEach(() => {
  resetShellPath();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A login shell that stays blocked until the test creates `gate`, like zsh with nvm, and then prints its environment. */
function gatedShell(gate: string, path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pyxis-shell-"));
  dirs.push(dir);
  const shell = join(dir, "gated-sh");
  writeFileSync(
    shell,
    `#!/bin/sh\nwhile [ ! -e "${gate}" ]; do sleep 0.02; done\nexport PATH="${path}"\nexec /bin/sh -c "$2"\n`,
  );
  chmodSync(shell, 0o755);
  return shell;
}

describe("login shell PATH", () => {
  it("reads PATH between the marks only", () => {
    const out = "motd PATH=/nope\n__PYXIS_SHELL_PATH__\nHOME=/h\nPATH=/a:/b::/c\n__PYXIS_SHELL_PATH__\n";
    expect(parseShellPath(out)).toEqual(["/a", "/b", "/c"]);
    expect(parseShellPath("no marks")).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "adds the shell's folders in the background, without holding up the caller",
    async () => {
      const gate = join(mkdtempSync(join(tmpdir(), "pyxis-gate-")), "open");
      dirs.push(dirname(gate));
      const env: NodeJS.ProcessEnv = {
        PATH: "/usr/bin:/bin",
        SHELL: gatedShell(gate, "/opt/nvm/bin:/usr/bin:/bin"),
      };
      const loading = loadShellPath(env, "linux");
      // The shell cannot finish before the gate opens, so a call that returns now did not wait for it.
      expect(env.CLI_FUNNEL_NO_SHELL_PATH).toBe("1");
      expect(env.PATH).toBe("/usr/bin:/bin");
      writeFileSync(gate, "");
      await shellPathReady();
      await loading;
      expect(env.PATH).toBe("/usr/bin:/bin:/opt/nvm/bin");
      // Once per launch: a second call reuses the first.
      expect(loadShellPath(env, "linux")).toBe(loading);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not wait for a background job of the shell that keeps its output open",
    async () => {
      // A .zshrc that starts a job without redirecting its output: the shell exits, the job holds the pipe for 30 s.
      const dir = mkdtempSync(join(tmpdir(), "pyxis-shell-"));
      dirs.push(dir);
      const shell = join(dir, "job-sh");
      const pids = join(dir, "pids");
      writeFileSync(shell, `#!/bin/sh\nsleep 30 &\necho $! >> "${pids}"\nexport PATH="/opt/job/bin:/bin"\nexec /bin/sh -c "$2"\n`);
      chmodSync(shell, 0o755);
      const env: NodeJS.ProcessEnv = { PATH: "/bin", SHELL: shell };
      const started = Date.now();
      await loadShellPath(env, "linux", 5000);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(env.PATH).toBe("/bin:/opt/job/bin");
      // A shell that never finishes, with a job holding the pipe after the shell is killed, is given up at the timeout.
      resetShellPath();
      const stuck = join(dir, "stuck-sh");
      writeFileSync(stuck, `#!/bin/sh\nsleep 30 &\necho $! >> "${pids}"\nexec sleep 30\n`);
      chmodSync(stuck, 0o755);
      const waiting: NodeJS.ProcessEnv = { PATH: "/bin", SHELL: stuck };
      const begun = Date.now();
      await loadShellPath(waiting, "linux", 200);
      expect(Date.now() - begun).toBeLessThan(3000);
      expect(waiting.PATH).toBe("/bin");
      for (const pid of readFileSync(pids, "utf8").split("\n").filter(Boolean)) process.kill(Number(pid));
    },
    10_000,
  );

  it("keeps the PATH it has on Windows, after an opt-out, and when the shell fails", async () => {
    const windows: NodeJS.ProcessEnv = { PATH: "C:\\bin" };
    await loadShellPath(windows, "win32");
    expect(windows).toEqual({ PATH: "C:\\bin" });
    resetShellPath();
    const opted: NodeJS.ProcessEnv = { PATH: "/bin", CLI_FUNNEL_NO_SHELL_PATH: "1" };
    await loadShellPath(opted, "linux");
    expect(opted.PATH).toBe("/bin");
    resetShellPath();
    const broken: NodeJS.ProcessEnv = { PATH: "/bin", SHELL: "/no/such/shell" };
    await loadShellPath(broken, "linux");
    expect(broken.PATH).toBe("/bin");
  });

  it("is ready at once when nothing started loading it", async () => {
    await expect(shellPathReady()).resolves.toBeUndefined();
  });
});
