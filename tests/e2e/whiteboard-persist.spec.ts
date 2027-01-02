import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { killPyxis } from "./app-exit";
import { removeTestFolder } from "./cleanup";
import { boardCanvas } from "./settled";

const canvas = ".px-whiteboard canvas";

async function toBoard(page: Page) {
  // The start has finished its own moves once the chat is on screen.
  await expect(page.getByRole("textbox", { name: "Messaggio" })).toBeVisible();
  await page.evaluate(() => {
    location.hash = "/tools/whiteboard";
  });
  await expect(page.locator(canvas)).toBeVisible();
  await expect.poll(async () => (await page.locator(canvas).boundingBox())?.width ?? 0).toBeGreaterThan(0);
}

/** How many pixels of the board are not its background. */
const ink = (page: Page) =>
  page.locator(canvas).evaluate((element) => {
    const board = element as HTMLCanvasElement;
    const { data } = board.getContext("2d")!.getImageData(0, 0, board.width, board.height);
    let marked = 0;
    for (let at = 0; at < data.length; at += 4) if (data[at] !== data[0] || data[at + 1] !== data[1]) marked += 1;
    return marked;
  });

async function draw(page: Page, from = 200) {
  const rect = (await (await boardCanvas(page)).boundingBox())!;
  await page.mouse.move(rect.x + 100, rect.y + from);
  await page.mouse.down();
  await page.mouse.move(rect.x + 260, rect.y + from + 90, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => ink(page)).toBeGreaterThan(100);
}

async function start(userData: string, onboard = false): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchPyxis({ userData });
  const page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (onboard) await page.getByRole("button", { name: "Salta" }).click();
  return { app, page };
}

test("the drawing is on the board after a quit, and after Pyxis is ended without warning", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-board-keep-"));
  let { app, page } = await start(userData, true);
  try {
    await toBoard(page);
    await draw(page);
    const drawn = await ink(page);
    await app.close();

    ({ app, page } = await start(userData));
    await toBoard(page);
    await expect.poll(() => ink(page)).toBe(drawn);
    await draw(page, 320);
    const more = await ink(page);
    await page.waitForTimeout(1000);
    await killPyxis(app);

    ({ app, page } = await start(userData));
    await toBoard(page);
    await expect.poll(() => ink(page)).toBe(more);

    // Cleared, it stays cleared.
    await page.getByRole("button", { name: "Cancella tutto", exact: true }).click();
    await expect.poll(() => ink(page)).toBe(0);
    await app.close();
    ({ app, page } = await start(userData));
    await toBoard(page);
    await page.waitForTimeout(500);
    expect(await ink(page)).toBe(0);
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("a drawing sent to a chat keeps the board's name and stays on the board, and deleting everything removes it", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-board-wipe-"));
  let { app, page } = await start(userData, true);
  try {
    await toBoard(page);
    await draw(page);
    const drawn = await ink(page);
    await page.getByRole("button", { name: "Allega alla chat" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(page.getByRole("button", { name: "Rimuovi lavagna.png" })).toBeVisible();
    await expect(page.getByText(/pyxis-board/)).toHaveCount(0);
    await app.close();

    ({ app, page } = await start(userData));
    await toBoard(page);
    await expect.poll(() => ink(page)).toBe(drawn);

    // As Impostazioni does it: the student is on that page, and the window reloads once the workspace is gone.
    await page.evaluate(async () => {
      location.hash = "/settings";
      await window.pyxis.wipeWorkspace({ backups: false });
      sessionStorage.clear();
      // After this call has answered: a reload under it ends it with an error.
      setTimeout(() => location.reload(), 0);
    });
    await expect(page.getByRole("button", { name: "Salta" })).toBeVisible();
    await page.getByRole("button", { name: "Salta" }).click();
    await toBoard(page);
    await page.waitForTimeout(500);
    expect(await ink(page)).toBe(0);
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("a change that can't be kept is said also on a board whose old drawing could not be read", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-board-broken-"));
  const { app, page } = await start(userData, true);
  try {
    const staging = join(userData, "workspace", "scratch", "whiteboard");
    const stored = join(staging, "board.json");
    mkdirSync(staging, { recursive: true });
    writeFileSync(stored, "[{");
    await toBoard(page);
    await expect(page.getByText("Pyxis non riesce ad aprire il disegno che aveva conservato.")).toBeVisible();
    await draw(page);
    // The stroke is on screen before it is saved, in the place the unreadable file was moved from.
    await expect.poll(() => existsSync(stored)).toBe(true);
    // A folder in the drawing's place can't be removed as a file, so clearing the board can't be kept.
    rmSync(stored);
    mkdirSync(stored);
    await page.getByRole("button", { name: "Cancella tutto", exact: true }).click();
    await expect(page.getByText(/^Pyxis non riesce a conservare il disegno/)).toBeVisible();
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});
