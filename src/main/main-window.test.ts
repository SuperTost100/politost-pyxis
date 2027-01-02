import { describe, expect, it } from "vitest";
import {
  endsWithMainWindow,
  firstWindowHold,
  leastHeight,
  needsMainWindow,
  placeWindow,
  windowAction,
  windowToKeep,
} from "./main-window";

describe("the main window", () => {
  it("ends the app when it closes on Windows and Linux, and not on macOS", () => {
    expect(endsWithMainWindow("win32")).toBe(true);
    expect(endsWithMainWindow("linux")).toBe(true);
    expect(endsWithMainWindow("darwin")).toBe(false);
  });

  it("is made again when there is none, or the one there was is destroyed, once startup has made the first", () => {
    expect(needsMainWindow(null, true)).toBe(true);
    expect(needsMainWindow({ isDestroyed: () => true }, true)).toBe(true);
    expect(needsMainWindow({ isDestroyed: () => false }, true)).toBe(false);
  });

  it("is left to startup before it has made the first, which may still be copying the old profile's settings", () => {
    expect(needsMainWindow(null, false)).toBe(false);
    expect(needsMainWindow({ isDestroyed: () => true }, false)).toBe(false);
  });
});

describe("the size kept for the next start", () => {
  const now = { x: -8, y: -8, width: 1296, height: 768 };
  const normal = { x: 150, y: 60, width: 900, height: 680 };
  const kept = { x: 120, y: 40, width: 800, height: 700 };
  const win = (state: "maximized" | "full" | "minimized" | "plain") => ({
    isMaximized: () => state === "maximized",
    isFullScreen: () => state === "full",
    isMinimized: () => state === "minimized",
    getBounds: () => now,
    getNormalBounds: () => normal,
  });
  const before = (maximized: boolean) => (maximized ? { ...kept, maximized: true as const } : kept);

  it.each(["darwin", "win32"])("is the size a maximised window goes back to on %s, with the word that it was maximised", (platform) => {
    expect(windowToKeep(win("maximized"), before(true), platform)).toEqual({ ...normal, maximized: true });
  });

  it("is the size a full-screen or minimised window goes back to", () => {
    expect(windowToKeep(win("full"), before(false), "win32")).toEqual(normal);
    expect(windowToKeep(win("minimized"), before(false), "win32")).toEqual(normal);
    // One that was maximised before stays so: it does not say it while it is minimised or full-screen.
    expect(windowToKeep(win("full"), before(true), "win32")).toEqual({ ...normal, maximized: true });
    expect(windowToKeep(win("minimized"), before(true), "win32")).toEqual({ ...normal, maximized: true });
  });

  it("is the window's own otherwise, also at the side of the screen", () => {
    expect(windowToKeep(win("plain"), before(true), "win32")).toEqual(now);
    expect(windowToKeep(win("plain"), before(true), "linux")).toEqual(now);
  });

  // Electron reports a maximised window's own size as its normal one on Linux, so the size kept last is the one.
  it("is the one kept last on Linux while the window is maximised, full-screen or minimised", () => {
    const maximized = { ...win("maximized"), getNormalBounds: () => now };
    expect(windowToKeep(maximized, before(false), "linux")).toEqual({ ...kept, maximized: true });
    expect(windowToKeep(maximized, before(true), "linux")).toEqual({ ...kept, maximized: true });
    expect(windowToKeep(win("full"), before(false), "linux")).toEqual(kept);
    expect(windowToKeep(win("minimized"), before(true), "linux")).toEqual({ ...kept, maximized: true });
  });
});

describe("where a kept window opens", () => {
  const laptop = { x: 0, y: 0, width: 1366, height: 728 };
  const beside = { x: 1366, y: 0, width: 2560, height: 1400 };
  const kept = { x: 1500, y: 100, width: 2000, height: 1200 };

  it("is where it was while a screen still shows it", () => {
    expect(placeWindow(kept, [laptop, beside], laptop)).toEqual(kept);
    // Part of it off the edge is the student's own choice.
    expect(placeWindow({ x: 1200, y: 600, width: 900, height: 680 }, [laptop], laptop)).toEqual({
      x: 1200,
      y: 600,
      width: 900,
      height: 680,
    });
  });

  it("is centred on a screen there is, and fits in it, when its own is gone", () => {
    expect(placeWindow(kept, [laptop], laptop)).toEqual({ width: 1366, height: 728 });
    expect(placeWindow({ x: -1800, y: 40, width: 900, height: 680 }, [laptop], laptop)).toEqual({ width: 900, height: 680 });
  });

  it("keeps the size alone when no position was kept", () => {
    expect(placeWindow({ width: 1280, height: 832 }, [laptop], laptop)).toEqual({ width: 1280, height: 832 });
  });
});

describe("the least height", () => {
  it("is 640, and less on a screen whose free height is less", () => {
    expect(leastHeight([{ workArea: { height: 1040 } }])).toBe(640);
    // 1280 × 800 at 125%: 640 high, 48 of them the taskbar's.
    expect(leastHeight([{ workArea: { height: 1040 } }, { workArea: { height: 592 } }])).toBe(592);
  });
});

describe("what a request that needs the main window does", () => {
  const live = { isDestroyed: () => false };
  const gone = { isDestroyed: () => true };

  it("uses the window there is, makes one when startup is done and there is none, and waits for startup otherwise", () => {
    expect(windowAction(live, true)).toBe("use");
    expect(windowAction(live, false)).toBe("use");
    expect(windowAction(null, true)).toBe("create");
    expect(windowAction(gone, true)).toBe("create");
    // Startup makes the first window itself, and keeps what was asked until then (a reminder's page, a plan file).
    expect(windowAction(null, false)).toBe("wait");
    expect(windowAction(gone, false)).toBe("wait");
  });

  it("agrees with `needsMainWindow`", () => {
    for (const main of [null, live, gone])
      for (const done of [true, false]) expect(needsMainWindow(main, done)).toBe(windowAction(main, done) === "create");
  });
});

describe("the test seam that holds the first window", () => {
  it("is read only in a run that sets PYXIS_E2E=1", () => {
    expect(firstWindowHold({ PYXIS_E2E_FIRST_WINDOW_HOLD: "/tmp/hold" })).toBeUndefined();
    expect(firstWindowHold({ PYXIS_E2E: "0", PYXIS_E2E_FIRST_WINDOW_HOLD: "/tmp/hold" })).toBeUndefined();
    expect(firstWindowHold({ PYXIS_E2E: "1" })).toBeUndefined();
    expect(firstWindowHold({ PYXIS_E2E: "1", PYXIS_E2E_FIRST_WINDOW_HOLD: "/tmp/hold" })).toBe("/tmp/hold");
  });
});
