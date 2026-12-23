import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mainChannels } from "../shared/bridge";

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => unknown>(),
  savePath: "",
}));
vi.mock("electron", () => ({
  app: { getPath: () => "" },
  BrowserWindow: class {},
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: fake.savePath }) },
  ipcMain: { handle: (channel: string, handler: (event: unknown, input: unknown) => unknown) => fake.handlers.set(channel, handler) },
}));

const { registerArtifactHandlers } = await import("./artifacts");

const dirs: string[] = [];
afterEach(() => {
  fake.handlers.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("saving an export", () => {
  it("never writes over Pyxis's own data, such as the database of a workspace the student can see", async () => {
    const root = mkdtempSync(join(tmpdir(), "pyxis-artifacts-"));
    dirs.push(root);
    const workspace = join(root, "Pyxis workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "pyxis.db"), "database");
    const window = { isDestroyed: () => false, webContents: { id: 1 } };
    registerArtifactHandlers(
      () => window as never,
      () => false,
      () => workspace,
    );
    const save = fake.handlers.get(mainChannels.artifactSave)!;
    const input = { filename: "cards.csv", base64: Buffer.from("front,back").toString("base64") };
    fake.savePath = join(workspace, "pyxis.db");
    await expect(save({ sender: { id: 1 } }, input)).rejects.toThrow("backup-destination-inside-data");
    expect(readFileSync(join(workspace, "pyxis.db"), "utf8")).toBe("database");
    fake.savePath = join(root, "cards.csv");
    await expect(save({ sender: { id: 1 } }, input)).resolves.toBe("saved");
    expect(readFileSync(join(root, "cards.csv"), "utf8")).toBe("front,back");
  });
});
