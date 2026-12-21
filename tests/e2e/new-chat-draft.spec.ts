import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis, setUp } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

/** Drops the files on the Chiedi page as Finder does: real files, through the page's own drop handler. */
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
    document.querySelector(".ask-page")!.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
  });
}

test("a new chat asked for over an unsent draft starts empty, and Back finds the draft with its files", async () => {
  test.setTimeout(90000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-new-chat-draft-"));
  const one = join(dir, "uno.txt");
  const two = join(dir, "due.txt");
  writeFileSync(one, "Il primo appunto.");
  writeFileSync(two, "Il secondo appunto.");
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-chat-draft-data-"));
  const app = await launchPyxis({ userData });
  const { page } = await setUp(app, userData, async () => {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    return { page };
  });
  try {
    const newChat = page.getByRole("navigation", { name: "Sezioni" }).getByRole("link", { name: "Nuova chat" });
    const box = page.getByRole("textbox", { name: "Messaggio" });
    const chips = page.locator(".ask-attachments");
    await newChat.click();
    await expect(page).toHaveURL(/#\/ask$/);
    await drop(page, [one, two]);
    await expect(chips.getByText("uno.txt")).toBeVisible();
    await expect(chips.getByText("due.txt")).toBeVisible();
    await box.fill("Spiegami questi appunti");

    // The draft follows the student to another page and back to the new chat, as before.
    await toLibrary(page);
    await newChat.click();
    await expect(chips.getByText("uno.txt")).toBeVisible();
    await expect(box).toHaveText("Spiegami questi appunti");

    // Another new chat over it starts empty.
    await newChat.click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("");
    await expect(chips).toHaveCount(0);
    // Back is where the draft was left: its text and its two files.
    await page.goBack();
    await expect(box).toHaveText("Spiegami questi appunti");
    await expect(chips.getByText("uno.txt")).toBeVisible();
    await expect(chips.getByText("due.txt")).toBeVisible();
    // Forward is the empty one again.
    await page.goForward();
    await expect(box).toHaveText("");
    await expect(chips).toHaveCount(0);
    // An empty new chat asked for again takes its own place, as a section's row does.
    const entries = await page.evaluate(() => history.length);
    await newChat.click();
    expect(await page.evaluate(() => history.length)).toBe(entries);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
