import {
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis, setUp } from "./app-under-test";
import { seedPlan, seedSource } from "./seed";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { clickSettled } from "./settled";

const mac = process.platform === "darwin";

async function launch(options: { onboarded: boolean }) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-app-menu-"));
  const env = {
    PYXIS_E2E_RELEASE: JSON.stringify({
      tag_name: "v9.9.9",
      body: "Fixture release.",
      draft: false,
      prerelease: false,
    }),
  };
  const app = await launchPyxis({ userData, env });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    if (options.onboarded) {
      await page.getByRole("button", { name: "Salta" }).click();
      await fromChiediToExams(page);
    }
    return { app, page, userData };
  });
}

/** Picks a menu item the way a click on it would: runs its handler in the main process. */
async function pick(app: ElectronApplication, id: string) {
  const found = await app.evaluate(({ Menu }, id) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(id);
    item?.click();
    return Boolean(item);
  }, id);
  expect(found, `menu item ${id}`).toBe(true);
}

/** Whether Vai > Indietro and Vai > Avanti are on, as the menu shows them. */
function navEnabled(app: ElectronApplication) {
  return app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    return {
      back: menu?.getMenuItemById("back")?.enabled,
      forward: menu?.getMenuItemById("forward")?.enabled,
    };
  });
}

/**
 * Time for a command that must do nothing to have done something. A fixed wait on purpose: nothing signals that a
 * menu command was ignored.
 */
async function settle(page: Page) {
  await page.waitForTimeout(400);
}

function topLevel(app: ElectronApplication) {
  return app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()?.items.map((item) => item.label),
  );
}

function seed(userData: string, run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), {
    timeout: 10000,
  });
  try {
    run(db);
  } finally {
    db.close();
  }
}

test("the menu follows the interface language and hides its bar on Windows and Linux", async () => {
  const { app, page, userData } = await launch({ onboarded: true });
  try {
    const italian = ["File", "Modifica", "Vai", "Vista", "Aiuto"];
    const english = ["File", "Edit", "Go", "View", "Help"];
    const withApp = (labels: string[]) =>
      mac
        ? [
            "PoliTost Pyxis",
            ...labels.slice(0, 4),
            labels[4] === "Aiuto" ? "Finestra" : "Window",
            labels[4]!,
          ]
        : labels;
    await expect.poll(() => topLevel(app)).toEqual(withApp(italian));

    if (!mac)
      expect(
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.isMenuBarAutoHide(),
        ),
      ).toBe(true);

    // Changing the language in Settings rebuilds the menu while the app runs. The language sits low on Aspetto e lingua,
    // where the test release's update notice covers it on the small macOS and Windows runner screens: close it first, as
    // a person would.
    await page.evaluate(() => {
      location.hash = "/settings/language";
    });
    await page
      .locator(".px-update-notice")
      .getByRole("button", { name: "Chiudi avviso", exact: true })
      .click();
    await expect(page.locator(".px-update-notice")).toHaveCount(0);
    await page.getByRole("radio", { name: "English", exact: true }).check();
    await expect.poll(() => topLevel(app)).toEqual(withApp(english));
    const labels = await app.evaluate(
      ({ Menu }) =>
        Menu.getApplicationMenu()?.getMenuItemById("new-exam")?.label,
    );
    expect(labels).toBe("New exam");

    // A reload reports the language again, and Italian comes back the same way.
    await page.getByRole("radio", { name: "Italiano", exact: true }).check();
    await expect.poll(() => topLevel(app)).toEqual(withApp(italian));
    await page.reload();
    await expect.poll(() => topLevel(app)).toEqual(withApp(italian));

    // Development builds keep reload and developer tools; this build is not packaged.
    const view = await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()
        ?.items.find((item) => item.label === "Vista")
        ?.submenu?.items.map((item) => item.role),
    );
    expect(view).toEqual(
      expect.arrayContaining([
        "zoomin",
        "zoomout",
        "resetzoom",
        "reload",
        "toggledevtools",
      ]),
    );
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("menu items open their pages, the shortcuts list, the updates check and the issue tracker", async () => {
  const { app, page, userData } = await launch({ onboarded: true });
  try {
    // The renderer starts listening a moment after the page shows, and a command sent earlier is dropped. Retry the first.
    await expect(async () => {
      await pick(app, "new-exam");
      await expect(page).toHaveURL(/#\/plans\/new$/, { timeout: 500 });
    }).toPass();
    // A section goes straight to its main page.
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);

    await pick(app, "settings");
    await expect(page).toHaveURL(/#\/settings$/);
    await pick(app, "ask");
    await expect(page).toHaveURL(/#\/ask$/);
    await pick(app, "maps");
    await expect(page).toHaveURL(/#\/maps$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Mappe" }),
    ).toBeVisible();
    await pick(app, "library");
    await expect(page).toHaveURL(/#\/exams\/library$/);
    await pick(app, "flashcards");
    await expect(page).toHaveURL(/#\/flashcards$/);
    await expect(page.getByRole("heading", { level: 1, name: "Flashcard" })).toBeVisible();
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);
    await pick(app, "new-chat");
    await expect(page).toHaveURL(/#\/ask$/);
    await pick(app, "about");
    await expect(page).toHaveURL(/#\/settings\/version$/);
    await expect(page.getByRole("heading", { level: 2, name: "Versione e licenze" })).toBeInViewport();

    // The check runs on arrival. Main counts the requests that reach it.
    await app.evaluate(({ ipcMain }) => {
      const counter = globalThis as unknown as { checks: number };
      counter.checks = 0;
      ipcMain.removeHandler("updates:check");
      ipcMain.handle("updates:check", () => {
        counter.checks += 1;
        return { state: "current", current: "0.2.3", checkedAt: Date.now() };
      });
    });
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);
    const checks = () =>
      app.evaluate(() => (globalThis as unknown as { checks: number }).checks);
    const before = await checks();
    await pick(app, "check-updates");
    await expect(page).toHaveURL(/#\/settings\/updates$/);
    await expect.poll(checks).toBe(before + 1);

    // Keyboard shortcuts: an accessible dialog with the menu's keys and the page keys.
    await pick(app, "shortcuts");
    const dialog = page.getByRole("dialog", {
      name: "Scorciatoie da tastiera",
    });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Nuovo esame")).toBeVisible();
    // Avanti follows Indietro, with the same kind of key.
    const forwardRow = dialog.locator(".px-shortcuts-row").filter({ hasText: /^Avanti/ });
    await expect(forwardRow.locator("dd")).toHaveText(mac ? /^⌘.*\]/ : /^Alt\+→/);
    await expect(dialog.getByText("Gira la flashcard")).toBeVisible();
    await expect(dialog.getByText("Annulla l'ultimo tratto")).toBeVisible();
    await expect(
      dialog.getByText("Vai avanti da una risposta scritta"),
    ).toBeVisible();
    await expect(dialog.getByText("Rispondi \"Non lo so\"")).toBeVisible();
    await expect(dialog.getByText("Segna la domanda per dopo")).toBeVisible();
    await expect(dialog.getByText("Interrompi la risposta")).toBeVisible();
    // The sections' number keys follow the sidebar's order, in the Go menu, in this list and in the sidebar's hints.
    const order = ["Chiedi", "Esami", "Mappe", "Flashcard", "Libreria"];
    expect(
      await app.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()
          ?.items.find((item) => item.label === "Vai")
          ?.submenu?.items.filter((item) => /^CmdOrCtrl\+\d$/.test(item.accelerator ?? ""))
          .map((item) => [item.label, item.accelerator]),
      ),
    ).toEqual(order.map((label, index) => [label, `CmdOrCtrl+${index + 1}`]));
    const goRows = dialog.locator(".px-shortcuts-row").filter({ hasText: /^Vai (a|alla|alle) \p{Lu}/u });
    await expect(goRows.locator("dt")).toHaveText([
      "Vai a Chiedi",
      "Vai a Esami",
      "Vai alle Mappe",
      "Vai alle Flashcard",
      "Vai alla Libreria",
    ]);
    await expect(goRows.locator("dd")).toHaveText(order.map((_, index) => new RegExp(`${index + 1}$`)));
    const hints = await page
      .getByRole("navigation", { name: "Sezioni" })
      .locator("kbd")
      .evaluateAll((keys) => keys.map((key) => key.textContent));
    expect(hints.slice(1)).toEqual(order.slice(1).map((_, index) => (mac ? `⌘${index + 2}` : `Ctrl+${index + 2}`)));
    // The map's keys, listed from the same rows as the map's "…" menu.
    const mapKeys = dialog.getByRole("region", { name: "Mappe", exact: true });
    for (const [action, keys] of [
      ["Seleziona un concetto", "Tab"],
      ["Rinomina", "Invio"],
      ["Elimina il ramo", "Canc/o⌫Backspace"],
      ["Sposta il concetto", "← ↑ → ↓Frecce"],
    ] as const)
      await expect(
        mapKeys.locator(".px-shortcuts-row").filter({ hasText: action }).locator("dd"),
      ).toHaveText(keys);
    // Focus is inside the dialog, and Escape closes it and returns to the page behind.
    await expect
      .poll(() =>
        page.evaluate(() =>
          Boolean(document.activeElement?.closest("[role=dialog]")),
        ),
      )
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/#\/settings\/updates$/);

    // Report a problem says what the form gets and offers the log export, then goes through openExternal to the issue
    // tracker only, with the version and the system filled in.
    // The browser fails to open the first time: the dialog stays, says so, and the second try goes through.
    await app.evaluate(({ shell }) => {
      const state = globalThis as unknown as { opened: string[]; refused: boolean };
      state.opened = [];
      state.refused = false;
      shell.openExternal = async (url: string) => {
        if (!state.refused) {
          state.refused = true;
          throw new Error("no browser");
        }
        state.opened.push(url);
      };
    });
    await pick(app, "report-problem");
    const report = page.getByRole("dialog", { name: "Segnala un problema" });
    await expect(report.getByRole("button", { name: "Esporta i log" })).toBeVisible();
    await report.getByRole("button", { name: "Apri il modulo" }).click();
    await expect(report.getByRole("alert")).toHaveText("Il browser non si è aperto. Riprova.");
    await report.getByRole("button", { name: "Apri il modulo" }).click();
    await expect(report).toHaveCount(0);
    await expect
      .poll(() =>
        app.evaluate(
          () => (globalThis as unknown as { opened: string[] }).opened,
        ),
      )
      .toHaveLength(1);
    const opened = new URL(
      (await app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened))[0]!,
    );
    expect(`${opened.origin}${opened.pathname}`).toBe("https://github.com/SuperTost100/politost-pyxis/issues/new");
    // An unpackaged run reports Electron's version as the app's; core is told package.json's.
    const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    expect(opened.searchParams.get("body")).toContain(`Pyxis ${version}`);
    expect(opened.searchParams.get("body")).toContain(`Sistema: ${process.platform}`);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Avanti exists, and Indietro and Avanti are on only where there is somewhere to go", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch({ onboarded: true });
  try {
    seed(userData, (db) => {
      seedPlan(db, {
        id: "nav-plan",
        title: "Fisica 1",
        language: "it",
        target: 0.75,
        topics: [{ id: "nav-topic", title: "Dinamica" }],
      });
    });
    await page.reload();
    expect(
      await app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()?.getMenuItemById("forward");
        return [item?.label, item?.accelerator];
      }),
    ).toEqual(["Avanti", mac ? "Cmd+]" : "Alt+Right"]);

    // A section has no back control, and nothing is ahead of it.
    await expect(page.getByRole("heading", { level: 1, name: "Esami" })).toBeVisible();
    await expect.poll(() => navEnabled(app)).toEqual({ back: false, forward: false });

    // An exam's settings have one, and Indietro leads to the exam.
    await page.evaluate(() => {
      location.hash = "/plans/nav-plan";
    });
    await expect(page.getByRole("heading", { level: 1, name: "Fisica 1" })).toBeVisible();
    await page.getByRole("button", { name: "Impostazioni dell'esame" }).click();
    await expect(page).toHaveURL(/#\/plans\/nav-plan\/settings$/);
    // The exam stays on screen, with its own way back, until the settings page has loaded: Indietro is the settings'.
    await expect(page.getByRole("heading", { level: 1, name: "Impostazioni dell'esame" })).toBeVisible();
    await expect.poll(() => navEnabled(app)).toEqual({ back: true, forward: false });
    await pick(app, "back");
    await expect(page).toHaveURL(/#\/plans\/nav-plan$/);
    // Back on the exam, which opens Esami in its place with nothing behind it, and with a page ahead.
    await expect.poll(() => navEnabled(app)).toEqual({ back: true, forward: true });
    await pick(app, "forward");
    await expect(page).toHaveURL(/#\/plans\/nav-plan\/settings$/);
    await expect.poll(() => navEnabled(app)).toEqual({ back: true, forward: false });

    // Main builds the menu again when the language changes, and keeps what the renderer last said about the two items.
    await page.evaluate(() => window.pyxis.setMenuLanguage("en"));
    await expect.poll(() => topLevel(app)).toContain("Go");
    expect(await navEnabled(app)).toEqual({ back: true, forward: false });
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the swipe and the mouse's side buttons go back and forward, as the menu does", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch({ onboarded: true });
  try {
    seed(userData, (db) => {
      seedPlan(db, {
        id: "nav-plan",
        title: "Fisica 1",
        language: "it",
        target: 0.75,
        topics: [{ id: "nav-topic", title: "Dinamica" }],
      });
    });
    await page.reload();
    await page.evaluate(() => {
      location.hash = "/plans/nav-plan";
    });
    await expect(page.getByRole("heading", { level: 1, name: "Fisica 1" })).toBeVisible();
    await page.getByRole("button", { name: "Impostazioni dell'esame" }).click();
    const settings = /#\/plans\/nav-plan\/settings$/;
    const exam = /#\/plans\/nav-plan$/;
    await expect(page).toHaveURL(settings);
    // The commands are sent once the renderer listens and has reported its state.
    await expect.poll(() => navEnabled(app)).toEqual({ back: true, forward: false });

    const swipe = (direction: string) =>
      app.evaluate(({ BrowserWindow }, direction) => {
        BrowserWindow.getAllWindows()[0]!.emit("swipe", {}, direction);
      }, direction);
    // A swipe to the left goes back, to the right forward; up and down do nothing.
    await swipe("up");
    await settle(page);
    await expect(page).toHaveURL(settings);
    await swipe("left");
    await expect(page).toHaveURL(exam);
    await swipe("right");
    await expect(page).toHaveURL(settings);

    // Button 3 is Indietro and button 4 is Avanti; the page's default is prevented, and other buttons are left alone.
    const press = (button: number) =>
      page.evaluate((button) => {
        const event = new MouseEvent("mouseup", { button, bubbles: true, cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      }, button);
    expect(await press(1)).toBe(false);
    await settle(page);
    await expect(page).toHaveURL(settings);
    expect(await press(3)).toBe(true);
    await expect(page).toHaveURL(exam);
    expect(await press(4)).toBe(true);
    await expect(page).toHaveURL(settings);
    // With nothing ahead, Avanti does nothing; neither does Indietro from a section.
    expect(await press(4)).toBe(true);
    await settle(page);
    await expect(page).toHaveURL(settings);
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);
    await press(3);
    await settle(page);
    await expect(page).toHaveURL(/#\/exams$/);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Indietro pressed the moment a page appears goes back from that page, not from the one before", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch({ onboarded: true });
  try {
    seed(userData, (db) => {
      seedPlan(db, { id: "nav-plan", title: "Fisica 1", language: "it", topics: [{ id: "nav-topic", title: "Dinamica" }] });
    });
    await page.reload();
    await page.evaluate(() => {
      location.hash = "/plans/nav-plan";
    });
    await expect(page.getByRole("heading", { level: 1, name: "Fisica 1" })).toBeVisible();
    await page.getByRole("button", { name: "Impostazioni dell'esame" }).click();
    const settings = /#\/plans\/nav-plan\/settings$/;
    await expect(page).toHaveURL(settings);
    await expect.poll(() => navEnabled(app)).toEqual({ back: true, forward: false });
    // Fonti opens from a link in the settings, and the mouse's back button is pressed as soon as its back control is
    // in the page: before the page has registered its way back, which a student pressing quickly, or on a slow
    // computer, can do. The press goes back to the settings rather than being lost.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const observer = new MutationObserver(() => {
            const arrived =
              location.hash.endsWith("/sources") &&
              [...document.querySelectorAll("button")].some((button) =>
                (button.getAttribute("aria-label") ?? "").startsWith("Torna a "),
              );
            if (!arrived) return;
            observer.disconnect();
            window.dispatchEvent(new MouseEvent("mouseup", { button: 3, bubbles: true, cancelable: true }));
            resolve();
          });
          observer.observe(document.body, { childList: true, subtree: true, attributes: true });
          document.querySelector<HTMLAnchorElement>('a[href$="/plans/nav-plan/sources"]')!.click();
        }),
    );
    await expect(page).toHaveURL(settings);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a menu pick does nothing during setup", async () => {
  const { app, page, userData } = await launch({ onboarded: false });
  try {
    await expect(page).toHaveURL(/#\/onboarding/);
    for (const id of [
      "settings",
      "ask",
      "new-exam",
      "library",
      "back",
      "shortcuts",
      "about",
    ]) {
      await pick(app, id);
      await settle(page);
      await expect(page).toHaveURL(/#\/onboarding/);
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a menu pick leaves a dialog, unsaved text and a running simulation alone, and a quiz holds nothing", async () => {
  test.setTimeout(90000);
  const { app, page, userData } = await launch({ onboarded: true });
  try {
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    seed(userData, (db) => {
      seedPlan(db, {
        id: "menu-plan",
        title: "Fisica 1",
        language: "it",
        target: 0.75,
        topics: [{ id: "menu-topic", title: "Dinamica" }],
      });
      // A source, so the Library shows its search field.
      seedSource(db, { id: "menu-source", title: "Appunti di dinamica" });
    });
    await page.reload();
    // The test release's update notice sits over the exam toolbar when the window is small, as on the Windows runner's
    // 1024x720 screen. Close it, as a person would, before using the toolbar.
    await page
      .locator(".px-update-notice")
      .getByRole("button", { name: "Chiudi avviso", exact: true })
      .click();
    await expect(page.locator(".px-update-notice")).toHaveCount(0);
    // An open dialog.
    await page.getByRole("button", { name: "Altro su Esami", exact: true }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Gestisci materie" }));
    const manage = page.getByRole("dialog");
    await expect(manage).toBeVisible();
    await pick(app, "settings");
    await pick(app, "shortcuts");
    await settle(page);
    await expect(page).toHaveURL(/#\/exams$/);
    await expect(
      page.getByRole("dialog", { name: "Scorciatoie da tastiera" }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(manage).toHaveCount(0);

    // Text typed into a field that the app does not keep: the Library's search.
    await toLibrary(page);
    const search = page.getByRole("textbox", { name: /^(Cerca una fonte per titolo|Cerca nei brani)$/ });
    await search.fill("dinamica");
    await pick(app, "ask");
    await settle(page);
    await expect(page).toHaveURL(/#\/exams\/library$/);
    await search.fill("");
    // Back to the exam list, so the menu's Exams leads there again below.
    await page
      .getByRole("navigation", { name: "Sezioni" })
      .getByRole("link", { name: "Esami", exact: true })
      .click();
    await expect(page).toHaveURL(/#\/exams$/);
    await pick(app, "ask");
    await expect(page).toHaveURL(/#\/ask$/);

    // The Ask composer keeps its draft per chat, so the menu may leave it, and the draft is there on return.
    const composer = page.getByRole("textbox", { name: "Messaggio" });
    await composer.click();
    await page.keyboard.type("bozza della domanda");
    await expect(composer).toContainText("bozza della domanda");
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);
    await pick(app, "ask");
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(
      page.getByRole("textbox", { name: "Messaggio" }),
    ).toContainText("bozza della domanda");
    await pick(app, "new-chat");
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(
      page.getByRole("textbox", { name: "Messaggio" }),
    ).toContainText("bozza della domanda");

    // The Python tool saves its code as it is typed, so the menu may leave it, even from the editor, and the code is
    // there on return.
    await page.evaluate(() => {
      location.hash = "/tools/python";
    });
    const editor = page.getByRole("textbox", { name: /codice|code/i });
    await editor.fill("print('quasi finito')");
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);
    await page.evaluate(() => {
      location.hash = "/tools/python";
    });
    await expect(editor).toHaveValue("print('quasi finito')");
    await pick(app, "exams");
    await expect(page).toHaveURL(/#\/exams$/);

    // A quiz being answered, and a simulation that is running.
    const now = Date.now();
    seed(userData, (db) => {
      const questions = Array.from({ length: 3 }, (_, i) => ({
        id: `menu-question-${i}`,
        topicId: "menu-topic",
        stem: `Domanda ${i + 1}`,
        options: ["Prima", "Seconda", "Terza", "Quarta"],
        explanation: "Spiegazione.",
        answer: { kind: "mcq", correct: 0, picked: -1 },
      }));
      db.prepare(
        "INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,grounding,created_at) VALUES('menu-quiz','menu-plan','menu-topic','quiz',?,'fixture','sources',?)",
      ).run(
        JSON.stringify({
          questions,
          config: { count: 3, feedback: true, types: ["mcq"] },
          complete: true,
        }),
        now,
      );
      db.prepare(
        "INSERT INTO attempts(id,plan_id,item_id,started_at) VALUES('menu-quiz-attempt','menu-plan','menu-quiz',?)",
      ).run(now);
    });
    await page.evaluate(() => {
      location.hash =
        "/plans/menu-plan/quiz/menu-topic?attempt=menu-quiz-attempt";
    });
    await expect(page.locator(".px-qz-sheet")).toBeVisible();
    // Its answers save themselves, so a quiz holds nothing: Indietro is on and leaves for the exam, and so does any other
    // command.
    await expect.poll(() => navEnabled(app)).toEqual({ back: true, forward: false });
    await pick(app, "back");
    await expect(page).toHaveURL(/#\/plans\/menu-plan$/);
    await page.evaluate(() => {
      location.hash = "/plans/menu-plan/quiz/menu-topic?attempt=menu-quiz-attempt";
    });
    await expect(page.locator(".px-qz-sheet")).toBeVisible();
    await pick(app, "settings");
    await expect(page).toHaveURL(/#\/settings$/);
    // The list of shortcuts opens anywhere.
    await pick(app, "shortcuts");
    await expect(
      page.getByRole("dialog", { name: "Scorciatoie da tastiera" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    seed(userData, (db) => {
      db.prepare(
        "UPDATE attempts SET submitted_at = ? WHERE id = 'menu-quiz-attempt'",
      ).run(now);
      db.prepare(
        "INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,grounding,created_at) VALUES('menu-exam','menu-plan','menu-topic','simulation',?,'fixture','sources',?)",
      ).run(JSON.stringify({ minutes: 60, questions: [], picks: {} }), now);
      db.prepare(
        "INSERT INTO attempts(id,plan_id,item_id,started_at) VALUES('menu-exam-attempt','menu-plan','menu-exam',?)",
      ).run(now);
    });
    // On a page inside the shell, the exam in progress holds the menu too.
    await page.evaluate(() => {
      location.hash = "/exams";
    });
    // The shell reads the running exam when it opens.
    await page.reload();
    await expect(page.getByRole("button", { name: "Riprendi" })).toBeVisible();
    await pick(app, "settings");
    await settle(page);
    await expect(page).toHaveURL(/#\/exams$/);
    await expect.poll(() => navEnabled(app)).toEqual({ back: false, forward: false });
    // And on the exam page itself.
    await page.evaluate(() => {
      location.hash = "/plans/menu-plan/exam/menu-exam-attempt";
    });
    await expect(page.getByRole("timer")).toBeVisible();
    await settle(page);
    const exam = page.url();
    for (const id of ["settings", "ask", "library", "new-exam", "back", "forward"]) {
      await pick(app, id);
      await settle(page);
      expect(page.url(), id).toBe(exam);
    }
    // Indietro and Avanti are greyed, and the swipe and the mouse's side buttons do nothing either.
    await expect.poll(() => navEnabled(app)).toEqual({ back: false, forward: false });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      win.emit("swipe", {}, "left");
      win.emit("swipe", {}, "right");
    });
    await page.evaluate(() => {
      for (const button of [3, 4]) window.dispatchEvent(new MouseEvent("mouseup", { button, bubbles: true, cancelable: true }));
    });
    await settle(page);
    expect(page.url()).toBe(exam);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
