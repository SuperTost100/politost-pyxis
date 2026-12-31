import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-temp";
import { toolHandlers } from "./handlers";

const line = { width: 4, points: [{ x: 1, y: 2 }] };
const ONE = JSON.stringify([line]);
const TWO = JSON.stringify([line, line]);

describe("the whiteboard's drawing", () => {
  it("is kept in the workspace, the next one in place of the last", () => {
    const workspace = tempDir("pyxis-board-ws-");
    expect(toolHandlers(workspace).board()).toEqual({ drawing: null });
    toolHandlers(workspace).saveBoard({ drawing: ONE });
    toolHandlers(workspace).saveBoard({ drawing: TWO });
    // A later start reads it back.
    expect(toolHandlers(workspace).board()).toEqual({ drawing: TWO });
    expect(readdirSync(join(workspace, "scratch", "whiteboard"))).toEqual(["board.json"]);
  });

  it("goes with the board once the student clears it", () => {
    const workspace = tempDir("pyxis-board-ws-");
    const tools = toolHandlers(workspace);
    tools.saveBoard({ drawing: ONE });
    tools.saveBoard({ drawing: null });
    expect(tools.board()).toEqual({ drawing: null });
    expect(existsSync(join(workspace, "scratch", "whiteboard", "board.json"))).toBe(false);
  });

  it("outlives the clearing of the staged pictures", () => {
    const workspace = tempDir("pyxis-board-ws-");
    toolHandlers(workspace).saveBoard({ drawing: ONE });
    // Starting core again prunes the staged pictures.
    expect(toolHandlers(workspace).board()).toEqual({ drawing: ONE });
  });

  it("says when it can't be read, and puts the file aside so the next stroke does not take its place", () => {
    for (const broken of ['[{"width":4,"poi', "[1]", '{"width":4}', '[{"width":4,"points":[{"x":1}]}]']) {
      const workspace = tempDir("pyxis-board-ws-");
      const folder = join(workspace, "scratch", "whiteboard");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "board.json"), broken);
      const tools = toolHandlers(workspace);
      expect(tools.board()).toEqual({ drawing: null, unreadable: true });
      tools.saveBoard({ drawing: ONE });
      expect(tools.board()).toEqual({ drawing: ONE });
      expect(readFileSync(join(folder, "board-unreadable.json"), "utf8")).toBe(broken);
    }
  });
});
