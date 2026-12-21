import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { tempDir } from "../test-temp";
import { flushAppLog, setAppLogRoot } from "./events";
import { logHandlers } from "./handlers";
import { setDebugLogRoot } from "./log";
import { setRedact } from "./mask";

beforeAll(async () => {
  const { redact } = await import("../engine/funnel");
  setRedact(redact);
});

afterEach(() => {
  setAppLogRoot("");
  setDebugLogRoot("");
});

/** The `logs.export` lines of the app log. */
async function exportLines(dir: string): Promise<Array<Record<string, unknown>>> {
  await flushAppLog();
  const file = join(dir, "app.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "logs.export");
}

describe("log export", () => {
  it("logs an export only once the file is saved, and only that export", async () => {
    const root = tempDir("pyxis-logs-handlers-");
    const logs = join(root, "logs");
    setAppLogRoot(logs);
    setDebugLogRoot(logs);
    const db = openDatabase(join(root, "pyxis.db"));
    try {
      const handlers = logHandlers(db, async () => []);
      // Built, then the save failed or was cancelled: the app log says nothing was exported.
      const first = await handlers.export({ detailed: false });
      expect(await exportLines(logs)).toEqual([]);
      // Saved: one line, with what the export held. A name that is not the last export's logs nothing.
      const second = await handlers.export({ detailed: false });
      await handlers.saved({ filename: "pyxis-logs-other.zip" });
      expect(await exportLines(logs)).toEqual([]);
      await handlers.saved({ filename: second.filename });
      const lines = await exportLines(logs);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ detailed: false, leftOut: 0, bytes: Buffer.from(second.base64, "base64").byteLength });
      // The same save reported twice is one export.
      await handlers.saved({ filename: second.filename });
      expect(await exportLines(logs)).toHaveLength(1);
      expect(first.filename).toMatch(/\.zip$/);
    } finally {
      db.close();
    }
  });
});
