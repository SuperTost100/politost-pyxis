/**
 * What the app does when its main window goes, decided from that window and not from how many windows exist. The drawing
 * window and the Python window are hidden, stay open after they answer so the next request finds them ready, and are the
 * app's own: counting them made a closed main window leave Pyxis running on Windows and Linux (`window-all-closed` never
 * came), and on macOS made a click on the dock icon find "a window" and open none.
 */

/** Whether closing the main window ends the app: on Windows and Linux it does, on macOS the app outlives its window. */
export function endsWithMainWindow(platform: string): boolean {
  return platform !== "darwin";
}

/**
 * Whether a main window has to be made now (the dock icon clicked, a plan file opened): the app has none, or the one it
 * had is destroyed, and startup has made its first. Before that startup is on its way to the window (it may still be
 * copying an old profile's settings, in a hidden window of its own) and makes it itself, so no other path makes one.
 */
export function needsMainWindow(main: { isDestroyed(): boolean } | null, startupDone: boolean): boolean {
  return windowAction(main, startupDone) === "create";
}

/**
 * What a request that needs the main window does: `use` the one there is, `create` one (startup is done and there is
 * none), or `wait`, because startup has not made its first yet and makes it itself, with what was asked kept for it.
 */
export function windowAction(main: { isDestroyed(): boolean } | null, startupDone: boolean): "use" | "create" | "wait" {
  if (main !== null && !main.isDestroyed()) return "use";
  return startupDone ? "create" : "wait";
}

type Box = { x: number; y: number; width: number; height: number };
type KeptWindow = {
  isMaximized(): boolean;
  isFullScreen(): boolean;
  isMinimized(): boolean;
  getBounds(): Box;
  getNormalBounds(): Box;
};

/** The size and place of the window when it is not maximised, and whether it is. */
type Kept = Box & { maximized?: true };

/**
 * What `window.json` keeps of the window, for the next start. A maximised, full-screen or minimised window has the size it
 * goes back to, and says that it was maximised: its own bounds reach past the screen's edges on Windows. A window placed
 * at the screen's side keeps the bounds it has there. `before` is what was kept last, at first the bounds the window
 * opened with: a window that is minimised or full-screen does not say whether it was maximised, and on Linux one that is
 * maximised reports the screen's size as the one it goes back to, so the one kept last is the one.
 */
export function windowToKeep(win: KeptWindow, before: Kept, platform: string = process.platform): Kept {
  const away = win.isFullScreen() || win.isMinimized();
  const maximized = away ? before.maximized === true : win.isMaximized();
  if (!away && !maximized) return win.getBounds();
  const { x, y, width, height } = platform === "linux" ? before : win.getNormalBounds();
  return maximized ? { x, y, width, height, maximized: true } : { x, y, width, height };
}

/**
 * Where a kept window opens: where it was while a screen still shows enough of it. With that screen gone it is left for
 * the system to centre, and made no larger than the primary screen, so its title bar and edges are in reach.
 */
export function placeWindow(
  kept: { width: number; height: number; x?: number; y?: number },
  screens: Box[],
  primary: Box,
): { width: number; height: number; x?: number; y?: number } {
  const { width, height, x, y } = kept;
  if (x == null || y == null) return { width, height };
  const visible = screens.some((area) => {
    const overlapW = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
    const overlapH = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
    return overlapW > 80 && overlapH > 80;
  });
  if (visible) return { width, height, x, y };
  return { width: Math.min(width, primary.width), height: Math.min(height, primary.height) };
}

/** The least height the window can take: 640, or the free height of the lowest screen, where 640 would go under the taskbar. */
export function leastHeight(displays: Array<{ workArea: { height: number } }>): number {
  return Math.min(640, ...displays.map((display) => display.workArea.height));
}

/**
 * Tests only: the file `PYXIS_E2E_FIRST_WINDOW_HOLD` names, while startup has to wait for it to go before it makes its
 * first window. Nothing outside a run with PYXIS_E2E=1 reads it.
 */
export function firstWindowHold(env: Record<string, string | undefined>): string | undefined {
  return env["PYXIS_E2E"] === "1" ? env["PYXIS_E2E_FIRST_WINDOW_HOLD"] : undefined;
}
