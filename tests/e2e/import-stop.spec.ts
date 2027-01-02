import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { animationsSettled } from "./settled";
import { saveShot } from "./shots";

/** Drops the files on the Library page as the file manager does: real files, through the page's own handlers. */
async function drop(page: Page, paths: string[]) {
  await page.evaluate(() => {
    const probe = document.createElement("input");
    probe.type = "file";
    probe.id = "drop-probe";
    probe.multiple = true;
    document.body.append(probe);
  });
  await page.setInputFiles("#drop-probe", paths);
  await page.evaluate(() => {
    const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
    const transfer = new DataTransfer();
    for (const file of Array.from(probe.files ?? [])) transfer.items.add(file);
    probe.remove();
    const target = document.querySelector(".px-library-head")!;
    for (const type of ["dragenter", "dragover", "drop"])
      target.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
  });
}

const titles = async (page: Page) =>
  (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.title).sort();

/**
 * Starts Pyxis with every file held until `letIn` lets the next one in, and no reading allowed to run, so the readings
 * of the files already in stay in Attività.
 */
async function setUp(names: string[]) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-import-stop-"));
  const paths = names.map((name) => {
    const path = join(userData, `${name}.txt`);
    writeFileSync(path, `Appunti di ${name}. Una serie geometrica converge quando la ragione è minore di uno in modulo.\n`);
    return path;
  });
  const gate = join(userData, "next-file");
  const app = await launchPyxis({
    userData,
    env: { PYXIS_E2E_FILE: undefined, PYXIS_E2E_LOCAL_JOBS: "0", PYXIS_E2E_READ_DELAY: `sources.preview=each:${gate}` },
  });
  const page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Salta" }).click();
  await fromChiediToExams(page);
  await toLibrary(page);
  const release = () => writeFileSync(gate, "");
  const letIn = async (expected: string[]) => {
    release();
    await expect.poll(() => titles(page), { timeout: 30000 }).toEqual(expected);
  };
  return { userData, paths, app, page, release, letIn };
}

/** Closes Pyxis also when a failing test left files still to add, which would otherwise wait on the question forever. */
async function close(app: ElectronApplication) {
  await app.evaluate(({ dialog }) => {
    const closeAnyway = { response: 1, checkboxChecked: false };
    dialog.showMessageBox = (async () => closeAnyway) as typeof dialog.showMessageBox;
    // A question still open is answered too.
    for (const answer of (globalThis as unknown as { open?: Array<(value: typeof closeAnyway) => void> }).open ?? [])
      answer(closeAnyway);
  });
  await app.close();
}

test("stopping an import in Attività stops the files still to be added, keeps the ones in and says so", async () => {
  test.setTimeout(120000);
  const { userData, paths, app, page, release, letIn } = await setUp(["limiti", "serie", "derivate", "integrali"]);
  try {
    await drop(page, paths);
    await letIn(["limiti"]);
    await letIn(["limiti", "serie"]);
    await page.getByRole("dialog").getByRole("button", { name: "Chiudi", exact: true }).last().click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await page.locator(".px-jobs-button").click();
    await page.locator(".px-jobs").getByRole("button", { name: /^Ferma:/ }).click();
    // The file being looked at is let go, and nothing after it starts.
    release();
    await expect(page.getByText("Importazione fermata: 2 file non sono stati aggiunti.")).toBeVisible();
    await saveShot(page, "import-stopped.png");
    release();
    release();
    await page.waitForTimeout(1500);
    expect(await titles(page)).toEqual(["limiti", "serie"]);
    // The student stopped it, so nothing of it is offered again, at this start or the next.
    expect(await page.evaluate(() => window.pyxis.invoke("sources.lostImports", {}))).toEqual([]);
    const states = (await page.evaluate(() => window.pyxis.invoke("jobs.list", {}))).map((job) => job.state);
    expect(states).toEqual(["cancelled", "cancelled"]);
  } finally {
    await close(app);
    removeTestFolder(userData);
  }
});

test("files whose reading was stopped keep one row when they are added again, and a notice leaves Attività's list free", async () => {
  test.setTimeout(120000);
  const { userData, paths, app, page, release, letIn } = await setUp(["limiti", "serie", "derivate"]);
  try {
    await drop(page, paths);
    await letIn(["limiti"]);
    await letIn(["limiti", "serie"]);
    await page.getByRole("dialog").getByRole("button", { name: "Chiudi", exact: true }).last().click();
    const list = page.locator(".px-jobs");
    for (const [theme, width] of [["light", 1280], ["dark", 960], ["light", 900], ["dark", 640]] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await page.setViewportSize({ width, height: 800 });
      if (!(await list.isVisible())) await page.locator(".px-jobs-button").click();
      await expect(list).toBeVisible();
      if (width === 1280) {
        await list.getByRole("button", { name: /^Ferma:/ }).click();
        release();
      }
      const notice = page.locator(".ant-message-notice", { hasText: "Importazione fermata" });
      // It leaves after 3 seconds, but not while the pointer is on it.
      await notice.hover();
      await animationsSettled(page);
      const [said, panel] = [(await notice.boundingBox())!, (await list.boundingBox())!];
      // Beside the list, or under it where the window has no room beside it.
      if (width >= 900) expect(said.x + said.width).toBeLessThanOrEqual(panel.x);
      else expect(said.y).toBeGreaterThanOrEqual(panel.y + panel.height);
      expect(said.x).toBeGreaterThanOrEqual(0);
      expect(said.y + said.height).toBeLessThanOrEqual(800);
      await saveShot(page, `import-stopped-list-${width}-${theme}.png`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.keyboard.press("Escape");
    const ids = async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => [row.title, row.id]).sort();
    const before = await ids();
    await expect(page.locator(".px-unsorted-row", { hasText: "Annullata" })).toHaveCount(2);

    await drop(page, paths.slice(0, 2));
    release();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Chiudi", exact: true }).last()).toBeVisible();
    await expect.poll(async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.status)).toContain("queued");
    release();
    await expect.poll(async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.status)).toEqual(["queued", "queued"]);
    expect(await ids()).toEqual(before);
    await expect(page.locator(".px-unsorted-row")).toHaveCount(2);
    // Attività has the new readings only.
    expect((await page.evaluate(() => window.pyxis.invoke("jobs.list", {}))).filter((job) => job.kind === "source-import").map((job) => job.state)).toEqual(["queued", "queued"]);
  } finally {
    await close(app);
    removeTestFolder(userData);
  }
});

test("the question asked at closing stays while the files go in, and Pyxis closes when none are left", async () => {
  test.setTimeout(120000);
  const { userData, paths, app, page, release, letIn } = await setUp(["limiti", "serie", "derivate", "integrali"]);
  let closed = false;
  app.on("close", () => {
    closed = true;
  });
  try {
    await drop(page, paths);
    await letIn(["limiti"]);
    // The system's dialog stays open until it is answered or taken down.
    await app.evaluate(({ app, dialog }) => {
      const asked: string[] = [];
      const open: Array<(value: { response: number; checkboxChecked: boolean }) => void> = [];
      Object.assign(globalThis, { asked, open });
      dialog.showMessageBox = ((...args: unknown[]) => {
        const options = args.at(-1) as { message: string; signal?: AbortSignal };
        asked.push(options.message);
        return new Promise((resolve) => {
          open.push(resolve);
          options.signal?.addEventListener("abort", () => resolve({ response: 0, checkboxChecked: false }));
        });
      }) as typeof dialog.showMessageBox;
      app.quit();
    });
    const asked = () => app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked);
    await expect.poll(asked).toEqual(["Pyxis sta ancora aggiungendo 3 fonti"]);
    await letIn(["limiti", "serie"]);
    await letIn(["derivate", "limiti", "serie"]);
    // Two files later it is still the one question: asking again would take the keyboard back to "Keep adding".
    await page.waitForTimeout(3000);
    expect(await asked()).toEqual(["Pyxis sta ancora aggiungendo 3 fonti"]);
    expect(closed).toBe(false);
    release();
    await expect.poll(() => closed, { timeout: 20000 }).toBe(true);
  } finally {
    if (!closed) await close(app);
    removeTestFolder(userData);
  }
});
