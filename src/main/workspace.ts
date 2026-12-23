import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { app } from "electron";
import { writeFileAtomic } from "../core/atomic-write";
import { recoverInterruptedRestore } from "../core/share/backup";

type ConfigFile = { workspacePath?: unknown };

function userFile(name: string): string {
  return join(app.getPath("userData"), name);
}

export function ensureWorkspaceDirs(workspace: string): void {
  for (const dir of ["blobs", "runtimes", "models", "scratch", "exports"]) {
    mkdirSync(join(workspace, dir), { recursive: true });
  }
}

/**
 * The workspace path in config.json, or null when there is no config.json yet (a first launch). A file that can't be
 * read or doesn't hold an absolute path throws workspace-missing: it may have pointed at a moved workspace, and opening
 * the default one instead would show setup as if the student's data were gone.
 */
function savedWorkspacePath(cfgPath: string): string | null {
  let saved: ConfigFile | null;
  try {
    saved = JSON.parse(readFileSync(cfgPath, "utf8")) as ConfigFile | null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.error("pyxis: config.json can't be read", (error as Error).message);
    throw new Error("workspace-missing");
  }
  const path = saved?.workspacePath;
  if (typeof path === "string" && isAbsolute(path)) return path;
  console.error("pyxis: config.json has no workspace path");
  throw new Error("workspace-missing");
}

/** The folder the next launch opens, or null when config.json can't be read. */
export function configuredWorkspacePath(): string | null {
  try {
    return savedWorkspacePath(userFile("config.json")) ?? join(app.getPath("userData"), "workspace");
  } catch {
    return null;
  }
}

/** Records the workspace path so that a power cut leaves the old config.json or the new one, never an empty file. */
export function saveWorkspacePath(path: string): void {
  writeFileAtomic(userFile("config.json"), JSON.stringify({ workspacePath: path }, null, 2));
}

export function ensureWorkspace(): string {
  const saved = savedWorkspacePath(userFile("config.json"));
  const workspace = saved ?? join(app.getPath("userData"), "workspace");
  recoverInterruptedRestore(workspace);
  // A folder chosen with Move always holds pyxis.db. Without it the folder is most likely on a drive that isn't
  // connected; creating an empty workspace there would open setup as if the student's data were gone.
  if (
    workspace !== join(app.getPath("userData"), "workspace") &&
    !existsSync(join(workspace, "pyxis.db"))
  )
    throw new Error("workspace-missing");
  ensureWorkspaceDirs(workspace);
  if (saved !== workspace) saveWorkspacePath(workspace);
  return workspace;
}
