import { describe, expect, it } from "vitest";
import { endsWithMainWindow, firstWindowHold, leastHeight, needsMainWindow, windowAction, windowToKeep } from "./main-window";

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
  const win = (state: "maximized" | "full" | "minimized" | "plain") => ({
    isMaximized: () => state === "maximized",
    isFullScreen: () => state === "full",
    isMinimized: () => state === "minimized",
    getBounds: () => now,
    getNormalBounds: () => normal,
  });

  it("is the size a maximised window goes back to, with the word that it was maximised", () => {
    expect(windowToKeep(win("maximized"), true)).toEqual({ ...normal, maximized: true });
  });

  it("is the size a full-screen or minimised window goes back to", () => {
    expect(windowToKeep(win("full"), false)).toEqual(normal);
    expect(windowToKeep(win("minimized"), false)).toEqual(normal);
    // One that was maximised before stays so: it does not say it while it is minimised or full-screen.
    expect(windowToKeep(win("full"), true)).toEqual({ ...normal, maximized: true });
    expect(windowToKeep(win("minimized"), true)).toEqual({ ...normal, maximized: true });
  });

  it("is the window's own otherwise, also at the side of the screen", () => {
    expect(windowToKeep(win("plain"), true)).toEqual(now);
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
