import {
  expect,
  test,
  type Page,
} from "@playwright/test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { launchPyxis } from "./app-under-test";
import { boardCanvas, clickSettled } from "./settled";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";

async function draw(page: Page) {
  // A freshly routed board has no layout box yet; measuring it earlier throws "canvas-missing".
  await boardCanvas(page);
  // Routing can replace the canvas between visibility and measurement.
  let rect = await page.locator(".px-whiteboard canvas").boundingBox();
  await expect
    .poll(async () => {
      rect = await page.locator(".px-whiteboard canvas").boundingBox();
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    })
    .toBe(true);
  if (!rect) throw new Error("canvas-missing");
  await page.mouse.move(rect.x + 100, rect.y + 200);
  await page.mouse.down();
  await page.mouse.move(rect.x + 250, rect.y + 300, { steps: 12 });
  await page.mouse.up();
}
async function strokes(page: Page) {
  return page.evaluate(async () => (JSON.parse((await window.pyxis.invoke("tools.board", {})).drawing ?? "[]") as unknown[]).length);
}

test("ASK-05 themes, drawing shortcuts, unsaved guard and current PNG attachment", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-"));
  const output = join(userData, "drawing.png");
  const env = {
    PYXIS_E2E_SAVE: output,
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    // Hidden windows on Windows and Linux can stall CSS/JS motion mid-way (stuck modal leave, half-faded colors); the app honors this setting.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    for (const language of ["en", "it"] as const)
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate(
          async ({ language, theme }) => {
            localStorage.setItem("pyxis.lang", language);
            await window.pyxis.invoke("tools.saveBoard", { drawing: null });
            await window.pyxis.setAppearance(theme);
            location.hash = "/tools/whiteboard";
          },
          { language, theme },
        );
        await page.reload();
        await expect(page.locator(".px-whiteboard canvas")).toBeVisible();
        const rgba = await page
          .locator(".px-whiteboard canvas")
          .evaluate((canvas) =>
            Array.from(
              (canvas as HTMLCanvasElement)
                .getContext("2d")!
                .getImageData(0, 0, 1, 1).data,
            ),
          );
        expect(rgba).toEqual(
          theme === "light" ? [255, 255, 255, 255] : [23, 27, 34, 255],
        );
        await page.keyboard.press("e");
        await expect(
          page.getByRole("button", { name: /Eraser|Gomma/ }),
        ).toHaveAttribute("aria-pressed", "true");
        await page.keyboard.press("p");
        await draw(page);
        await expect.poll(() => strokes(page)).toBe(1);
        await page.keyboard.press("Control+z");
        await expect.poll(() => strokes(page)).toBe(0);
        await page.keyboard.press("Control+Shift+z");
        await expect.poll(() => strokes(page)).toBe(1);
        await page.getByRole("button", { name: /^(Back to|Torna a) / }).click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await clickSettled(page, page.getByRole("button", { name: /Stay here|Resta qui/ }));
        await expect(page.getByRole("dialog")).not.toBeVisible();
        await page
          .getByRole("button", { name: /Save|Salva/, exact: true })
          .click();
        // Windows shows the file before the write has finished, so wait until it decodes.
        const readPng = () => {
          try {
            return PNG.sync.read(readFileSync(output));
          } catch {
            return null;
          }
        };
        await expect.poll(readPng, { timeout: 20000 }).not.toBeNull();
        const png = readPng()!;
        // The picture is the board as drawn: the canvas's own size.
        expect([png.width, png.height]).toEqual(
          await page.locator(".px-whiteboard canvas").evaluate((canvas) => [(canvas as HTMLCanvasElement).width, (canvas as HTMLCanvasElement).height]),
        );
        expect(Array.from(png.data.subarray(0, 4))).toEqual(rgba);
        // Save writes a file only. It must not leave an image for Ask to preview.
        expect(
          await page.evaluate(() => sessionStorage.getItem("pyxis-board-png")),
        ).toBeNull();
        await expect(
          page.getByRole("button", { name: /Save|Salva/, exact: true }),
        ).toBeEnabled();
        await expectNoAxeViolations(page);
        await saveShot(page, `m15-whiteboard-${language}-${theme}.png`);
        await page.getByRole("button", { name: /^(Back to|Torna a) / }).click();
        await expect(page).toHaveURL(/#\/ask$/);
        rmSync(output);
      }
    await page.evaluate(() => {
      location.hash = "/tools/whiteboard";
    });
    await draw(page);
    await app.evaluate(({ dialog }) => {
      delete process.env.PYXIS_E2E_SAVE;
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: "" });
    });
    await page.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Salva", exact: true }),
    ).toBeEnabled();
    await page.getByRole("button", { name: "Torna a Chiedi" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await clickSettled(page, page.getByRole("button", { name: "Esci senza salvare" }));
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => {
      location.hash = "/tools/whiteboard";
    });
    await draw(page);
    const current = await page
      .locator(".px-whiteboard canvas")
      .evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL());
    await page.getByRole("button", { name: "Allega alla chat" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(page.getByAltText("Lavagna")).toHaveAttribute("src", current);
    await expect(page.getByRole("dialog")).not.toBeVisible();
    // Ask consumed both keys into its own state.
    expect(
      await page.evaluate(() => [
        sessionStorage.getItem("pyxis-board-file"),
        sessionStorage.getItem("pyxis-board-png"),
      ]),
    ).toEqual([null, null]);
    // The preview survives a visit to another view of Ask only while the file is pending, and Remove drops both.
    await page
      .getByRole("button", { name: /^(Remove|Rimuovi) .*\.png$/ })
      .click();
    await expect(page.getByAltText("Lavagna")).toHaveCount(0);
    // A board that was only saved never shows up in Ask, even next to a later attachment.
    await page.evaluate(() => {
      location.hash = "/tools/whiteboard";
    });
    await draw(page);
    await page.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Salva", exact: true }),
    ).toBeEnabled();
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    await expect(page.getByAltText("Lavagna")).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the board follows a change of screen density that leaves its size as it was: the canvas is refitted and the strokes keep their place", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-density-"));
  // The display the test starts on has density 1, whatever the runner's display has, so the later change to 2 is one. The
  // switch sets the display itself, not an emulation: a change between two emulated densities sends no media-query event.
  const app = await launchPyxis({ userData, args: ["--force-device-scale-factor=1"] });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(async () => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: null });
      location.hash = "/tools/whiteboard";
    });
    await draw(page);
    // The measurements below read the canvas inside the page, where a canvas that is not there throws; routing can
    // replace it, so the first one waits for it to be on the page.
    await expect(page.locator(".px-whiteboard canvas")).toBeVisible();
    const canvas = () =>
      page.evaluate(() => {
        const element = document.querySelector<HTMLCanvasElement>(".px-whiteboard canvas")!;
        const box = element.getBoundingClientRect();
        // The ink under the middle of the stroke `draw` made, from (100, 200) to (250, 300) of the board, in the canvas' own pixels.
        const density = element.width / box.width;
        const at = (x: number, y: number) =>
          Array.from(element.getContext("2d")!.getImageData(Math.round(x * density), Math.round(y * density), 1, 1).data);
        return { density: window.devicePixelRatio, width: element.width, cssWidth: box.width, ink: at(175, 250), blank: at(20, 20) };
      });
    const before = await canvas();
    expect(before.width).toBe(Math.round(before.cssWidth));
    expect(before.ink).not.toEqual(before.blank);
    // The window moves to a display twice as dense: the board is as big as it was in CSS pixels, so only its density changed.
    const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: false });
    await expect.poll(async () => (await canvas()).density).toBe(2);
    await expect.poll(async () => (await canvas()).width, "the canvas has twice the pixels").toBe(Math.round(before.cssWidth * 2));
    const after = await canvas();
    expect(after.ink, "the stroke is where it was drawn").not.toEqual(after.blank);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a canvas whose context the browser lost and gave back is drawn again with the strokes, and not left blank", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-restored-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(async () => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: null });
      location.hash = "/tools/whiteboard";
    });
    await draw(page);
    // The ink under the middle of the stroke `draw` made, from (100, 200) to (250, 300) of the board, and a corner of the board.
    const pixels = () =>
      page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(".px-whiteboard canvas")!;
        const density = canvas.width / canvas.getBoundingClientRect().width;
        const at = (x: number, y: number) => Array.from(canvas.getContext("2d")!.getImageData(Math.round(x * density), Math.round(y * density), 1, 1).data);
        return { ink: at(175, 250), corner: at(20, 20) };
      });
    const before = await pixels();
    expect(before.corner[3], "the board is painted").toBe(255);
    expect(before.ink).not.toEqual(before.corner);
    // What the browser does when it gives a context back after losing it (a graphics reset, a window moved to another
    // display): the canvas is empty, with the default transform, and it says so with an event. The page has to draw it again.
    await page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(".px-whiteboard canvas")!;
      // Setting the width clears a canvas and resets its context, as a restored context is.
      canvas.width = canvas.width;
      canvas.dispatchEvent(new Event("contextrestored"));
    });
    await expect.poll(pixels, "the board is drawn again, strokes included").toEqual(before);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a screen twice as dense under a board half as big keeps the canvas' pixel size, and a new stroke is drawn where the pointer is", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-density-half-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(async () => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: null });
      location.hash = "/tools/whiteboard";
    });
    const cdp = await page.context().newCDPSession(page);
    const emulate = (width: number, height: number, deviceScaleFactor: number) =>
      cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
    // The window starts at density 1, tall enough for the board to be half as high again without going under its least
    // height, and at a width of its own so the board's sides are even whatever window the runner gave the app.
    const window0 = { width: 1280, height: 880 };
    await emulate(window0.width, window0.height, 1);
    await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBe(1);
    // The board is measured inside the page, where a canvas that is not there yet throws and an exception in a poll's
    // callback fails the poll instead of trying again: the first measurement waits for the canvas to be on the page.
    await expect(page.locator(".px-whiteboard canvas")).toBeVisible();
    const board = () =>
      page.evaluate(() => {
        const element = document.querySelector<HTMLCanvasElement>(".px-whiteboard canvas")!;
        const box = element.getBoundingClientRect();
        // `scale` is the drawing scale the canvas was last painted at (the page sets it as it refits to a density) and `painted`
        // whether its background is there: together they tell that the page has caught up with a new density, which its pixel
        // size cannot when that does not change, and that the browser has not cleared the canvas since.
        const ctx = element.getContext("2d")!;
        return { density: devicePixelRatio, scale: ctx.getTransform().a, painted: ctx.getImageData(5, 5, 1, 1).data[3] === 255, width: element.width, height: element.height, css: [box.width, box.height], page: [box.x, box.y] };
      });
    // The canvas has the board's size, one pixel to each of its CSS pixels.
    await expect
      .poll(async () => {
        const now = await board();
        return now.width === Math.round(now.css[0]!) && now.height === Math.round(now.css[1]!) && now.css[0]! > 0;
      })
      .toBe(true);
    const first = await board();
    expect(first.css.map((side) => side % 2), "the board's sides halve to whole pixels").toEqual([0, 0]);
    // The window moves to a display twice as dense, and the board's box is half as big in both directions: the same
    // number of pixels at twice the density, so the canvas needs no new size, only a new drawing scale.
    const smaller = { width: Math.round(window0.width - first.css[0]! / 2), height: Math.round(window0.height - first.css[1]! / 2) };
    await emulate(smaller.width, smaller.height, 2);
    await expect.poll(async () => (await board()).density).toBe(2);
    await expect.poll(async () => (await board()).css.map(Math.round)).toEqual([first.css[0]! / 2, first.css[1]! / 2].map(Math.round));
    await expect
      .poll(async () => {
        const now = await board();
        return [now.width, now.height];
      }, "the canvas has the pixels it had")
      .toEqual([first.width, first.height]);
    // The canvas keeps its size, so that proves nothing about the page having refitted: it hears the new density in the next
    // frame, and until then the canvas still draws at the old scale (and may be empty). A stroke made before that is drawn
    // at a scale the page then replaces, so the test waits for the new scale.
    await expect
      .poll(async () => {
        const now = await board();
        return [now.scale, now.painted];
      }, "the page has painted the canvas at the new density")
      .toEqual([2, true]);
    const second = await board();
    // A new stroke, drawn by the pointer from (100, 200) to (300, 300) of the board, under its toolbar: its ink is under the
    // pointer.
    const x = second.page[0]!;
    const y = second.page[1]!;
    await page.mouse.move(x + 100, y + 200);
    await page.mouse.down();
    await page.mouse.move(x + 300, y + 300, { steps: 12 });
    await page.mouse.up();
    const ink = await page.evaluate(() => {
      const element = document.querySelector<HTMLCanvasElement>(".px-whiteboard canvas")!;
      const density = element.width / element.getBoundingClientRect().width;
      const at = (px: number, py: number) => Array.from(element.getContext("2d")!.getImageData(Math.round(px * density), Math.round(py * density), 1, 1).data);
      return { under: at(200, 250), blank: at(20, 20) };
    });
    expect(ink.under, "the stroke is under the pointer").not.toEqual(ink.blank);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a board attached and closed before its staging ends hands nothing on and moves nowhere", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-late-"));
  // The core holds the staging of the picture back, so the board can be closed while it is under way.
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "tools.stagePng=1500" } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(async () => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: null });
      location.hash = "/tools/whiteboard";
    });
    await draw(page);
    // The kept drawing comes back as the board it opens with, so it starts clean: leaving asks nothing.
    await expect.poll(() => strokes(page)).toBe(1);
    await page.reload();
    const attach = page.getByRole("button", { name: "Allega alla chat" });
    await expect(attach).toBeEnabled();
    await attach.click();
    await page.getByRole("button", { name: /^(Back to|Torna a) / }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The staging ends while the student is on Ask: the picture was written, and the board hands nothing on.
    const staged = join(userData, "workspace", "scratch", "whiteboard");
    await expect.poll(() => existsSync(staged) && readdirSync(staged).filter((name) => name.endsWith(".png")).length).toBeGreaterThan(0);
    // The core's answer to a later request comes after the staging's, which the page has handled by then.
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    expect(
      await page.evaluate(() => [sessionStorage.getItem("pyxis-board-file"), sessionStorage.getItem("pyxis-board-png")]),
    ).toEqual([null, null]);
    await expect(page).toHaveURL(/#\/ask$/);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("ASK-05 an empty board cannot be saved, one eraser drag removes what it crosses and Clear can be undone", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-empty-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(async () => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: null });
      location.hash = "/tools/whiteboard";
    });
    const save = page.getByRole("button", { name: "Salva", exact: true });
    const attach = page.getByRole("button", { name: "Allega alla chat" });
    const clear = page.getByRole("button", { name: "Cancella tutto" });
    await expect(page.locator(".px-whiteboard canvas")).toBeVisible();
    // Nothing drawn: there is nothing to save or send to Ask, and nothing to clear.
    for (const button of [save, attach, clear]) await expect(button).toBeDisabled();

    await draw(page);
    const rect = (await page.locator(".px-whiteboard canvas").boundingBox())!;
    await page.mouse.move(rect.x + 100, rect.y + 500);
    await page.mouse.down();
    await page.mouse.move(rect.x + 250, rect.y + 600, { steps: 12 });
    await page.mouse.up();
    await expect.poll(() => strokes(page)).toBe(2);
    for (const button of [save, attach, clear]) await expect(button).toBeEnabled();

    // Dragging the eraser across both strokes removes both, as one step.
    await page.keyboard.press("e");
    await page.mouse.move(rect.x + 100, rect.y + 200);
    await page.mouse.down();
    await page.mouse.move(rect.x + 250, rect.y + 300, { steps: 12 });
    await page.mouse.move(rect.x + 100, rect.y + 500, { steps: 12 });
    await page.mouse.move(rect.x + 250, rect.y + 600, { steps: 12 });
    await page.mouse.up();
    await expect.poll(() => strokes(page)).toBe(0);
    await expect(save).toBeDisabled();
    await page.keyboard.press("Control+z");
    await expect.poll(() => strokes(page)).toBe(2);

    // Clear empties the board and can be undone like any other change.
    await clear.click();
    await expect.poll(() => strokes(page)).toBe(0);
    await expect(save).toBeDisabled();
    await page.keyboard.press("Control+z");
    await expect.poll(() => strokes(page)).toBe(2);
    await page.getByRole("button", { name: "Torna a Chiedi" }).click();
    await clickSettled(page, page.getByRole("button", { name: "Esci senza salvare" }));
    await expect(page).toHaveURL(/#\/ask$/);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

const SIZES = [
  { width: 640, height: 640 },
  { width: 960, height: 640 },
  { width: 1280, height: 720 },
  { width: 1280, height: 1000 },
] as const;

type Box = { x: number; y: number; width: number; height: number };
const boxOf = async (page: Page, selector: string): Promise<Box> => {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`${selector} has no box`);
  return box;
};
function expectSame(inner: Box, outer: Box, what: string, edge = 1) {
  for (const key of ["x", "y", "width", "height"] as const)
    expect(Math.abs(inner[key] - outer[key]), `${what}: ${key} ${inner[key]} against ${outer[key]}`).toBeLessThanOrEqual(edge);
}

/** Whether the page is taller than its window, which gives a tool that fills the window a scrollbar. */
const pageScrolls = (page: Page) => page.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight);

test("the board fills its window at every size, and a drawing is neither cut nor stretched when the window changes", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-size-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.evaluate(async () => {
        await window.pyxis.invoke("tools.saveBoard", { drawing: null });
        location.hash = "/tools/whiteboard";
      });
      await page.reload();
      await expect(page.locator(".px-whiteboard canvas")).toBeVisible();
      // The canvas is the whole board, with no strip where drawing does nothing, and nothing runs below the window.
      const board = await boxOf(page, ".px-whiteboard");
      expectSame(await boxOf(page, ".px-whiteboard canvas"), board, `${size.width}x${size.height}`);
      expect(board.y + board.height, `${size.width}x${size.height}: the board ends inside the window`).toBeLessThanOrEqual(size.height + 1);
      expect(board.height, `${size.width}x${size.height}: the board is most of the window`).toBeGreaterThan(size.height - 140);
      expect(await pageScrolls(page), `${size.width}x${size.height}`).toBe(false);
    }
    // A stroke drawn at one size is where it was drawn after the window changes and changes back.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(async () => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: null });
      location.hash = "/tools/whiteboard";
    });
    await page.reload();
    await draw(page);
    const stored = () => page.evaluate(async () => (await window.pyxis.invoke("tools.board", {})).drawing);
    await expect.poll(stored).not.toBeNull();
    const drawn = await stored();
    const start = (JSON.parse(drawn!) as Array<{ points: Array<{ x: number; y: number }> }>)[0]!.points[0]!;
    const inkAtStart = () =>
      page.evaluate(({ x, y }) => {
        const canvas = document.querySelector<HTMLCanvasElement>(".px-whiteboard canvas")!;
        const ratio = canvas.width / canvas.getBoundingClientRect().width;
        const [r, g, b] = canvas.getContext("2d")!.getImageData(Math.round(x * ratio), Math.round(y * ratio), 1, 1).data;
        const surface = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();
        const probe = document.createElement("canvas").getContext("2d")!;
        probe.fillStyle = surface;
        probe.fillRect(0, 0, 1, 1);
        const [sr, sg, sb] = probe.getImageData(0, 0, 1, 1).data;
        return Math.abs(r! - sr!) + Math.abs(g! - sg!) + Math.abs(b! - sb!) > 60;
      }, start);
    await expect.poll(inkAtStart).toBe(true);
    for (const size of [{ width: 960, height: 640 }, { width: 1280, height: 1000 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(size);
      await expect(page.locator(".px-whiteboard canvas")).toBeVisible();
      expect(await stored()).toBe(drawn);
    }
    await expect.poll(inkAtStart).toBe(true);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a drawing made in a wide window is whole in the narrowest one, where it can be erased and drawn on, and its stored strokes never change", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-whiteboard-narrow-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    // A board as an earlier version left it: one stroke at the left, one at the far right near the bottom.
    const left = { width: 4, points: [{ x: 100, y: 200 }, { x: 260, y: 300 }] };
    const right = { width: 4, points: [{ x: 1100, y: 600 }, { x: 1200, y: 640 }] };
    await page.evaluate(async (strokes) => {
      await window.pyxis.invoke("tools.saveBoard", { drawing: JSON.stringify(strokes) });
      location.hash = "/tools/whiteboard";
    }, [left, right]);
    await page.reload();
    const canvas = page.locator(".px-whiteboard canvas");
    await expect(canvas).toBeVisible();
    const stored = () =>
      page.evaluate(async () => JSON.parse((await window.pyxis.invoke("tools.board", {})).drawing!) as Array<{ width: number; points: Array<{ x: number; y: number }> }>);
    /** The box of everything drawn, in the canvas's CSS pixels. */
    const ink = () =>
      canvas.evaluate((element) => {
        const canvas = element as HTMLCanvasElement;
        const ratio = canvas.width / canvas.getBoundingClientRect().width;
        const { data, width, height } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
        const box = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
        for (let y = 0; y < height; y += 1)
          for (let x = 0; x < width; x += 1) {
            const at = (y * width + x) * 4;
            if (Math.abs(data[at]! - data[0]!) + Math.abs(data[at + 1]! - data[1]!) + Math.abs(data[at + 2]! - data[2]!) < 120) continue;
            box.left = Math.min(box.left, x / ratio);
            box.right = Math.max(box.right, x / ratio);
            box.top = Math.min(box.top, y / ratio);
            box.bottom = Math.max(box.bottom, y / ratio);
          }
        return box;
      });
    const wide = await ink();
    expect(Math.abs(wide.right - 1200)).toBeLessThan(6);

    // In the narrowest window both strokes are on the canvas, smaller and in the same proportions, and nothing is saved.
    await page.setViewportSize({ width: 640, height: 640 });
    const board = async () => (await canvas.boundingBox())!;
    await expect.poll(async () => (await board()).width).toBeLessThan(640);
    const { width } = await board();
    await expect.poll(async () => (await ink()).right).toBeGreaterThan(width - 6);
    const scale = width / 1200;
    const narrow = await ink();
    expect(Math.abs(narrow.left - 100 * scale)).toBeLessThan(4);
    expect(Math.abs((narrow.bottom - narrow.top) - 440 * scale)).toBeLessThan(6);
    expect(await stored()).toEqual([left, right]);
    await saveShot(page, "whiteboard/narrow-wide-drawing.png");

    // A new stroke is drawn under the pointer, and the eraser reaches the stroke that would have been out of the window.
    const { x, y } = await board();
    await page.mouse.move(x + 200, y + 400);
    await page.mouse.down();
    await page.mouse.move(x + 300, y + 460, { steps: 6 });
    await page.mouse.up();
    const under = await canvas.evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const ratio = canvas.width / canvas.getBoundingClientRect().width;
      const at = (px: number, py: number) => Array.from(canvas.getContext("2d")!.getImageData(Math.round(px * ratio), Math.round(py * ratio), 1, 1).data);
      return { stroke: at(250, 430), blank: at(20, 500) };
    });
    expect(under.stroke).not.toEqual(under.blank);
    await expect.poll(async () => (await stored()).length).toBe(3);
    expect((await stored()).slice(0, 2)).toEqual([left, right]);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("e");
    const middle = { x: 1150 * scale, y: narrow.bottom - 20 * scale };
    await page.mouse.click(x + middle.x, y + middle.y);
    await expect.poll(stored).toEqual([left]);
    await page.keyboard.press("Control+z");
    await expect.poll(stored).toEqual([left, right]);

    // Back in the wide window the drawing is where it was, at the size it was.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect.poll(ink).toEqual(wide);
    expect(await stored()).toEqual([left, right]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the graph is never laid out taller than its window while it opens", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-graph-first-frame-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    // Every frame of a page that is loading records where the stage ends. A frame before the plot has been measured shows
    // in `ends`, which the settled layout would hide.
    await page.addInitScript(() => {
      const ends: number[] = [];
      Object.assign(window, { stageEnds: ends });
      const sample = () => {
        const stage = document.querySelector(".focus-main.is-stage");
        if (stage) ends.push(stage.getBoundingClientRect().bottom);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.evaluate(() => {
        location.hash = "/tools/graph";
      });
      await page.reload();
      await expect(page.locator(".px-graph")).toBeVisible();
      // A few frames with the graph on screen, counted and not timed.
      await expect.poll(() => page.evaluate(() => (window as unknown as { stageEnds: number[] }).stageEnds.length)).toBeGreaterThan(5);
      const ends = await page.evaluate(() => (window as unknown as { stageEnds: number[] }).stageEnds);
      expect(Math.max(...ends), `graph ${size.width}x${size.height}: the stage ends inside the window in every frame`).toBeLessThanOrEqual(size.height);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the graph and Python fill their window at every size", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-tools-size-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.evaluate(() => {
        location.hash = "/tools/graph";
      });
      await page.reload();
      await expect(page.locator(".px-graph")).toBeVisible();
      const stage = await boxOf(page, ".focus-main.is-stage");
      // The stage's border is one pixel on each side.
      expectSame(await boxOf(page, ".px-graph"), stage, `graph ${size.width}x${size.height}`, 2);
      expect(stage.y + stage.height, `graph ${size.width}x${size.height}: the stage ends inside the window`).toBeLessThanOrEqual(size.height + 1);
      expect(stage.height).toBeGreaterThan(size.height - 140);
      expect(await pageScrolls(page), `graph ${size.width}x${size.height}`).toBe(false);
      await page.evaluate(() => {
        location.hash = "/tools/python";
      });
      await page.reload();
      await expect(page.getByRole("textbox", { name: "Codice" })).toBeVisible();
      // The editor sits inside the window's width, with nothing pushing the page sideways.
      const editor = await boxOf(page, "textarea");
      expect(editor.x).toBeGreaterThanOrEqual(0);
      expect(editor.x + editor.width).toBeLessThanOrEqual(size.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
