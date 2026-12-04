import { expect, test } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";

function seedOlderChat(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), {
    timeout: 10000,
  });
  const now = Date.now();
  db.exec(`
    INSERT INTO chats(id,title,created_at,updated_at) VALUES('chat-copy','Seconda legge di Newton',${now - 10_000},${now});
    INSERT INTO messages(id,chat_id,role,body,created_at) VALUES
      ('m-u1','chat-copy','user','Quanto vale $F = ma$?',${now - 4000}),
      ('m-a1','chat-copy','assistant','La forza è il prodotto di massa e accelerazione.',${now - 3000}),
      ('m-u2','chat-copy','user','Fammi un esempio con $m = 2$ kg.',${now - 2000}),
      ('m-a2','chat-copy','assistant','Con $a = 3\\text{ m/s}^2$ ottieni $6\\text{ N}$.',${now - 1000});
  `);
  db.close();
}

test("student messages offer Copy on hover and keyboard focus, for older messages and new ones", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-chat-user-copy-"));
  const app = await launchPyxis({
    userData,
    env: {
      HOME: userData,
      PYXIS_E2E_REPLY: "Ecco il secondo esempio.",
    },
  });
  const { page } = await setUp(app, userData, async () => {
    const first = await app.firstWindow();
    await first.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(first);
    return { page: first };
  });
  try {
    seedOlderChat(userData);
    await page.evaluate(() => {
      location.hash = "/ask/chat-copy";
    });
    await page.reload();

    const userMessages = page.locator(".px-msg-user");
    await expect(userMessages).toHaveCount(2);

    // Hovering an older user message shows its Copy button and copies its raw text.
    const firstUser = userMessages.nth(0);
    const firstCopy = firstUser.getByRole("button", { name: "Copia", exact: true });
    await expect(firstCopy).toHaveCount(1);
    // The reveal acts on the row of actions, which the button's own opacity does not show.
    const firstActions = firstUser.locator(".px-msg-user-actions");
    await page.mouse.move(0, 0);
    await expect(firstActions).toHaveCSS("opacity", "0");
    await firstUser.hover();
    await expect(firstActions).toHaveCSS("opacity", "1");
    await firstCopy.click();
    await expect(firstUser.getByRole("button", { name: "Copiato", exact: true })).toBeVisible();
    await expect(firstUser.getByRole("status")).toHaveText("Copiato");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Quanto vale $F = ma$?");

    // Keyboard focus reaches the second older user message's Copy button, reveals it and copies on Enter.
    const secondUser = userMessages.nth(1);
    const secondCopy = secondUser.getByRole("button", { name: "Copia", exact: true });
    const secondActions = secondUser.locator(".px-msg-user-actions");
    await expect(secondActions).toHaveCSS("opacity", "0");
    await secondCopy.focus();
    await expect(secondCopy).toBeFocused();
    await expect(secondActions).toHaveCSS("opacity", "1");
    await page.keyboard.press("Enter");
    await expect(secondUser.getByRole("button", { name: "Copiato", exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Fammi un esempio con $m = 2$ kg.");

    // A newly sent question in the same chat also carries a working Copy button.
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("E con la forza d'attrito?");
    await box.press("Enter");
    await expect(page.getByText("Ecco il secondo esempio.")).toBeVisible({ timeout: 20_000 });
    await expect(userMessages).toHaveCount(3);
    const thirdUser = userMessages.nth(2);
    const thirdCopy = thirdUser.getByRole("button", { name: "Copia", exact: true });
    await thirdUser.hover();
    await thirdCopy.click();
    await expect(thirdUser.getByRole("status")).toHaveText("Copiato");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("E con la forza d'attrito?");

    await expectNoAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
