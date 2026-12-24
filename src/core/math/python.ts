import { runtimeRequest } from "./runtime-client";
export type PythonRun = {
  stdout: string;
  stderr: string;
  images: string[];
  timedOut: boolean;
  truncated: boolean;
};
/** Runs `code` for at most `timeoutMs` once its turn comes. `waitMs` is how long the caller waits in all, its turn included. */
export async function runPython(
  code: string,
  timeoutMs = 10000,
  waitMs?: number,
): Promise<PythonRun> {
  try {
    return (await runtimeRequest("python", { code, timeoutMs }, waitMs)) as PythonRun;
  } catch (error) {
    return {
      stdout: "",
      stderr: error instanceof Error ? error.message : "runtime-unavailable",
      images: [],
      timedOut: false,
      truncated: false,
    };
  }
}
