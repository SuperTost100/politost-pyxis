import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { quitPyxis } from "./app-exit";
import { launchPyxis, setUp } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { clickSettled } from "./settled";

async function launch(extra: Record<string, string | undefined> = {}) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-ask-remount-"));
  const env: Record<string, string | undefined> = {
    // No signed-in AI command-line tools from the machine running the test: their notice would cover the page.
    HOME: userData,
    PYXIS_E2E_REPLY: "Ecco la risposta.\n<followups>\nUn esempio?\n</followups>",
    PYXIS_E2E_REPLY_DELAY: "8000",
    ...extra,
  };
  const app = await launchPyxis({ userData, env });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    return { app, page, userData };
  });
}

function seedSubjects(userData: string, names: string[]) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
  const now = Date.now();
  for (const [index, name] of names.entries()) {
    db.prepare(`INSERT INTO subjects(id, name, created_at) VALUES(?, ?, ?)`).run(`sub-${index + 1}`, name, now + index);
  }
  db.close();
}

const go = (page: Page, hash: string) =>
  page.evaluate((path) => {
    location.hash = path;
  }, hash);

const messages = (page: Page, chatId: string) =>
  page.evaluate(
    async (id) =>
      ((await window.pyxis.invoke("chats.read", { chatId: id })) as { messages: unknown[] }).messages.length,
    chatId,
  );

test("a reply sent before leaving Ask does not pull the student back to it", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch();
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è un integrale?");
    await box.press("Enter");
    await expect(page.getByText("Sto pensando…")).toBeVisible();
    await go(page, "/exams");
    await expect(page).toHaveURL(/#\/exams$/);

    // The reply is saved while the student is elsewhere, and the page stays where they went.
    const chats = () =>
      page.evaluate(async () => (await window.pyxis.invoke("chats.list", {})) as Array<{ id: string }>);
    await expect.poll(async () => (await chats()).length, { timeout: 20000 }).toBe(1);
    const [chat] = await chats();
    await expect.poll(() => messages(page, chat!.id), { timeout: 20000 }).toBe(2);
    // A wrong jump back to the chat would come right after the reply is saved; give it a fixed moment to show.
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(/#\/exams$/);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("coming back while a reply is written shows it running, and core refuses a second turn into it", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await launch();
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Prima domanda");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask\/.+/, { timeout: 20000 });
    await expect(page.getByText("Un esempio?")).toBeVisible({ timeout: 20000 });
    const chatId = await page.evaluate(() => location.hash.split("/").at(-1)!);

    await box.fill("Seconda domanda");
    await box.press("Enter");
    const stop = page.getByRole("button", { name: "Interrompi", exact: true });
    await expect(stop).toBeVisible();
    await go(page, "/exams");
    await expect(page).toHaveURL(/#\/exams$/);
    await go(page, `/ask/${chatId}`);

    // The question and the reply in progress are back, with Stop instead of an idle Send. Core stored the question
    // before the reply, so the chat read again holds it: it shows once.
    await expect.poll(() => messages(page, chatId)).toBe(3);
    await go(page, "/exams");
    await go(page, `/ask/${chatId}`);
    await expect(page.locator(".px-msg-bubble", { hasText: "Seconda domanda" })).toHaveCount(1);
    await expect(page.locator(".px-msg-bubble", { hasText: "Prima domanda" })).toBeVisible();
    // A duplicate would appear once the read chat merges with the running reply; nothing signals that it did not.
    await page.waitForTimeout(500);
    await expect(page.locator(".px-msg-bubble", { hasText: "Seconda domanda" })).toHaveCount(1);
    await expect(stop).toBeVisible();
    await expect(page.getByRole("button", { name: "Invia", exact: true })).toHaveCount(0);

    const refused = await page.evaluate(
      (id) =>
        window.pyxis.invoke("chats.ask", { chatId: id, text: "Terza domanda" }).then(
          () => null,
          (err: { code?: string; messageKey?: string }) => ({ code: err.code, messageKey: err.messageKey }),
        ),
      chatId,
    );
    expect(refused).toEqual({ code: "chat-busy", messageKey: "errors.chatBusy" });

    await expect.poll(() => messages(page, chatId), { timeout: 20000 }).toBe(4);
    await expect(stop).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Invia", exact: true })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#/ask/${chatId}$`));
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a question sent again after Stop shows once while its reply is written", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await launch();
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Prima domanda");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask\/.+/, { timeout: 20000 });
    await expect(page.getByText("Un esempio?")).toBeVisible({ timeout: 20000 });
    const chatId = await page.evaluate(() => location.hash.split("/").at(-1)!);

    // Stopped before any text of the reply, the question is taken back: the composer gets it and the chat holds no copy.
    await box.fill("Seconda domanda");
    await box.press("Enter");
    const stop = page.getByRole("button", { name: "Interrompi", exact: true });
    await expect.poll(() => messages(page, chatId)).toBe(3);
    await stop.click();
    await expect(stop).toHaveCount(0);
    await expect(box).toHaveText("Seconda domanda");
    const bubbles = page.locator(".px-msg-bubble", { hasText: "Seconda domanda" });
    await expect(bubbles).toHaveCount(0);
    expect(await messages(page, chatId)).toBe(2);

    // Sent again, the question is stored once, and the page shows it once while its reply is written.
    await box.press("Enter");
    await expect(stop).toBeVisible();
    // While the reply is written, a second copy of the question must not show up. Its absence has no signal to wait for.
    await page.waitForTimeout(1000);
    await expect(bubbles).toHaveCount(1);
    expect(await messages(page, chatId)).toBe(3);
    await expect.poll(() => messages(page, chatId), { timeout: 20000 }).toBe(4);
    await expect(bubbles).toHaveCount(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a first question's chat opened from the list while its reply is written shows that reply", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await launch();
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è un integrale?");
    await box.press("Enter");
    await expect(page.getByText("Sto pensando…")).toBeVisible();
    // Core created the chat with the question, so the list already holds it: the student opens it there.
    const chats = () =>
      page.evaluate(async () => (await window.pyxis.invoke("chats.list", {})) as Array<{ id: string }>);
    await expect.poll(async () => (await chats()).length).toBe(1);
    const [chat] = await chats();
    await go(page, `/ask/${chat!.id}`);
    await expect(page).toHaveURL(new RegExp(`#/ask/${chat!.id}$`));
    await expect(page.locator(".px-msg-bubble", { hasText: "Che cos'è un integrale?" })).toHaveCount(1);
    await expect(page.getByText("Sto pensando…").or(page.getByText("Ecco la risposta."))).toBeVisible();
    await expect(page.getByRole("button", { name: "Interrompi", exact: true })).toBeVisible();
    await expect(page.getByText("Un esempio?")).toBeVisible({ timeout: 20000 });
    await expect(page.locator(".px-msg-bubble", { hasText: "Che cos'è un integrale?" })).toHaveCount(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a new chat gets its page and sidebar entry at send, and Nuova chat opens an empty page while the answer runs", async () => {
  test.setTimeout(120_000);
  const { app, page, userData } = await launch({ PYXIS_E2E_REPLY_DELAY: "6000" });
  try {
    seedSubjects(userData, ["Fisica", "Analisi"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await go(page, "/ask");
    await page.reload();

    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è un integrale?");
    await box.press("Enter");

    // While the first answer is still running, the page moves to /ask/<id> and the chat appears in Chat recenti.
    const stop = page.getByRole("button", { name: "Interrompi", exact: true });
    await expect(stop).toBeVisible();
    await expect(page).toHaveURL(/#\/ask\/.+/);
    const chatId = await page.evaluate(() => location.hash.split("/").at(-1)!);
    await expect(page.getByText("Sto pensando…")).toBeVisible();
    await expect(page.locator(".px-msg-bubble", { hasText: "Che cos'è un integrale?" })).toHaveCount(1);

    const recent = page.getByRole("list", { name: "Chat" });
    const entry = recent.getByRole("link", { name: /Che cos'è un integrale\?/ });
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute("aria-current", "page");
    const newChat = page.getByRole("link", { name: "Nuova chat" });
    await expect(newChat).not.toHaveAttribute("aria-current", "page");

    // The running chat's subject chip is disabled while its answer runs.
    const chip = page.locator(".ask-bar button.ask-subject-chip");
    await expect(chip).toBeVisible();
    await expect(chip).toBeDisabled();

    // Pressing Nuova chat while the first answer runs opens an empty new chat page.
    await newChat.click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(newChat).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^(Buongiorno|Buon pomeriggio|Buonasera)/);
    await expect(stop).toHaveCount(0);
    await expect(page.getByText("Sto pensando…")).toHaveCount(0);

    // On that empty page the student can type and change the subject chip, while Send stays disabled until the first answer ends.
    const send = page.getByRole("button", { name: "Invia", exact: true });
    await expect(send).toBeVisible();
    await expect(send).toBeDisabled();
    // The composer says why Send waits, in a line beside it and in the button's tooltip.
    const why = page.locator(".px-composer-wait");
    await expect(why).toHaveText("Un'altra chat sta rispondendo");
    await expect(why).toHaveAttribute("role", "status");
    await expect(send).toHaveAttribute("title", "Un'altra chat sta rispondendo: potrai inviare quando ha finito.");
    await box.fill("Domanda sulla seconda chat");
    await expect(box).toHaveText("Domanda sulla seconda chat");
    await expect(chip).toBeEnabled();
    await chip.click();
    await clickSettled(page, page.getByRole("menuitemradio", { name: "Analisi" }));
    await expect(chip).toContainText("Analisi");
    // Pressing Enter while the first answer is still running does not send.
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask$/);

    // Once the first answer finishes, Send unlocks on the empty page and keeps the draft and subject.
    await expect.poll(() => messages(page, chatId), { timeout: 20_000 }).toBe(2);
    await expect(send).toBeEnabled();
    await expect(why).toHaveCount(0);
    await expect(send).not.toHaveAttribute("title");
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("Domanda sulla seconda chat");
    await expect(chip).toContainText("Analisi");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("stopping or failing a new chat's first turn restores the question and leaves no orphan route", async () => {
  test.setTimeout(120_000);
  // First: Stop before any answer text arrives.
  const stopped = await launch({ PYXIS_E2E_REPLY_DELAY: "6000" });
  try {
    seedSubjects(stopped.userData, ["Fisica", "Analisi"]);
    await stopped.page.setViewportSize({ width: 1280, height: 800 });
    await go(stopped.page, "/ask");
    await stopped.page.reload();

    const chip = stopped.page.locator(".ask-bar button.ask-subject-chip");
    await chip.click();
    await clickSettled(stopped.page, stopped.page.getByRole("menuitemradio", { name: "Fisica" }));
    const box = stopped.page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Domanda da fermare");
    await box.press("Enter");

    await expect(stopped.page).toHaveURL(/#\/ask\/.+/);
    const stop = stopped.page.getByRole("button", { name: "Interrompi", exact: true });
    await expect(stop).toBeVisible();
    await stop.click();

    await expect(stopped.page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("Domanda da fermare");
    await expect(chip).toContainText("Fisica");
    await expect(stopped.page.getByRole("list", { name: "Chat" })).toHaveCount(0);
    expect(
      await stopped.page.evaluate(() => window.pyxis.invoke("chats.list", {})),
    ).toEqual([]);
  } finally {
    await stopped.app.close();
    removeTestFolder(stopped.userData);
  }

  // Second: failure before any answer text arrives (no engine configured, empty HOME).
  const failed = await launch({ PYXIS_E2E_REPLY: undefined, PYXIS_E2E_REPLY_DELAY: undefined });
  try {
    await failed.page.setViewportSize({ width: 1280, height: 800 });
    await go(failed.page, "/ask");
    await failed.page.reload();

    const box = failed.page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Domanda che fallisce");
    await box.press("Enter");

    await expect(failed.page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("Domanda che fallisce");
    await expect(failed.page.locator(".px-notice")).toBeVisible({ timeout: 20_000 });
    expect(
      await failed.page.evaluate(() => window.pyxis.invoke("chats.list", {})),
    ).toEqual([]);
  } finally {
    await failed.app.close();
    removeTestFolder(failed.userData);
  }
});

/** A file whose creation makes the recorded engine fail the turn (`@@fail <path>`), so a test decides when. */
function failHold() {
  const folder = mkdtempSync(join(tmpdir(), "pyxis-fail-hold-"));
  const path = join(folder, "fail");
  return { reply: `@@fail ${path}`, release: () => writeFileSync(path, ""), done: () => removeTestFolder(folder) };
}

test("a first turn that fails after the new chat opened brings back the question, what was typed meanwhile, the subject and the error", async () => {
  test.setTimeout(120_000);
  const hold = failHold();
  const { app, page, userData } = await launch({ PYXIS_E2E_REPLY: hold.reply });
  try {
    seedSubjects(userData, ["Fisica", "Analisi"]);
    await go(page, "/ask");
    await page.reload();
    const chip = page.locator(".ask-bar button.ask-subject-chip");
    await chip.click();
    await clickSettled(page, page.getByRole("menuitemradio", { name: "Fisica" }));
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Domanda che fallisce");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask\/.+/);
    // The next question is typed while the first is answered, and only then does the first fail.
    await box.fill("E poi la seconda");
    await expect.poll(() => page.evaluate(() => sessionStorage.length)).toBeGreaterThan(0);
    hold.release();
    await expect(page).toHaveURL(/#\/ask$/, { timeout: 20_000 });
    await expect(box).toHaveText("Domanda che fallisce\n\nE poi la seconda");
    await expect(chip).toContainText("Fisica");
    await expect(page.locator(".px-notice")).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
    hold.done();
  }
});

test("a first turn that fails after the student opened a new chat's page shows what was typed in the chat with the question", async () => {
  test.setTimeout(120_000);
  const hold = failHold();
  const { app, page, userData } = await launch({ PYXIS_E2E_REPLY: hold.reply });
  try {
    await go(page, "/ask");
    await page.reload();
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Domanda che fallisce");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask\/.+/);
    await box.fill("E poi la seconda");
    // The student opens Nuova chat's empty page while the first answer is still written, then it fails.
    await go(page, "/ask");
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("");
    hold.release();
    await expect(page.locator(".px-notice")).toBeVisible({ timeout: 20_000 });
    await expect(box).toHaveText("Domanda che fallisce\n\nE poi la seconda");
    // What is on screen is what is kept: an edit now keeps both.
    await box.press("End");
    await box.pressSequentially("!");
    await expect.poll(() => page.evaluate(() => Object.values(sessionStorage).join("|"))).toContain("E poi la seconda!");
  } finally {
    await app.close();
    removeTestFolder(userData);
    hold.done();
  }
});

test("a first turn that fails while another page loads still shows its error on the new chat's page", async () => {
  test.setTimeout(120_000);
  const hold = failHold();
  const { app, page, userData } = await launch({ PYXIS_E2E_REPLY: hold.reply });
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Domanda che fallisce");
    // Mappe's page is held while it loads, so the question event finds a navigation under way and the page stays.
    await app.evaluate(({ session }) => {
      const hold = process as unknown as { releaseMaps?: () => void };
      const waiting: Array<() => void> = [];
      hold.releaseMaps = () => {
        for (const go of waiting.splice(0)) go();
      };
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (/\/assets\/MapsHome-[^/]+\.js$/.test(details.url)) waiting.push(() => callback({}));
        else callback({});
      });
    });
    await go(page, "/maps");
    await box.press("Enter");
    // Core stores the question, then the turn fails and core deletes the chat it made.
    const chats = () => page.evaluate(async () => ((await window.pyxis.invoke("chats.list", {})) as unknown[]).length);
    await expect.poll(chats, { timeout: 20_000 }).toBe(1);
    hold.release();
    await expect.poll(chats, { timeout: 20_000 }).toBe(0);
    await expect(page.getByRole("button", { name: "Interrompi", exact: true })).toHaveCount(0);
    // The student comes back from the page that never finished loading: Chiedi is still the new chat's page.
    await go(page, "/ask");
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(box).toHaveText("Domanda che fallisce");
    await expect(page.locator(".px-notice")).toBeVisible();
    await app.evaluate(() => (process as unknown as { releaseMaps?: () => void }).releaseMaps?.());
  } finally {
    await app.close();
    removeTestFolder(userData);
    hold.done();
  }
});

test("a first turn that fails as the new chat's page is drawn ends on the new chat's page with the error, on a slow computer", async () => {
  test.setTimeout(180_000);
  const { app, page, userData } = await launch({ PYXIS_E2E_REPLY: "@@fail", PYXIS_E2E_REPLY_DELAY: "0" });
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    const cdp = await page.context().newCDPSession(page);
    for (let round = 0; round < 3; round += 1) {
      await box.fill(`Domanda che fallisce ${round + 1}`);
      // The window draws slowly, so the failure can arrive while the move to the new chat is still being drawn.
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 12 });
      await box.press("Enter");
      await expect(page.getByRole("button", { name: "Interrompi", exact: true })).toHaveCount(0, { timeout: 60_000 });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await expect(page).toHaveURL(/#\/ask$/);
      await expect(box).toHaveText(`Domanda che fallisce ${round + 1}`);
      await expect(page.locator(".px-notice")).toBeVisible();
      await page.locator(".px-notice").getByRole("button", { name: /Chiudi/ }).first().click().catch(() => undefined);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a page the student opened before the first question is stored wins over the new chat's address", async () => {
  test.setTimeout(120_000);
  const { app, page, userData } = await launch();
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è un integrale?");
    // Mappe's page is held while it loads, so Chiedi stays on screen with that navigation under way.
    await app.evaluate(({ session }) => {
      const hold = process as unknown as { releaseMaps?: () => void };
      const waiting: Array<() => void> = [];
      let released = false;
      hold.releaseMaps = () => {
        released = true;
        for (const go of waiting.splice(0)) go();
      };
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (!released && /\/assets\/MapsHome-[^/]+\.js$/.test(details.url)) waiting.push(() => callback({}));
        else callback({});
      });
    });
    const release = () => app.evaluate(() => (process as unknown as { releaseMaps?: () => void }).releaseMaps?.());
    await go(page, "/maps");
    await box.press("Enter");
    // Core stores the question and names the new chat while Mappe is still loading.
    const chats = () =>
      page.evaluate(async () => (await window.pyxis.invoke("chats.list", {})) as Array<{ id: string }>);
    await expect.poll(async () => (await chats()).length, { timeout: 20000 }).toBe(1);
    // The window takes the question event a moment later; give it that moment before Mappe finishes loading.
    await page.waitForTimeout(500);
    await release();
    await expect(page.getByRole("heading", { level: 1, name: "Mappe" })).toBeVisible();
    await expect(page).toHaveURL(/#\/maps$/);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("quitting while a reply is written keeps what had arrived, with Continue at the next start", async () => {
  test.setTimeout(120000);
  const words = Array.from({ length: 40 }, (_, i) => `parola${i + 1}`).join(" ");
  const { app, page, userData } = await launch({ PYXIS_E2E_REPLY: words, PYXIS_E2E_REPLY_DELAY: "12000" });
  let again: Awaited<ReturnType<typeof launchPyxis>> | undefined;
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Una domanda lunga");
    await box.press("Enter");
    await expect(page.getByText(/parola1 .*parola10\b/)).toBeVisible({ timeout: 20000 });
    const chatId = await page.evaluate(() => location.hash.split("/").at(-1)!);
    await quitPyxis(app);

    again = await launchPyxis({ userData, env: { HOME: userData } });
    const next = await again.firstWindow();
    await go(next, `/ask/${chatId}`);
    await expect(next.locator(".px-msg-bubble", { hasText: "Una domanda lunga" })).toHaveCount(1);
    await expect(next.getByText(/^parola1 .*parola10\b/)).toBeVisible();
    await expect(next.getByText("parola40")).toHaveCount(0);
    await expect(next.getByRole("button", { name: "Continua" })).toBeVisible();
  } finally {
    await app.close().catch(() => undefined);
    await again?.close();
    removeTestFolder(userData);
  }
});
