import { describe, expect, it } from "vitest";
import { saveErrorKey } from "./saveError";

describe("save error text", () => {
  it("names a file chosen inside Pyxis's own data instead of asking to try again", () => {
    const refused = new Error(
      "Error invoking remote method 'artifact:save': Error: backup-destination-inside-data",
    );
    expect(saveErrorKey(refused, "export.failed")).toBe("export.insideData");
  });

  it("keeps the caller's own text for any other failure", () => {
    expect(saveErrorKey(new Error("Error invoking remote method 'artifact:save': EACCES"), "map.exportFailed")).toBe(
      "map.exportFailed",
    );
    expect(saveErrorKey("not an error", "export.failed")).toBe("export.failed");
  });
});
