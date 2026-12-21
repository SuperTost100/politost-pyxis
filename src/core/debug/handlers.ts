import { arch, release } from "node:os";
import type Database from "better-sqlite3";
import { appEvent, appVersion } from "./events";
import { buildLogExport, hasDetailedLogs, type ToolRow } from "./export";
import { debugLogRoot } from "./log";

/**
 * "Esporta i log" in Impostazioni and the Help menu: what the export would hold, the export itself, and the line in the
 * app log once main has written the file. Main writes it, so a save the student cancelled or the disk refused is
 * logged as nothing exported.
 */
export function logHandlers(db: Database.Database, tools: () => Promise<ToolRow[]>) {
  // The last export built, until the window says it was saved.
  let built: { filename: string; fields: { detailed: boolean; detailedFiles: number; leftOut: number; bytes: number } } | null =
    null;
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
      built = {
        filename: out.filename,
        fields: { detailed: input.detailed, detailedFiles: out.detailedFiles, leftOut: out.leftOut, bytes: out.zip.byteLength },
      };
      return {
        filename: out.filename,
        base64: Buffer.from(out.zip).toString("base64"),
        detailedFiles: out.detailedFiles,
        leftOut: out.leftOut,
      };
    },
    /** The export named `filename` is on disk now: the app log records it, once. */
    async saved(input: { filename: string }) {
      if (built?.filename !== input.filename) return;
      appEvent("logs.export", built.fields);
      built = null;
    },
  };
}
