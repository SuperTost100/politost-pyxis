import { expect, test } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { strFromU8, unzipSync } from "fflate";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";

/** The zip the save dialog stand-in wrote, by file name. */
function zipAt(path: string): Record<string, string> {
  return Object.fromEntries(Object.entries(unzipSync(readFileSync(path))).map(([name, bytes]) => [name, strFromU8(bytes)]));
}

test("Export logs in AI tools, Advanced, and in the Help menu: the app log, a summary, and the detailed logs only when asked", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-logs-export-"));
  const saved = join(userData, "exported.zip");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_SAVE: saved } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);

    // A chat with study text, and the detailed log debug mode kept for it.
    const chatId = "0190c8a2-0000-7000-8000-00000000e0c1";
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, 'Teorema di Rolle', 1, 1)").run(chatId);
    db.close();
    const chats = join(userData, "workspace", "logs", "chats");
    mkdirSync(chats, { recursive: true });
    writeFileSync(
      join(chats, `${chatId}.jsonl`),
      `${JSON.stringify({ type: "call", at: new Date().toISOString(), id: "c1", provider: "claude", model: "sonnet", access: "subscription", prompt: "Dimostra il teorema di Rolle, scrivimi a studente@example.com" })}\n`,
    );

    await page.evaluate(() => {
      location.hash = "/settings/engines";
    });
    const exportButton = page.getByRole("button", { name: "Esporta i log" });
    await expect(exportButton).toBeVisible();

    // With detailed logs on disk the export asks first, and without them it saves the app log and the summary only.
    await exportButton.click();
    const ask = page.getByRole("dialog", { name: "Includere i log dettagliati?" });
    await expect(ask).toContainText("il testo del tuo materiale");
    await ask.getByRole("button", { name: "Esporta senza" }).click();
    await expect(ask).toHaveCount(0);
    await expect(page.getByText(`Log salvati in ${userData}.`)).toBeVisible();
    const without = zipAt(saved);
    expect(Object.keys(without).sort()).toEqual(["app.log", "summary.json"]);
    // An unpackaged run reports Electron's version as the app's; core is told package.json's.
    const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    expect(without["app.log"]).toContain('"event":"app.start"');
    expect(without["app.log"]).toContain(`"version":"${version}"`);
    const summary = JSON.parse(without["summary.json"]!) as { app: { version: string }; tables: Record<string, number> };
    expect(summary.app.version).toBe(version);
    expect(summary.tables.chats).toBe(1);
    for (const leak of ["Rolle", "studente@", userData]) expect(without["summary.json"], leak).not.toContain(leak);

    // With them, the chat's log goes in, masked again.
    rmSync(saved);
    await exportButton.click();
    await ask.getByRole("button", { name: "Esporta tutto" }).click();
    // Main writes the file before the window hears back; the dialog closes once it has, and a menu pick waits for that.
    await expect(ask).toHaveCount(0);
    await expect.poll(() => existsSync(saved)).toBe(true);
    const all = zipAt(saved);
    // The app log the second export carries records the first one, which was saved.
    expect(all["app.log"]).toContain('"event":"logs.export"');
    const detail = all[`detailed/chats/${chatId}.jsonl`];
    expect(detail).toContain("teorema di Rolle");
    expect(detail).not.toContain("studente@example.com");

    // Help > Export logs runs the same export from anywhere.
    rmSync(saved);
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("export-logs")?.click());
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Esporta senza" }).click();
    // The file exists as soon as main starts writing it, and the toast can still be on screen from the first export: the
    // archive is read until it is whole.
    const names = () => {
      try {
        return existsSync(saved) ? Object.keys(zipAt(saved)).sort() : null;
      } catch {
        return null;
      }
    };
    await expect.poll(names).toEqual(["app.log", "summary.json"]);
    await expect(page.getByText(`Log salvati in ${userData}.`)).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Export logs to a folder Pyxis cannot write in: says why, in Settings and from the Help menu, and logs no export", async () => {
  test.skip(process.platform === "win32", "a folder's write permission is not a mode bit on Windows");
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-logs-refused-"));
  // A folder the student may not write in, as the read-only volume of the dev.16 walk.
  const locked = join(userData, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_SAVE: join(locked, "exported.zip") } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    const reason = "Il sistema non ha permesso a Pyxis di scrivere il file in quella cartella. Scegline un'altra, per esempio una in Documenti.";

    // Help > Export logs: the save fails and a message says why.
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("export-logs")?.click());
    await expect(page.locator(".ant-message").getByText(reason)).toBeVisible();

    // Settings says it under its row.
    await page.evaluate(() => {
      location.hash = "/settings/engines";
    });
    await page.getByRole("button", { name: "Esporta i log" }).click();
    await expect(page.locator(".px-settings, main").getByText(reason).first()).toBeVisible();

    // Nothing was written, and the app log records no export.
    expect(existsSync(join(locked, "exported.zip"))).toBe(false);
    const log = join(userData, "workspace", "logs", "app.log");
    await expect.poll(() => existsSync(log) && readFileSync(log, "utf8").includes('"event":"app.start"')).toBe(true);
    expect(readFileSync(log, "utf8")).not.toContain('"event":"logs.export"');
  } finally {
    await app.close();
    chmodSync(locked, 0o700);
    removeTestFolder(userData);
  }
});
