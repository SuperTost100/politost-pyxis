import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis, setUp } from "./app-under-test";
import { quitPyxis } from "./app-exit";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { saveShot } from "./shots";

const WORDS = Array.from({ length: 200 }, (_, index) => `parola${index + 1}`);
const RESTARTED = "Il motore interno si è riavviato";

async function launch(name: string, env: Record<string, string | undefined> = {}, { leaveAsk = true } = {}) {
  const userData = mkdtempSync(join(tmpdir(), `pyxis-${name}-`));
  // No signed-in AI command-line tools from the machine running the test: their notice would cover the page.
  const app = await launchPyxis({ userData, env: { HOME: userData, ...env } });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    // A signed-in tool opens its notice over the page, which then takes no click.
    if (leaveAsk) await fromChiediToExams(page);
    return { app, page, userData };
  });
}

const go = (page: Page, hash: string) =>
  page.evaluate((path) => {
    location.hash = path;
  }, hash);

/** Ends core as a crash does: no message, no time to save or to stop what it started. */
async function crashCore(app: ElectronApplication) {
  await app.evaluate(({ app }) => {
    const core = app.getAppMetrics().find((metric) => metric.name === "pyxis-core");
    process.kill(core!.pid, "SIGKILL");
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const lastReply = (page: Page) => page.locator(".px-msg-text").last();

test("the text of an answer survives a crash of core, in the same chat, with one notice and Continua (#666)", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await launch("crash-reply", {
    PYXIS_E2E_REPLY: WORDS.join(" "),
    PYXIS_E2E_REPLY_DELAY: "12000",
  });
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Conta le parole");
    await box.press("Enter");
    // The recorded engine sends ten words every 300 ms and core keeps the text every 400 ms, so a crash costs at most the
    // last two pieces: with word 60 on screen, word 40 must be there afterwards.
    await expect(lastReply(page)).toContainText(/parola60\b/, { timeout: 30000 });
    const address = page.url();
    expect(address).toMatch(/#\/ask\/.+/);
    await crashCore(app);

    await expect(page.getByText(RESTARTED)).toBeVisible({ timeout: 20000 });
    const more = page.getByRole("button", { name: "Continua", exact: true });
    await expect(more).toBeVisible();
    expect(page.url()).toBe(address);
    await expect(page.locator(".px-msg-bubble", { hasText: "Conta le parole" })).toHaveCount(1);
    await expect(lastReply(page)).toContainText(/parola40\b/);
    await expect(page.getByText(RESTARTED)).toHaveCount(1);
    await expect(box).toHaveText("");
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.waitForTimeout(500); // the colours' transition
      await saveShot(page, `crash-reply-${theme}.png`);
    }

    // A second question of the same chat is cut too, and what was said before it stays.
    await more.click();
    await expect(page.getByRole("button", { name: "Interrompi", exact: true })).toHaveCount(0, { timeout: 40000 });
    await expect(more).toHaveCount(0);
    await box.fill("Ancora");
    await box.press("Enter");
    // The first reply holds these words too: the second one has them once there are two.
    await expect(page.locator(".px-msg-text", { hasText: /parola1 [\s\S]*parola60\b/ })).toHaveCount(2, { timeout: 30000 });
    await crashCore(app);
    await expect(more).toBeVisible({ timeout: 20000 });
    await expect(lastReply(page)).toContainText(/^\s*parola1\b[\s\S]*parola40\b/);
    await expect(page.getByText(RESTARTED)).toHaveCount(1);
    await expect(page.locator(".px-msg-bubble", { hasText: "Conta le parole" })).toHaveCount(1);
    await expect(page.locator(".px-msg-bubble", { hasText: "Ancora" })).toHaveCount(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a crash before the first word leaves the question in its chat, with Riprova (#666)", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch("crash-question", { PYXIS_E2E_REPLY: "Eccola.", PYXIS_E2E_REPLY_DELAY: "15000" });
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è un integrale?");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/ask\/.+/, { timeout: 20000 });
    const address = page.url();
    await crashCore(app);
    await expect(page.locator(".ask-retry").getByRole("button", { name: "Riprova" })).toBeVisible({ timeout: 20000 });
    expect(page.url()).toBe(address);
    await expect(page.locator(".px-msg-bubble", { hasText: "Che cos'è un integrale?" })).toHaveCount(1);
    await expect(page.getByText(RESTARTED)).toHaveCount(1);
    await expect(box).toHaveText("");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the tools core started end with it when it crashes: a sign-in and an answer (#667)", async () => {
  test.skip(process.platform === "win32", "the stand-in is a shell script, and Windows keeps its own way of stopping tools");
  test.setTimeout(120000);
  const bin = mkdtempSync(join(tmpdir(), "pyxis-crash-bin-"));
  const claude = join(bin, "claude");
  // Signed in to Claude. A sign-in and an answer never end, and each has a process of its own under it.
  const work = (name: string) => `sleep 600 & echo "$! $$" > '${join(bin, `${name}.new`)}'; mv '${join(bin, `${name}.new`)}' '${join(bin, name)}'; wait`;
  writeFileSync(
    claude,
    `#!/bin/sh
case "$1 $2" in
  --version*) echo "2.1.332";;
  "auth login") ${work("login")};;
  auth*) echo '{"loggedIn":true,"authMethod":"claude.ai"}';;
  *) ${work("answer")};;
esac
`,
  );
  chmodSync(claude, 0o755);
  const missing = join(bin, "not-installed");
  const { app, page, userData } = await launch("crash-tools", {
    HOME: bin,
    PATH: "/usr/bin:/bin",
    CLI_FUNNEL_NO_SHELL_PATH: "1",
    CLI_FUNNEL_CLAUDE_BIN: claude,
    CLI_FUNNEL_CODEX_BIN: missing,
    CLI_FUNNEL_AGY_BIN: missing,
  }, { leaveAsk: false });
  const pids = (name: string) => readFileSync(join(bin, name), "utf8").trim().split(" ").map(Number);
  const started: number[] = [];
  try {
    await page.evaluate(async () => {
      await window.pyxis.invoke("engines.acknowledge", { providers: ["claude"] });
      await window.pyxis.invoke("engines.setFeature", { feature: "default", provider: "claude", model: "claude-sonnet-5-5" });
      void window.pyxis.invoke("engines.login", { provider: "claude" }).catch(() => undefined);
      void window.pyxis.invoke("chats.ask", { text: "Ciao" }).catch(() => undefined);
    });
    await expect.poll(() => ["login", "answer"].filter((name) => existsSync(join(bin, name))), { timeout: 30000 }).toEqual(["login", "answer"]);
    started.push(...pids("login"), ...pids("answer"));
    expect(started.filter(alive)).toHaveLength(4);
    await crashCore(app);
    await expect.poll(() => started.filter(alive), { timeout: 10000 }).toEqual([]);
    // The new core works, and its own tools are not touched.
    await expect.poll(() => page.evaluate(() => window.pyxis.invoke("chats.list", {}).then(() => true)), { timeout: 20000 }).toBe(true);
    // Nothing of the crashed core holds the quit.
    await quitPyxis(app);
  } finally {
    for (const pid of started.filter(alive)) process.kill(pid, "SIGKILL");
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a page opened while a backup copy is written waits for it and never says the engine restarted (#669)", async () => {
  test.setTimeout(120000);
  const hold = join(mkdtempSync(join(tmpdir(), "pyxis-backup-hold-")), "hold");
  const saved = join(hold, "..", "copia.zip");
  const { app, page, userData } = await launch("backup-pause", { PYXIS_E2E_BACKUP_HOLD: hold, PYXIS_E2E_SAVE: saved });
  try {
    for (const [round, path] of ["/exams", "/flashcards", "/maps"].entries()) {
      writeFileSync(hold, "");
      await go(page, "/settings/data");
      await page.getByRole("button", { name: "Salva una copia in un file…", exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ app }) => app.getAppMetrics().some((metric) => metric.name === "pyxis-core")), { timeout: 15000 })
        .toBe(false);
      await go(page, path);
      // A write asked for meanwhile waits too, and runs once.
      const wrote = page.evaluate((name) => window.pyxis.invoke("subjects.add", { name }).then(() => "ok", (err: { code?: string }) => err.code), `Materia ${round}`);
      const working = page.getByText("Sto salvando una copia dei tuoi dati.", { exact: false });
      await expect(working).toBeVisible();
      // It opens beside the page's title, not over it.
      const title = (await page.getByRole("heading", { level: 1 }).first().boundingBox())!;
      const notice = (await page.locator(".core-notice").boundingBox())!;
      const words = await page.getByRole("heading", { level: 1 }).first().evaluate((heading) => {
        const range = document.createRange();
        range.selectNodeContents(heading);
        return range.getBoundingClientRect().right;
      });
      expect(notice.x >= words || notice.y >= title.y + title.height).toBe(true);
      if (round === 0)
        for (const theme of ["dark", "light"] as const) {
          await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          await page.waitForTimeout(500); // the colours' transition
          await saveShot(page, `backup-pause-${theme}.png`);
        }
      rmSync(hold);
      expect(await wrote).toBe("ok");
      await expect(working).toHaveCount(0, { timeout: 20000 });
      await expect(page.getByText(RESTARTED)).toHaveCount(0);
      await expect(page.locator(".px-notice.is-danger")).toHaveCount(0);
      expect(existsSync(saved)).toBe(true);
    }
    const subjects = (await page.evaluate(() => window.pyxis.invoke("subjects.list", {}))) as Array<{ name: string }>;
    expect(subjects.map((subject) => subject.name).sort()).toEqual(["Materia 0", "Materia 1", "Materia 2"]);
  } finally {
    rmSync(hold, { force: true });
    await app.close();
    removeTestFolder(userData);
    rmSync(join(hold, ".."), { recursive: true, force: true });
  }
});

test("an answer cut by a backup copy stays in its chat with Continua (#669)", async () => {
  test.setTimeout(90000);
  const folder = mkdtempSync(join(tmpdir(), "pyxis-backup-reply-"));
  const { app, page, userData } = await launch("backup-reply", {
    PYXIS_E2E_REPLY: WORDS.join(" "),
    PYXIS_E2E_REPLY_DELAY: "12000",
    PYXIS_E2E_SAVE: join(folder, "copia.zip"),
  });
  try {
    await go(page, "/ask");
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Conta le parole");
    await box.press("Enter");
    await expect(lastReply(page)).toContainText(/parola40\b/, { timeout: 30000 });
    const address = page.url();
    await page.evaluate(() => window.pyxis.backupWorkspace());
    await expect(page.getByRole("button", { name: "Continua", exact: true })).toBeVisible({ timeout: 20000 });
    expect(page.url()).toBe(address);
    await expect(lastReply(page)).toContainText(/parola40\b/);
    await expect(page.getByText(RESTARTED)).toHaveCount(0);
    await expect(box).toHaveText("");
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(folder, { recursive: true, force: true });
  }
});
