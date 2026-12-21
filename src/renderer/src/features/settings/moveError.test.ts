import { describe, expect, it } from "vitest";
import { moveErrorKey } from "./moveError";

/** How a main-process error reaches the page: Electron wraps the message. */
const remote = (message: string) => `Error invoking remote method 'workspace:move': Error: ${message}`;

describe("moveErrorKey", () => {
  it("says why a move failed, in words the student can act on", () => {
    expect(moveErrorKey(remote("EACCES: permission denied, mkdir '/x/Pyxis workspace'"))).toBe("settings.moveNoPermission");
    expect(moveErrorKey(remote("EPERM: operation not permitted, copyfile 'a' -> 'b'"))).toBe("settings.moveNoPermission");
    expect(moveErrorKey(remote("EROFS: read-only file system, mkdir '/media/usb/Pyxis workspace'"))).toBe("settings.moveNoPermission");
    expect(moveErrorKey(remote("ENOSPC: no space left on device, write"))).toBe("settings.moveNoSpace");
    expect(moveErrorKey(remote("EBUSY: resource busy or locked, open 'C:\\x\\pyxis.db'"))).toBe("settings.moveBusy");
    expect(moveErrorKey(remote("ENAMETOOLONG: name too long, mkdir 'x'"))).toBe("settings.moveTooLong");
  });

  it("keeps the messages for Pyxis's own refusals, and the general one for anything else", () => {
    expect(moveErrorKey(remote("workspace-move-destination-exists"))).toBe("settings.moveExists");
    expect(moveErrorKey(remote("workspace-move-path-overlap"))).toBe("settings.moveOverlap");
    expect(moveErrorKey(remote("workspace-move-symlink"))).toBe("settings.moveSymlink");
    expect(moveErrorKey(remote("workspace-move-recovery-unavailable"))).toBe("settings.moveRecovery");
    expect(moveErrorKey(remote("workspace-move-copy-mismatch"))).toBe("settings.moveFailed");
    expect(moveErrorKey("")).toBe("settings.moveFailed");
  });
});
