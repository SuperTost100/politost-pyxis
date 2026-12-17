import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../core/db/connection";
import { stageWorkspaceMove, switchWorkspace, type WorkspaceMove } from "./workspace-move";

const hooks = vi.hoisted(() => ({
  beforeRename: undefined as
    undefined | ((from: string, to: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      await hooks.beforeRename?.(from, to);
      return fs.rename(from, to);
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  hooks.beforeRename = undefined;
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pyxis-workspace-move-"));
  roots.push(root);
  const old = join(root, "old");
  const target = join(root, "new");
  await mkdir(join(old, "blobs", "nested"), { recursive: true });
  await mkdir(join(old, "models"));
  await mkdir(join(old, "exports"));
  const db = openDatabase(join(old, "pyxis.db"));
  db.prepare(
    "INSERT INTO plans (id, title, status, created_at, updated_at) VALUES ('plan', 'Fisica', 'ready', 1, 1)",
  ).run();
  db.close();
  await writeFile(
    join(old, "blobs", "nested", "source"),
    Buffer.from([0, 128, 255, 10]),
  );
  await writeFile(
    join(old, "models", "weights.bin"),
    Buffer.alloc(130_001, 0x61),
  );
  return { root, old, target };
}

describe("workspace move", () => {
  it("preserves files added to the reserved destination when promotion fails", async () => {
    const { old, target, root } = await fixture();
    hooks.beforeRename = async (_from, to) => {
      if (basename(to) !== "new") return;
      await mkdir(to, { recursive: true });
      await writeFile(join(to, "other-writer.txt"), "keep me");
      throw new Error("promotion-refused");
    };
    await expect(stageWorkspaceMove(old, target)).rejects.toThrow(
      "promotion-refused",
    );
    expect(await readFile(join(target, "other-writer.txt"), "utf8")).toBe(
      "keep me",
    );
    expect(await readFile(join(old, "blobs", "nested", "source"))).toEqual(
      Buffer.from([0, 128, 255, 10]),
    );
    expect(
      (await readdir(root)).some((name) => name.startsWith(".pyxis-move-")),
    ).toBe(false);
  });

  it("checks and stages a complete copy, then deletes the old workspace only on commit", async () => {
    const { root, old, target } = await fixture();
    const before = await readFile(join(old, "pyxis.db"));
    const move = await stageWorkspaceMove(old, target);
    expect((await readFile(join(old, "pyxis.db"))).equals(before)).toBe(true);
    expect((await readFile(join(target, "pyxis.db"))).equals(before)).toBe(true);
    expect(await readFile(join(target, "blobs", "nested", "source"))).toEqual(
      Buffer.from([0, 128, 255, 10]),
    );
    expect((await readFile(join(target, "models", "weights.bin"))).equals(
      Buffer.alloc(130_001, 0x61),
    )).toBe(true);
    expect(await readdir(join(target, "exports"))).toEqual([]);
    const db = openDatabase(join(move.path, "pyxis.db"));
    expect(db.prepare("SELECT title FROM plans").all()).toEqual([
      { title: "Fisica" },
    ]);
    db.close();
    expect(await move.commit()).toBe(true);
    expect(await readdir(root)).toEqual(["new"]);
    await expect(move.rollback()).rejects.toThrow(
      "workspace-move-already-committed",
    );
  });

  it("rolls back after a failed core startup, keeping the source bytes and removing staging", async () => {
    const { root, old, target } = await fixture();
    const before = await readFile(join(old, "pyxis.db"));
    const move = await stageWorkspaceMove(old, target);
    await move.rollback();
    await move.rollback();
    expect(await readdir(root)).toEqual(["old"]);
    expect((await readFile(join(old, "pyxis.db"))).equals(before)).toBe(true);
    await expect(move.commit()).rejects.toThrow(
      "workspace-move-already-rolled-back",
    );
  });

  it("refuses overlapping paths and existing destinations without touching them", async () => {
    const { root, old, target } = await fixture();
    for (const invalid of [old, join(old, "nested"), root]) {
      await expect(stageWorkspaceMove(old, invalid)).rejects.toThrow(
        "workspace-move-path-overlap",
      );
    }
    await mkdir(target);
    await writeFile(join(target, "keep"), "existing");
    await expect(stageWorkspaceMove(old, target)).rejects.toThrow();
    expect(await readFile(join(target, "keep"), "utf8")).toBe("existing");
    expect((await readdir(root)).sort()).toEqual(["new", "old"]);
    await expect(stageWorkspaceMove(old, "relative")).rejects.toThrow(
      "workspace-move-path-invalid",
    );
  });

  it("rejects corrupt or foreign databases and keeps the original on validation failure", async () => {
    const { root, old, target } = await fixture();
    const corrupt = Buffer.from("not a SQLite file");
    await writeFile(join(old, "pyxis.db"), corrupt);
    await expect(stageWorkspaceMove(old, target)).rejects.toThrow();
    expect(await readFile(join(old, "pyxis.db"))).toEqual(corrupt);
    expect(await readdir(root)).toEqual(["old"]);
  });

  it("refuses file and directory symlinks during copying, including aliases into the source", async () => {
    const { root, old, target } = await fixture();
    await symlink(join(old, "models"), join(root, "alias"));
    await expect(
      stageWorkspaceMove(old, join(root, "alias", "new")),
    ).rejects.toThrow("workspace-move-path-overlap");
    await symlink(
      join(old, "models", "weights.bin"),
      join(old, "blobs", "linked"),
    );
    await expect(stageWorkspaceMove(old, target)).rejects.toThrow(
      "workspace-move-symlink",
    );
    expect((await readdir(root)).sort()).toEqual(["alias", "old"]);
    await rm(join(old, "blobs", "linked"));
    await symlink(join(old, "models"), join(old, "blobs", "directory-link"));
    await expect(stageWorkspaceMove(old, target)).rejects.toThrow(
      "workspace-move-symlink",
    );
    await expect(
      stageWorkspaceMove(join(root, "alias"), target),
    ).rejects.toThrow("workspace-move-source-invalid");
    expect((await readdir(root)).sort()).toEqual(["alias", "old"]);
  });

  it("refuses rollback when another folder replaces the copied workspace", async () => {
    const { old, target } = await fixture();
    const move = await stageWorkspaceMove(old, target);
    await rm(target, { recursive: true });
    await mkdir(target);
    await writeFile(join(target, "unrelated"), "keep");
    await expect(move.rollback()).rejects.toThrow(
      "workspace-move-path-changed",
    );
    expect(await readFile(join(target, "unrelated"), "utf8")).toBe("keep");
    expect(await move.recoveryPath()).toBe(await realpath(old));
  });

  it.skipIf(process.platform === "win32")("keeps the copied folder's inode allocated so a replacement can never impersonate it", async () => {
    const { root, old, target } = await fixture();
    const move = await stageWorkspaceMove(old, target);
    const copied = await lstat(target);
    await rm(target, { recursive: true });
    // Linux file systems hand out a freed inode to the next mkdir. Unpinned,
    // one of these would reuse the copy's dev/ino and pass an identity check.
    for (let index = 0; index < 200; index++) {
      const created = join(root, `churn-${index}`);
      await mkdir(created);
      const info = await lstat(created);
      expect(info.dev === copied.dev && info.ino === copied.ino).toBe(false);
    }
    await mkdir(target);
    await writeFile(join(target, "unrelated"), "keep");
    await expect(move.commit()).rejects.toThrow("workspace-move-path-changed");
    await expect(move.rollback()).rejects.toThrow(
      "workspace-move-path-changed",
    );
    expect(await readFile(join(target, "unrelated"), "utf8")).toBe("keep");
    expect(await readFile(join(old, "models", "weights.bin"))).toEqual(
      Buffer.alloc(130_001, 0x61),
    );
  });

  it("refuses commit and rollback when another folder replaces the original", async () => {
    const { old, target } = await fixture();
    const move = await stageWorkspaceMove(old, target);
    await rm(old, { recursive: true });
    await mkdir(old);
    await writeFile(join(old, "unrelated"), "keep");
    await expect(move.commit()).rejects.toThrow("workspace-move-path-changed");
    await expect(move.rollback()).rejects.toThrow(
      "workspace-move-path-changed",
    );
    expect(await readFile(join(old, "unrelated"), "utf8")).toBe("keep");
    expect(await move.recoveryPath()).toBe(await realpath(target));
    expect(await readFile(join(target, "pyxis.db"))).toBeDefined();
  });

  it("keeps the complete new copy if the original disappears before rollback", async () => {
    const { old, target } = await fixture();
    const move = await stageWorkspaceMove(old, target);
    await rm(old, { recursive: true });
    await expect(move.rollback()).rejects.toThrow();
    expect(await move.recoveryPath()).toBe(await realpath(target));
    const db = openDatabase(join(target, "pyxis.db"));
    expect(db.prepare("SELECT title FROM plans").all()).toEqual([
      { title: "Fisica" },
    ]);
    db.close();
  });

  it("refuses foreign or corrupted recovery copies without deleting either folder", async () => {
    const { root, old, target } = await fixture();
    const move = await stageWorkspaceMove(old, target);
    await rm(old, { recursive: true });
    await rm(target, { recursive: true });
    await mkdir(target);
    const replacement = openDatabase(join(target, "pyxis.db"));
    replacement.close();
    await expect(move.recoveryPath()).rejects.toThrow(
      "workspace-move-recovery-unavailable",
    );
    expect(await readdir(root)).toEqual(["new"]);
    expect(await readFile(join(target, "pyxis.db"))).toBeDefined();
  });

  it("uses a valid copied workspace when the original SQLite file is damaged", async () => {
    const { old, target } = await fixture();
    const move = await stageWorkspaceMove(old, target);
    await writeFile(join(old, "pyxis.db"), "corrupt");
    expect(await move.recoveryPath()).toBe(await realpath(target));
    await writeFile(join(target, "pyxis.db"), "also corrupt");
    await expect(move.recoveryPath()).rejects.toThrow(
      "workspace-move-recovery-unavailable",
    );
    expect(await readFile(join(old, "pyxis.db"), "utf8")).toBe("corrupt");
    expect(await readFile(join(target, "pyxis.db"), "utf8")).toBe(
      "also corrupt",
    );
  });
});

describe("switching to the moved workspace", () => {
  const NEW = "/new/Pyxis workspace";
  const moved = (recovery = "/old"): WorkspaceMove => ({
    path: NEW,
    commit: async () => true,
    rollback: vi.fn(async () => undefined),
    recoveryPath: async () => recovery,
  });
  /** Steps over a config.json that starts on /old; `save` answers each write with the outcome it is given. */
  const stepsFor = (
    move: WorkspaceMove,
    writes: ("ok" | "fail-before" | "fail-after")[],
    start: () => Promise<void> = async () => undefined,
  ) => {
    let config = "/old";
    return {
      stage: async () => move,
      save: vi.fn((path: string) => {
        const outcome = writes.shift() ?? "ok";
        if (outcome !== "fail-before") config = path;
        if (outcome !== "ok") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }),
      configured: () => config,
      use: vi.fn(),
      start: vi.fn(start),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      halt: vi.fn(),
      config: () => config,
    };
  };
  const coreFails = async () => {
    throw new Error("core-start-failed");
  };

  it("starts core again on the old folder when a full disk stopped the first save, without saving again", async () => {
    const move = moved();
    const steps = stepsFor(move, ["fail-before"]);
    await expect(switchWorkspace("/old", steps)).rejects.toThrow("ENOSPC");
    // config.json was never changed, so it is not written again; core runs again on the old folder, and Retry works.
    expect(steps.save.mock.calls).toEqual([[NEW]]);
    expect(steps.use).toHaveBeenLastCalledWith("/old");
    expect(steps.start).not.toHaveBeenCalled();
    expect(steps.resume).toHaveBeenCalledTimes(1);
    expect(move.rollback).toHaveBeenCalledTimes(1);
  });

  it("writes the old folder back when core failed on the new one, and keeps core stopped when that write fails", async () => {
    const move = moved();
    const steps = stepsFor(move, ["ok", "fail-before"], coreFails);
    await expect(switchWorkspace("/old", steps)).rejects.toThrow("core-start-failed");
    expect(steps.save.mock.calls).toEqual([[NEW], ["/old"]]);
    // config.json still names the new folder, where core just failed: it is kept, not deleted, and core stays stopped
    // rather than running on the old folder while the next launch opens the new one.
    expect(move.rollback).not.toHaveBeenCalled();
    expect(steps.resume).not.toHaveBeenCalled();
    expect(steps.halt).toHaveBeenCalledTimes(1);
  });

  it("never deletes the folder config.json names after a save that failed once it had replaced the file", async () => {
    const restored = moved();
    const both = stepsFor(restored, ["fail-after"]);
    await expect(switchWorkspace("/old", both)).rejects.toThrow("ENOSPC");
    // The old folder is written back, so the new one can go.
    expect(both.config()).toBe("/old");
    expect(both.use).toHaveBeenLastCalledWith("/old");
    expect(restored.rollback).toHaveBeenCalledTimes(1);

    const kept = moved();
    const stuck = stepsFor(kept, ["fail-after", "fail-before"]);
    await expect(switchWorkspace("/old", stuck)).rejects.toThrow("ENOSPC");
    expect(stuck.config()).toBe(NEW);
    expect(kept.rollback).not.toHaveBeenCalled();
    expect(stuck.resume).not.toHaveBeenCalled();
    expect(stuck.halt).toHaveBeenCalledTimes(1);
  });

  it("names the copy in config.json when the old folder is gone and the copy is the one used", async () => {
    const move = moved(NEW);
    const steps = stepsFor(move, ["fail-before", "ok"]);
    await expect(switchWorkspace("/old", steps)).rejects.toThrow("ENOSPC");
    expect(steps.config()).toBe(NEW);
    expect(steps.use).toHaveBeenLastCalledWith(NEW);
    expect(move.rollback).not.toHaveBeenCalled();
    expect(steps.resume).toHaveBeenCalledTimes(1);
  });

  it("keeps both copies while config.json can't be read", async () => {
    const move = moved();
    const steps = { ...stepsFor(move, ["ok", "fail-before"], coreFails), configured: () => null };
    await expect(switchWorkspace("/old", steps)).rejects.toThrow("core-start-failed");
    // It may still name the new folder, so that one is not deleted; core runs on the old one, which checked out.
    expect(move.rollback).not.toHaveBeenCalled();
    expect(steps.use).toHaveBeenLastCalledWith("/old");
    expect(steps.resume).toHaveBeenCalledTimes(1);
  });

  it("keeps core stopped and says so when neither copy of the workspace checks out", async () => {
    const move = moved();
    move.recoveryPath = async () => {
      throw new Error("workspace-move-recovery-unavailable");
    };
    const steps = stepsFor(move, ["ok"], coreFails);
    await expect(switchWorkspace("/old", steps)).rejects.toThrow("workspace-move-recovery-unavailable");
    expect(steps.resume).not.toHaveBeenCalled();
    expect(steps.halt).toHaveBeenCalledTimes(1);
    expect(move.rollback).not.toHaveBeenCalled();
  });

  it("starts no second core while the one that failed has not stopped", async () => {
    const move = moved();
    const steps = stepsFor(move, ["ok"], coreFails);
    steps.pause.mockRejectedValue(new Error("core-busy"));
    await expect(switchWorkspace("/old", steps)).rejects.toThrow("core-busy");
    expect(steps.resume).not.toHaveBeenCalled();
    expect(move.rollback).not.toHaveBeenCalled();
  });
});
