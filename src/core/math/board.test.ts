import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-temp";
import { toolHandlers } from "./handlers";

describe("the whiteboard's drawing", () => {
  it("is kept in the workspace, the next one in place of the last", () => {
    const workspace = tempDir("pyxis-board-ws-");
    expect(toolHandlers(workspace).board()).toEqual({ drawing: null });
    toolHandlers(workspace).saveBoard({ drawing: "[1]" });
    toolHandlers(workspace).saveBoard({ drawing: "[1,2]" });
    // A later start reads it back.
    expect(toolHandlers(workspace).board()).toEqual({ drawing: "[1,2]" });
    expect(readdirSync(join(workspace, "scratch", "whiteboard"))).toEqual(["board.json"]);
  });

  it("goes with the board once the student clears it", () => {
    const workspace = tempDir("pyxis-board-ws-");
    const tools = toolHandlers(workspace);
    tools.saveBoard({ drawing: "[1]" });
    tools.saveBoard({ drawing: null });
    expect(tools.board()).toEqual({ drawing: null });
    expect(existsSync(join(workspace, "scratch", "whiteboard", "board.json"))).toBe(false);
  });

  it("outlives the clearing of the staged pictures", () => {
    const workspace = tempDir("pyxis-board-ws-");
    toolHandlers(workspace).saveBoard({ drawing: "[1]" });
    // Starting core again prunes the staged pictures.
    expect(toolHandlers(workspace).board()).toEqual({ drawing: "[1]" });
  });
});
