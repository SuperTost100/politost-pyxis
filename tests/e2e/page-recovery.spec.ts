import { expect, test, type ElectronApplication } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";

// Playwright's own page object is lost with the page's process, so the window is read from main.
const inPage = (app: ElectronApplication, code: string) =>
  app.evaluate(
    async ({ BrowserWindow }, code) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents;
      if (!contents || contents.isCrashed() || contents.isLoading()) return null;
      return (await contents.executeJavaScript(code).catch(() => null)) as string | null;
    },
    code,
  );

const heading = (app: ElectronApplication) => inPage(app, 'document.querySelector("h1")?.textContent ?? null');

const killPage = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());

test("the window loads its page again when its process dies, and asks when it dies again at once", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-page-gone-"));
  const app = await launchPyxis({ userData });
  try {
    await app.firstWindow();
    const welcome = "Ciao, come ti chiami e cosa studi?";
    await expect.poll(() => heading(app), { timeout: 30_000 }).toBe(welcome);
    // The system's box has no page to drive: it is answered here, and what it showed is kept.
    await app.evaluate(({ dialog }) => {
      const asked: Array<{ message: string; buttons: string[] }> = [];
      (globalThis as { asked?: typeof asked }).asked = asked;
      dialog.showMessageBox = ((...args: unknown[]) => {
        const options = args.at(-1) as { message: string; buttons: string[] };
        asked.push({ message: options.message, buttons: options.buttons });
        // "Ricarica", the first button.
        return Promise.resolve({ response: 0, checkboxChecked: false });
      }) as typeof dialog.showMessageBox;
    });
    const asked = () => app.evaluate(() => (globalThis as { asked?: unknown[] }).asked);

    await inPage(app, "window.beforeItDied = true");
    await killPage(app);
    await expect.poll(() => inPage(app, "String(window.beforeItDied)"), { timeout: 30_000 }).toBe("undefined");
    await expect.poll(() => heading(app), { timeout: 30_000 }).toBe(welcome);
    // The new page has core again.
    await expect.poll(() => inPage(app, 'window.pyxis.invoke("plans.list", {}).then((plans) => String(plans.length))')).toBe("0");
    expect(await asked()).toEqual([]);

    await killPage(app);
    await expect.poll(asked).toEqual([
      { message: "La finestra di Pyxis ha smesso di nuovo di funzionare", buttons: ["Ricarica", "Esci"] },
    ]);
    await expect.poll(() => heading(app), { timeout: 30_000 }).toBe(welcome);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
