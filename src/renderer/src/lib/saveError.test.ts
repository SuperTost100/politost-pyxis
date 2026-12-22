import { describe, expect, it } from "vitest";
import { saveErrorKey } from "./saveError";

/** How a main-process error reaches the page: Electron wraps the message. */
const remote = (message: string, channel = "artifact:save") => new Error(`Error invoking remote method '${channel}': Error: ${message}`);

describe("save error text", () => {
  it("names a file chosen inside Pyxis's own data instead of asking to try again", () => {
    expect(saveErrorKey(remote("backup-destination-inside-data"), "export.failed")).toBe("export.insideData");
  });

  it("says why the disk refused the file, in words the student can act on", () => {
    // The walk of dev.16 saved the logs on a read-only volume.
    expect(saveErrorKey(remote("EROFS: read-only file system, open '/Volumes/Pyxis/pyxis-logs.zip'", "artifact:save-where"), "logs.failed")).toBe(
      "export.noPermission",
    );
    expect(saveErrorKey(remote("EACCES: permission denied, open '/x/map.png'"), "map.exportFailed")).toBe("export.noPermission");
    expect(saveErrorKey(remote("EPERM: operation not permitted, open 'C:\\x\\a.csv'"), "export.failed")).toBe("export.noPermission");
    expect(saveErrorKey(remote("ENOSPC: no space left on device, write"), "export.failed")).toBe("export.noSpace");
    expect(saveErrorKey(remote("EDQUOT: disk quota exceeded, write"), "export.failed")).toBe("export.noSpace");
    expect(saveErrorKey(remote("EBUSY: resource busy or locked, open 'C:\\x\\a.apkg'"), "export.failed")).toBe("export.busy");
  });

  it("reads the reason from the error's code, not from a word in a path it names", () => {
    expect(saveErrorKey(remote("ENOENT: no such file or directory, open '/media/EROFS/a.zip'"), "logs.failed")).toBe("logs.failed");
  });

  it("keeps the caller's own text for any other failure", () => {
    expect(saveErrorKey(remote("window-closed"), "map.exportFailed")).toBe("map.exportFailed");
    expect(saveErrorKey("not an error", "export.failed")).toBe("export.failed");
  });
});
