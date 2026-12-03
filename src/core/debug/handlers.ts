import { arch, release } from "node:os";
import type Database from "better-sqlite3";
import { appEvent, appVersion } from "./events";
import { buildLogExport, hasDetailedLogs, type ToolRow } from "./export";
import { debugLogRoot } from "./log";

/** "Esporta i log" in Impostazioni and the Help menu: what the export would hold, and the export itself. */
export function logHandlers(db: Database.Database, tools: () => Promise<ToolRow[]>) {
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
      appEvent("logs.export", { detailed: input.detailed, detailedFiles: out.detailedFiles, leftOut: out.leftOut, bytes: out.zip.byteLength });
      return {
        filename: out.filename,
        base64: Buffer.from(out.zip).toString("base64"),
        detailedFiles: out.detailedFiles,
        leftOut: out.leftOut,
      };
    },
  };
}
