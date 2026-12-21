import { expect, test } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis, setUp } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { clickSettled } from "./settled";

async function launch(extra: Record<string, string> = {}) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-ask-drafts-"));
  const app = await launchPyxis({ userData, env: extra });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    return { app, page, userData };
  });
}

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("R14-3 a suggestion sends only its own text and leaves the draft and photos in the composer", async () => {
  test.setTimeout(90000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-ask-files-"));
  const note = join(dir, "appunti.txt");
  writeFileSync(note, "La forza è massa per accelerazione.");
  const { app, page, userData } = await launch({
    PYXIS_E2E_REPLY: "Ecco.\n<followups>\nPerché?\nEsempio?\nAltro?\n</followups>",
    PYXIS_E2E_FILE: note,
  });
  try {
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Prima domanda");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask\/.+/);
    const chat = () =>
      page.evaluate(
        () =>
          window.pyxis.invoke("chats.read", {
            chatId: location.hash.split("/").at(-1)!,
          }) as Promise<{
            messages: Array<{ role: string }>;
            held: Array<{ id: string }>;
          }>,
      );
    const chip = page.getByRole("button", { name: "Perché?" });
    await expect(chip).toBeVisible();

    await page.getByRole("button", { name: "Aggiungi un file o una formula" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Allega file o immagine" }));
    await expect(page.getByText("appunti.txt")).toBeVisible();
    await box.fill("Bozza da tenere");

    await chip.click();
    await expect.poll(async () => (await chat()).messages.length).toBe(4);
    // The note stayed pending, so the chip's turn did not carry it.
    expect((await chat()).held).toEqual([]);
    await expect(box).toHaveText("Bozza da tenere");
    await expect(page.getByText("appunti.txt")).toBeVisible();
    expect(
      await page.evaluate(() =>
        sessionStorage.getItem(`pyxis-draft:${location.hash.split("/").at(-1)}`),
      ),
    ).toBe("Bozza da tenere");

    // Each chat keeps its own draft and files: a new chat starts empty, and coming back finds them again.
    const here = await page.evaluate(() => location.hash.slice(1));
    await page.getByRole("link", { name: "Nuova chat" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("");
    await expect(page.getByText("appunti.txt")).toHaveCount(0);
    await page.evaluate((path) => {
      location.hash = path;
    }, here);
    await expect(box).toHaveText("Bozza da tenere");
    await expect(page.getByText("appunti.txt")).toBeVisible();

    // Remove is a real control with the file's name.
    await page.getByRole("button", { name: /appunti\.txt/ }).click();
    await expect(page.getByText("appunti.txt")).toHaveCount(0);

    // A normal send still carries the draft and the file, then clears both.
    await page.getByRole("button", { name: "Aggiungi un file o una formula" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Allega file o immagine" }));
    await expect(page.getByText("appunti.txt")).toBeVisible();
    await box.press("Enter");
    // The note is the turn's own source, so the reply is stored even though the fixture reply cites nothing.
    await expect.poll(async () => (await chat()).messages.length).toBe(6);
    expect((await chat()).held).toHaveLength(1);
    await expect(box).toHaveText("");
    // The composer is empty; the question it carried lists the file in the thread.
    await expect(page.locator(".ask-attachments")).toHaveCount(0);
    await expect(page.locator(".ask-sent-files").getByText("appunti.txt")).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(dir, { recursive: true, force: true });
  }
});

const KEYS = ["pyxis-draft", "pyxis-board", "pyxis-board-png", "pyxis-board-file"];

async function seed(page: import("@playwright/test").Page) {
  await page.evaluate(
    ({ png, keys }) => {
      for (const key of keys) sessionStorage.setItem(key, key === "pyxis-board-png" ? png : "x");
      (window as unknown as { marker: number }).marker = 1;
    },
    { png: PNG, keys: KEYS },
  );
}
async function cleared(page: import("@playwright/test").Page) {
  await expect
    .poll(
      () =>
        page
          .evaluate(
            (keys) => ({
              reloaded: (window as unknown as { marker?: number }).marker === undefined,
              left: keys.filter((key) => sessionStorage.getItem(key) !== null),
            }),
            KEYS,
          )
          .catch(() => null),
      { timeout: 20000 },
    )
    .toEqual({ reloaded: true, left: [] });
}

test("R14-4 deleting all data and restoring a backup clear the session before the reload", async () => {
  test.setTimeout(120000);
  const out = mkdtempSync(join(tmpdir(), "pyxis-ask-backup-"));
  const zip = join(out, "backup.zip");
  const { app, page, userData } = await launch({
    PYXIS_E2E_SAVE: zip,
    PYXIS_E2E_ZIP: zip,
  });
  try {
    await page.evaluate(() => {
      location.hash = "/settings/data";
    });
    await page.getByRole("button", { name: "Salva una copia in un file…", exact: true }).click();
    await expect(page.getByText("La copia è pronta.")).toBeVisible();

    await seed(page);
    await page.getByRole("button", { name: "Ripristina da un file…", exact: true }).click();
    await page.getByRole("button", { name: /^Sostituisci/ }).click();
    await cleared(page);

    await page.evaluate(() => {
      location.hash = "/settings/data";
    });
    await seed(page);
    await page.getByRole("button", { name: "Cancella tutti i dati", exact: true }).click();
    await page.getByRole("button", { name: "Cancella per sempre", exact: true }).click();
    await cleared(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(out, { recursive: true, force: true });
  }
});

test("a paste longer than a message can hold says so instead of vanishing", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Riassumi:");
    // A chapter pasted into a short draft: the field keeps the draft and the composer says why the paste is missing.
    await box.evaluate((field) => {
      const data = new DataTransfer();
      data.setData("text/plain", "parola ".repeat(4000));
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(box).toHaveText("Riassumi:");
    await expect(page.getByRole("status").filter({ hasText: "troppo lungo" })).toBeVisible();
    // The next edit the field takes clears the notice.
    await box.press("End");
    await box.pressSequentially(" il capitolo");
    await expect(page.getByRole("status").filter({ hasText: "troppo lungo" })).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("with no AI tool connected, sending says so in the shared words and leads to Settings › AI tools", async () => {
  test.setTimeout(90000);
  // No recorded reply: nothing can answer, as on a computer with no AI tool.
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è un limite?");
    await box.press("Enter");
    const notice = page.locator(".ask-dock .px-notice");
    await expect(notice).toContainText("Nessuno strumento AI è collegato, e a Pyxis ne serve uno per farlo.");
    await expect(notice).toHaveClass(/\bis-warning\b/);
    await notice.getByRole("button", { name: "Collega uno strumento" }).click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/settings/engines");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
