import { randomUUID } from "node:crypto";
import { arch, release } from "node:os";
import type Database from "better-sqlite3";
import { appEvent, appVersion } from "./events";
import { buildLogExport, hasDetailedLogs, type ToolRow } from "./export";
import { debugLogRoot } from "./log";

/** How many built exports wait to be saved at most: one for each place that starts one, and a few never saved. */
const PENDING_EXPORTS = 8;

/**
 * "Esporta i log" in Impostazioni and the Help menu: what the export would hold, the export itself, and the line in the
 * app log once main has written the file. Main writes it, so a save the student cancelled or the disk refused is
 * logged as nothing exported.
 */
export function logHandlers(db: Database.Database, tools: () => Promise<ToolRow[]>) {
  // Each export built, by its id, until the window says it was saved. Settings and the Help menu can each start one
  // before the other is saved, and two files built in the same minute share a name, so the id tells them apart. An
  // export never saved (cancelled, or refused by the disk) stays until newer ones push it out.
  const built = new Map<string, { detailed: boolean; detailedFiles: number; leftOut: number; bytes: number }>();
  return {
    async status() {
      return {
        detailed: await hasDetailedLogs(),
        version: appVersion(),
        system: `${process.platform} ${release()} ${arch()}`,
      };
    },
    async export(input: { detailed: boolean }) {
      const root = debugLogRoot();
      if (!root) throw new Error("no-workspace");
      const out = await buildLogExport({ db, logsDir: root, version: appVersion(), detailed: input.detailed, tools });
      const id = randomUUID();
      built.set(id, { detailed: input.detailed, detailedFiles: out.detailedFiles, leftOut: out.leftOut, bytes: out.zip.byteLength });
      for (const old of built.keys()) if (built.size > PENDING_EXPORTS) built.delete(old);
      return {
        id,
        filename: out.filename,
        base64: Buffer.from(out.zip).toString("base64"),
        detailedFiles: out.detailedFiles,
        leftOut: out.leftOut,
      };
    },
    /** The export `id` is on disk now: the app log records it, once. */
    async saved(input: { id: string }) {
      const fields = built.get(input.id);
      if (!fields) return;
      built.delete(input.id);
      appEvent("logs.export", fields);
    },
  };
}
