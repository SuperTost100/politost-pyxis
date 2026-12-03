import { arch, release } from "node:os";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { strToU8, zipSync } from "fflate";
import { APP_LOG_NAMES, flushAppLog } from "./events";
import { debugOn, detailFiles, flushDebugLog } from "./log";
import { MASK, maskText } from "./mask";

/**
 * The log export: one zip with the app log, the detailed logs when the student includes them, and `summary.json`, a
 * picture of the app's state. Every file is masked again as it is read (`mask.ts`), so a line written before a rule
 * existed, or before the profile's name was set, goes out masked too. The summary is built field by field and holds no
 * study material, no names and no emails: counts, codes, versions and states.
 */

/** The most detailed log the export reads, newest first. Older files are counted as left out. */
export const EXPORT_DETAIL_BUDGET = 40 * 1024 * 1024;
/** Recent jobs the summary lists. */
const RECENT_JOBS = 40;

/** One tool as the engines overview sees it; only the fields below reach the summary. */
export type ToolRow = { id: string; kind: string; installed: boolean; loggedIn: boolean; version?: string | null };

export type ExportInput = {
  db: Database.Database;
  logsDir: string;
  version: string;
  detailed: boolean;
  /** The engines overview, which may run each CLI to read its version. */
  tools: () => Promise<ToolRow[]>;
  now?: Date;
};

/** Settings whose values the student typed (interests) or that name a file or a link. Only their presence is kept. */
const TYPED_SETTINGS = new Set(["interests", "syllabus.src"]);
const SECRET_KEY = /key|token|secret|password|cookie|auth/i;
/** A string kept in the summary looks like a code: short, lower case, no spaces. Anything else is reduced to its length. */
const CODE = /^[a-z0-9][a-z0-9._:-]{0,31}$/;

/** A setting's value with every string that is not a code replaced by its length, and secret-named fields masked. */
export function safeSetting(value: unknown, key = ""): unknown {
  if (SECRET_KEY.test(key)) return MASK;
  if (typeof value === "string") return CODE.test(value) ? value : `[text ${value.length}]`;
  if (Array.isArray(value)) return value.map((item) => safeSetting(item));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([field, inner]) => [CODE.test(field) || /^[\w-]{1,32}$/.test(field) ? field : "?", safeSetting(inner, field)]),
    );
  return value;
}

/** A job's error as its code only: "not-logged-in [codex]: 401 Unauthorized" becomes "not-logged-in". */
function errorCode(error: string | null): string | null {
  if (!error) return null;
  const code = /^[a-z0-9][a-z0-9_-]{0,63}/i.exec(error.trim())?.[0];
  return code ?? "error";
}

function rows<T>(db: Database.Database, sql: string): T[] {
  try {
    return db.prepare(sql).all() as T[];
  } catch {
    return [];
  }
}

/** The promise's result, or null if it fails or takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, ms, null);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The state the export reports. */
export async function buildSummary(input: Omit<ExportInput, "logsDir" | "detailed">, detail: { included: number; leftOut: number; onDisk: number }) {
  const { db } = input;
  const tables = Object.fromEntries(
    rows<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({ name }): [string, number | null] => {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as { n: number };
        return [name, row.n];
      } catch {
        // A virtual table whose module is not loaded here.
        return [name, null];
      }
    }),
  );
  const engines = Object.fromEntries(
    rows<{ feature: string; selection_json: string }>(db, "SELECT feature, selection_json FROM feature_engines ORDER BY feature").map(
      ({ feature, selection_json }) => {
        let picked: Record<string, unknown> = {};
        try {
          const selection = JSON.parse(selection_json) as Record<string, unknown>;
          for (const field of ["provider", "model", "effort", "auto"]) if (field in selection) picked[field] = selection[field];
        } catch {
          picked = { unreadable: true };
        }
        return [feature, safeSetting(picked)];
      },
    ),
  );
  const settings = Object.fromEntries(
    rows<{ key: string; value_json: string }>(db, "SELECT key, value_json FROM settings ORDER BY key").map(({ key, value_json }) => {
      const name = /^[\w.:-]{1,64}$/.test(key) ? key : "?";
      if (TYPED_SETTINGS.has(key)) return [name, "[set]"];
      try {
        return [name, safeSetting(JSON.parse(value_json), key)];
      } catch {
        return [name, "[unreadable]"];
      }
    }),
  );
  const jobs = rows<{ id: string; kind: string; state: string; error: string | null; created_at: number; updated_at: number }>(
    db,
    `SELECT id, kind, state, error, created_at, updated_at FROM jobs ORDER BY updated_at DESC LIMIT ${RECENT_JOBS}`,
  ).map((job) => ({
    id: job.id,
    kind: job.kind,
    state: job.state,
    error: errorCode(job.error),
    created: new Date(job.created_at).toISOString(),
    updated: new Date(job.updated_at).toISOString(),
  }));
  const tools = await within(8_000, input.tools());
  return {
    exportedAt: (input.now ?? new Date()).toISOString(),
    app: { version: input.version },
    system: {
      platform: process.platform,
      arch: arch(),
      release: release(),
      node: process.versions.node,
      ...(process.versions.electron ? { electron: process.versions.electron } : {}),
    },
    debug: debugOn(),
    detailedLogs: detail,
    tools: tools
      ? tools.map((tool) => ({
          id: tool.id,
          kind: tool.kind,
          installed: tool.installed,
          signedIn: tool.loggedIn,
          version: typeof tool.version === "string" ? maskText(tool.version).slice(0, 80) : null,
        }))
      : "unavailable",
    engines,
    settings,
    tables,
    jobs,
  };
}

const two = (n: number) => String(n).padStart(2, "0");

/** The zip's name, with the computer's local time: pyxis-logs-0.5.0-20261203-1530.zip. */
export function exportName(version: string, at: Date): string {
  const day = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}`;
  const safe = version.replace(/[^\w.-]/g, "") || "unknown";
  return `pyxis-logs-${safe}-${day}-${two(at.getHours())}${two(at.getMinutes())}.zip`;
}

/** Whether any detailed log is on disk, so the window can say what the export would hold. */
export async function hasDetailedLogs(): Promise<boolean> {
  await flushDebugLog();
  return (await detailFiles()).length > 0;
}

/** The export as zip bytes, with how many detailed logs went in and how many older ones did not fit. */
export async function buildLogExport(input: ExportInput): Promise<{ filename: string; zip: Uint8Array; detailedFiles: number; leftOut: number }> {
  await Promise.all([flushAppLog(), flushDebugLog()]);
  const files: Record<string, Uint8Array> = {};
  const now = input.now ?? new Date();
  for (const name of [...APP_LOG_NAMES].reverse()) {
    const text = await readFile(join(input.logsDir, name), "utf8").catch(() => null);
    if (text !== null) files[name] = strToU8(maskText(text));
  }
  const onDisk = await detailFiles();
  let included = 0;
  let leftOut = 0;
  if (input.detailed) {
    let used = 0;
    for (const file of [...onDisk].reverse()) {
      if (used + file.size > EXPORT_DETAIL_BUDGET) {
        leftOut += 1;
        continue;
      }
      const text = await readFile(file.path, "utf8").catch(() => null);
      if (text === null) continue;
      used += file.size;
      included += 1;
      files[`detailed/${file.kind}/${file.name}`] = strToU8(maskText(text));
    }
  }
  const summary = await buildSummary(input, { included, leftOut, onDisk: onDisk.length });
  files["summary.json"] = strToU8(`${JSON.stringify(summary, null, 2)}\n`);
  return { filename: exportName(input.version, now), zip: zipSync(files, { level: 6 }), detailedFiles: included, leftOut };
}
