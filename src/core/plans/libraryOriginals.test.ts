import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { putBlob } from "../blobs";
import { openDatabase } from "../db/connection";
import type { PlanFile } from "../../shared/plan-file";
import { withLibraryOriginals } from "./libraryOriginals";

describe("withLibraryOriginals", () => {
  it("embeds a matching library original and refuses a hash mismatch", () => {
    const workspace = mkdtempSync(join(tmpdir(), "pyxis-lib-"));
    const db = openDatabase(":memory:");
    const sha = putBlob(workspace, Buffer.from("hello"), "text/plain", "txt");
    db.prepare(
      "INSERT INTO sources (id, kind, title, blob_sha, status, created_at, updated_at) VALUES ('lib', 'file', 'Dispense', ?, 'ready', 1, 1)",
    ).run(sha);
    const file = {
      version: 2,
      title: "Fisica",
      topics: [],
      nodes: [],
      cards: [],
      sources: [{ id: "a", title: "Dispense", sha, bytes: 5 }],
    } as PlanFile;
    const out = withLibraryOriginals(db, workspace, {
      ...file,
      libraryFor: { "0": "lib" },
    });
    expect(out.sources![0]!.data).toBe("aGVsbG8=");
    expect(out).not.toHaveProperty("libraryFor");
    expect(() =>
      withLibraryOriginals(
        db,
        workspace,
        {
          ...file,
          sources: [{ ...file.sources![0]!, sha: "0".repeat(64) }],
          libraryFor: { "0": "lib" },
        },
      ),
    ).toThrow("plan-file");
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
});

it("finds a cited passage in the library's reading, whatever that one recorded about the line break before it", () => {
  expect(citedIn([{ breaks: 1 }], {})).toEqual(["cited"]);
});

it("keeps a citation of the second of two equal passages on the second", () => {
  expect(citedIn([{}, { breaks: 1 }], { breaks: 1 })).toEqual([expect.not.stringMatching("cited"), "cited"]);
});

/** The passage IDs of an exam that cites "hello" at `locator`, once the library's reading of it, at `read`, is added. */
function citedIn(read: object[], locator: object): string[] {
  const workspace = mkdtempSync(join(tmpdir(), "pyxis-lib-"));
  const db = openDatabase(":memory:");
  const sha = putBlob(workspace, Buffer.from("hello"), "text/plain", "txt");
  db.prepare("INSERT INTO sources (id, kind, title, blob_sha, status, created_at, updated_at) VALUES ('lib', 'text', 'Note', ?, 'ready', 1, 1)").run(sha);
  db.prepare("INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES ('d', 'lib', 1, '{}', 1)").run();
  const insert = db.prepare(
    "INSERT INTO passages (id, source_id, document_id, version, text, locator_json, section_path, char_start, char_end, created_at) VALUES (?, 'lib', 'd', 1, 'hello', ?, 'text', ?, ?, 1)",
  );
  read.forEach((place, i) => insert.run(`p${i}`, JSON.stringify(place), i * 6, i * 6 + 5));
  const out = withLibraryOriginals(db, workspace, {
    version: 2,
    title: "Fisica",
    topics: [],
    nodes: [],
    cards: [],
    sources: [{ id: "a", title: "Note", sha, bytes: 5 }],
    passages: [{ id: "cited", sourceId: "a", documentId: null, version: 1, text: "hello", locator, section: "text", charStart: 0, charEnd: 5, textSha: "0".repeat(64), sourceSha: sha }],
    libraryFor: { "0": "lib" },
  } as PlanFile & { libraryFor: Record<string, string> });
  db.close();
  rmSync(workspace, { recursive: true, force: true });
  return out.passages!.map((passage) => passage.id);
}
