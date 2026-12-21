import { describe, expect, it } from "vitest";
import en from "../../locales/en.json";
import it_ from "../../locales/it.json";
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

  it("reads the reason from the error's code, not from a word in a path it names", () => {
    // A chosen folder named ENOSPC that went away before the move: the error is ENOENT, so the general message.
    expect(moveErrorKey(remote("ENOENT: no such file or directory, stat '/media/ENOSPC/Pyxis workspace'"))).toBe("settings.moveFailed");
    expect(moveErrorKey(remote("ENOENT: no such file or directory, open 'C:\\EACCES\\EBUSY\\pyxis.db'"))).toBe("settings.moveFailed");
    expect(moveErrorKey(remote("workspace-move-copy-mismatch: '/x/workspace-move-symlink'"))).toBe("settings.moveFailed");
    expect(moveErrorKey("ENOSPC: no space left on device, write")).toBe("settings.moveNoSpace");
    expect(moveErrorKey(remote("toString"))).toBe("settings.moveFailed");
  });

  it("keeps the messages for Pyxis's own refusals, and the general one for anything else", () => {
    expect(moveErrorKey(remote("workspace-move-destination-exists"))).toBe("settings.moveExists");
    expect(moveErrorKey(remote("workspace-move-path-overlap"))).toBe("settings.moveOverlap");
    expect(moveErrorKey(remote("workspace-move-symlink"))).toBe("settings.moveSymlink");
    expect(moveErrorKey(remote("workspace-move-recovery-unavailable"))).toBe("settings.moveRecovery");
    expect(moveErrorKey(remote("workspace-move-copy-mismatch"))).toBe("settings.moveFailed");
    expect(moveErrorKey("")).toBe("settings.moveFailed");
  });

  it("words the system's reasons without blaming the chosen folder, since they can come from the old workspace or the settings too", () => {
    // EACCES can come from reading the current workspace, and ENOSPC from saving the settings on the system disk.
    for (const key of ["moveNoPermission", "moveNoSpace", "moveBusy", "moveTooLong"] as const) {
      expect(en.settings[key]).not.toMatch(/\bthat folder\b|\bthere\b/);
      expect(it_.settings[key]).not.toMatch(/quella cartella/);
    }
  });
});
