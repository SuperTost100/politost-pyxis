import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis, setUp } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedPlan, seedSubjects } from "./seed";
import { saveShot } from "./shots";

/*
 * The chat reads the student's flashcards and proposes new text for them. The recorded engine calls read_flashcards and
 * propose_card_edit through the app's own MCP server, as a CLI would; the card, «Applica», «Annulla» and the stale
 * check all run for real, on the workspace's own cards.
 */

const BEFORE = {
  c1: { front: "Che cos'è la velocità media?", back: "Il rapporto $\\frac{\\Delta s}{\\Delta t}$" },
  mine: { front: "La mia flashcard sull'accelerazione", back: "$a = \\frac{dv}{dt}$" },
};
const AFTER_C1 = "La velocità media è $v_m = \\frac{\\Delta s}{\\Delta t}$, lo spazio percorso diviso il tempo impiegato.";
const AFTER_MINE = "Che cos'è l'accelerazione istantanea?";

function seed(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
  try {
    seedSubjects(db, [{ id: "phys", name: "Fisica 1" }]);
    seedPlan(db, { id: "p-phys", subjectId: "phys", title: "Fisica 1", topics: [{ id: "t0", title: "Cinematica" }, { id: "t1", title: "Dinamica" }] });
    const card = db.prepare("INSERT INTO cards (id, plan_id, topic_id, front, back, seed_key, created_at) VALUES (?, 'p-phys', 't0', ?, ?, ?, 1)");
    card.run("c1", BEFORE.c1.front, BEFORE.c1.back, "a");
    card.run("mine", BEFORE.mine.front, BEFORE.mine.back, null);
    db.prepare("INSERT INTO card_reviews (id, card_id, rating, state_json, reviewed_at) VALUES ('r1', 'c1', 'good', '{}', 5)").run();
    db.prepare("INSERT INTO chats (id, title, subject, scope_json, created_at, updated_at) VALUES ('cards-chat', 'Flashcard', 'Fisica 1', ?, 1, 2)").run(
      JSON.stringify({ planId: "p-phys", ids: [], subjectBy: "student" }),
    );
  } finally {
    db.close();
  }
}

function query<T>(userData: string, sql: string): T[] {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

const texts = (userData: string) =>
  Object.fromEntries(query<{ id: string; front: string; back: string }>(userData, "SELECT id, front, back FROM cards ORDER BY id").map((row) => [row.id, { front: row.front, back: row.back }]));
const reviews = (userData: string) => query(userData, "SELECT * FROM card_reviews ORDER BY id");

const openChat = async (page: Page, id: string) => {
  await page.evaluate((chat) => {
    location.hash = `/ask/${chat}`;
  }, id);
  await expect(page.getByRole("textbox", { name: "Messaggio" })).toBeVisible();
  // The subject chip is drawn only once the chat itself has loaded, and Enter does nothing before that.
  await expect(page.getByRole("button", { name: /^Materia(:| della chat:)/ })).toBeVisible();
};

async function ask(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Messaggio" }).fill(text);
  await page.keyboard.press("Enter");
}

/** The card or its line in both languages and both themes; the app is back in Italian and light after. */
async function shots(page: Page, name: string, shown: (language: "it" | "en") => Locator) {
  for (const language of ["it", "en"] as const) {
    if (language === "en") {
      await page.evaluate(() => localStorage.setItem("pyxis.lang", "en"));
      await page.reload();
    }
    await expect(shown(language)).toBeVisible({ timeout: 30000 });
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await saveShot(page, `chat-card-edit/${name}-${language}-${theme}.png`, { animations: "disabled" });
      await saveShot(shown(language), `chat-card-edit/${name}-${language}-${theme}-card.png`, { animations: "disabled" });
    }
  }
  await page.evaluate(() => {
    localStorage.setItem("pyxis.lang", "it");
    window.pyxis.setAppearance("light");
  });
  await page.reload();
  await expect(shown("it")).toBeVisible({ timeout: 30000 });
}

async function start(userData: string, env: Record<string, string>) {
  let app: ElectronApplication;
  try {
    app = await launchPyxis({ userData, env });
  } catch (error) {
    removeTestFolder(userData);
    throw error;
  }
  const page = await setUp(app, userData, async () => {
    const first = await app.firstWindow();
    await first.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(first);
    seed(userData);
    await first.evaluate(() => window.pyxis.setAppearance("light"));
    await first.reload();
    return first;
  });
  return { app, page };
}

const EDIT_ARGS = { cards: [{ id: "c1", back: AFTER_C1 }, { id: "mine", front: AFTER_MINE }] };

test("an edit of flashcards shows the text now and after, changes nothing until «Applica», and «Annulla» puts the old text back", async () => {
  test.setTimeout(300000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-chat-card-edit-"));
  const hold = join(userData, "read-go");
  const env = {
    PYXIS_E2E_REPLY: [
      "Leggo le flashcard di Cinematica.",
      `@@tool read_flashcards ${JSON.stringify({ topic: "Cinematica", _hold: hold })}`,
      "Ho preparato due correzioni.",
      `@@tool propose_card_edit ${JSON.stringify(EDIT_ARGS)}`,
      "Le trovi nella scheda qui sopra, con il testo di adesso e quello nuovo.",
    ].join("\n"),
  };
  const { app, page } = await start(userData, env);
  try {
    const before = reviews(userData);
    await openChat(page, "cards-chat");
    await ask(page, "Sistemami le flashcard di Cinematica, la formula della velocità media è scritta male.");
    const answer = page.locator(".px-msg:not(.px-msg-user)").last();
    // While the cards are read, the reply says so where the tool runs; the line goes once the read ends.
    await expect(answer.getByText("Leggo le tue flashcard…")).toBeVisible({ timeout: 30000 });
    writeFileSync(hold, "");
    await expect(answer.getByText("Leggo le tue flashcard…")).toHaveCount(0, { timeout: 30000 });

    const card = () => page.locator(".px-msg:not(.px-msg-user)").last().getByRole("region", { name: "Da confermare: Modificare 2 flashcard" });
    await expect(card().getByRole("button", { name: "Non cambiare" })).toBeFocused({ timeout: 30000 });
    await expect(card().getByRole("button", { name: "Applica" })).toHaveClass(/px-btn-primary/);
    await expect(card().getByText("l'hai scritta tu")).toBeVisible();
    // Each card shows its text now and after, with the formulas drawn as Flashcard draws them.
    await expect(card().locator(".px-ask-edit-card")).toHaveCount(2);
    await expect(card().locator(".is-before .px-ask-face.is-changed")).toHaveCount(2);
    await expect(card().locator(".is-after .px-ask-face.is-changed")).toHaveText([/Retro.*spazio percorso diviso il tempo impiegato/s, /Fronte.*accelerazione istantanea/s]);
    expect(await card().locator(".katex").count()).toBeGreaterThanOrEqual(4);
    expect(texts(userData)).toEqual(BEFORE);
    await shots(page, "pending", (language) =>
      page.getByRole("region", { name: language === "it" ? "Da confermare: Modificare 2 flashcard" : "To confirm: Edit 2 flashcards" }),
    );
    // The narrowest window Pyxis allows, for the review of the layout.
    await page.setViewportSize({ width: 960, height: 800 });
    await saveShot(card(), "chat-card-edit/pending-it-light-960-card.png", { animations: "disabled" });

    await card().getByRole("button", { name: "Applica" }).click();
    const reply = page.locator(".px-msg:not(.px-msg-user)").last();
    await expect(reply.getByText("2 flashcard aggiornate.")).toBeVisible();
    await expect(reply.getByRole("button", { name: "Annulla" })).toBeFocused();
    expect(texts(userData)).toEqual({ c1: { ...BEFORE.c1, back: AFTER_C1 }, mine: { ...BEFORE.mine, front: AFTER_MINE } });
    expect(reviews(userData)).toEqual(before);
    // The search in Flashcard finds the new words.
    const found = await page.evaluate(() => window.pyxis.invoke("study.browse", { query: "istantanea" }));
    expect(found.cards.map((entry: { id: string }) => entry.id)).toEqual(["mine"]);
    await shots(page, "applied", (language) => page.getByText(language === "it" ? "2 flashcard aggiornate." : "2 flashcards updated."));

    const done = page.locator(".px-msg:not(.px-msg-user)").last();
    await done.getByRole("button", { name: "Annulla" }).click();
    await expect(done.getByText("Modifica annullata: le flashcard hanno di nuovo il testo di prima.")).toBeVisible();
    expect(texts(userData)).toEqual(BEFORE);
    expect(reviews(userData)).toEqual(before);
    await shots(page, "restored", (language) =>
      page.getByText(language === "it" ? "Modifica annullata: le flashcard hanno di nuovo il testo di prima." : "Edit undone: the flashcards have their old text again."),
    );
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("an edit whose card changed in Flashcard before «Applica» applies nothing and offers to ask again", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-chat-card-edit-stale-"));
  const env = { PYXIS_E2E_REPLY: ["Ecco la correzione.", `@@tool propose_card_edit ${JSON.stringify({ cards: [{ id: "c1", back: AFTER_C1 }] })}`].join("\n") };
  const { app, page } = await start(userData, env);
  try {
    await openChat(page, "cards-chat");
    await ask(page, "Correggi la flashcard sulla velocità media.");
    const card = page.locator(".px-msg:not(.px-msg-user)").last().getByRole("region", { name: "Da confermare: Modificare la flashcard" });
    await expect(card.getByRole("button", { name: "Applica" })).toBeEnabled({ timeout: 30000 });
    // The student edits the card in Flashcard meanwhile.
    await page.evaluate(() => window.pyxis.invoke("study.save", { cardId: "c1", front: "Che cos'è la velocità media?", back: "Scritta da me" }));
    await card.getByRole("button", { name: "Applica" }).click();
    const reply = page.locator(".px-msg:not(.px-msg-user)").last();
    await expect(reply.getByText("Nel frattempo una flashcard è cambiata, quindi non ho applicato niente.")).toBeVisible();
    await expect(reply.getByRole("button", { name: "Chiedi di nuovo" })).toBeVisible();
    expect(texts(userData).c1).toEqual({ front: "Che cos'è la velocità media?", back: "Scritta da me" });
    await saveShot(page, "chat-card-edit/stale-it-light.png", { animations: "disabled" });
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("a deletion of cards picked by id names them, counts the one the student wrote, and «Annulla» brings both back", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-chat-card-delete-ids-"));
  const env = {
    PYXIS_E2E_REPLY: ["Queste due, compresa quella che hai scritto tu.", `@@tool propose_delete ${JSON.stringify({ kind: "flashcards", card_ids: ["c1", "mine"] })}`].join("\n"),
  };
  const { app, page } = await start(userData, env);
  try {
    const before = reviews(userData);
    await openChat(page, "cards-chat");
    await ask(page, "Elimina tutte e due le flashcard di Cinematica, anche la mia.");
    const card = page.locator(".px-msg:not(.px-msg-user)").last().getByRole("region", { name: "Da confermare: Eliminare queste 2 flashcard?" });
    await expect(card.getByRole("button", { name: "Non eliminare" })).toBeFocused({ timeout: 30000 });
    await expect(card.locator(".px-ask-fronts li")).toHaveText([BEFORE.c1.front, BEFORE.mine.front]);
    await expect(card.getByText(/^1 l'hai scritta tu, e se ne va anche lei\. 1 l'hai già ripassata/)).toBeVisible();
    await saveShot(card, "chat-card-edit/delete-ids-it-light-card.png", { animations: "disabled" });
    await page.evaluate(() => window.pyxis.setAppearance("dark"));
    await saveShot(card, "chat-card-edit/delete-ids-it-dark-card.png", { animations: "disabled" });
    await page.evaluate(() => window.pyxis.setAppearance("light"));
    await card.getByRole("button", { name: "Elimina 2 flashcard" }).click();
    const reply = page.locator(".px-msg:not(.px-msg-user)").last();
    await expect(reply.getByText("2 flashcard eliminate.")).toBeVisible();
    expect(query(userData, "SELECT id FROM cards WHERE removed = 1 ORDER BY id")).toEqual([{ id: "c1" }, { id: "mine" }]);
    await reply.getByRole("button", { name: "Annulla" }).click();
    await expect(reply.getByText("Eliminazione annullata: le flashcard sono di nuovo nel mazzo.")).toBeVisible();
    expect(query(userData, "SELECT id FROM cards WHERE removed = 1")).toEqual([]);
    expect(reviews(userData)).toEqual(before);
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("a waiting edit locks while the next message is answered, and a later reply with a deletion closes it", async () => {
  test.setTimeout(300000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-chat-card-edit-lock-"));
  let { app, page } = await start(userData, {
    PYXIS_E2E_REPLY: ["Ecco la correzione.", `@@tool propose_card_edit ${JSON.stringify({ cards: [{ id: "c1", back: AFTER_C1 }] })}`].join("\n"),
  });
  const title = "Da confermare: Modificare la flashcard";
  try {
    await openChat(page, "cards-chat");
    await ask(page, "Correggi la flashcard sulla velocità media.");
    const card = () => page.getByRole("region", { name: title });
    await expect(card().getByRole("button", { name: "Applica" })).toBeEnabled({ timeout: 30000 });
    await app.close();

    // A slow answer with no proposal: the card waits, locked, while it is written, then can be answered again.
    app = await launchPyxis({ userData, env: { PYXIS_E2E_REPLY: "Certo, ne parliamo.", PYXIS_E2E_REPLY_DELAY: "4000" } });
    page = await app.firstWindow();
    await openChat(page, "cards-chat");
    await expect(card().getByRole("button", { name: "Applica" })).toBeEnabled({ timeout: 30000 });
    await ask(page, "Prima spiegami la velocità media.");
    await expect(card().getByText("Sta arrivando una risposta: potrai scegliere quando è finita.")).toBeVisible();
    await expect(card().getByRole("button", { name: "Applica" })).toBeDisabled();
    await expect(card().getByRole("button", { name: "Non cambiare" })).toBeDisabled();
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await saveShot(card(), `chat-card-edit/locked-it-${theme}-card.png`, { animations: "disabled" });
    }
    await page.evaluate(() => window.pyxis.setAppearance("light"));
    await expect(page.getByRole("button", { name: "Interrompi", exact: true })).toHaveCount(0, { timeout: 30000 });
    await expect(card().getByRole("button", { name: "Applica" })).toBeEnabled();
    expect(texts(userData)).toEqual(BEFORE);
    await app.close();

    // A later reply kept with a proposal of another kind closes the edit for good.
    app = await launchPyxis({
      userData,
      env: { PYXIS_E2E_REPLY: ["Allora eliminiamola.", `@@tool propose_delete ${JSON.stringify({ kind: "flashcards", card_ids: ["c1"] })}`].join("\n") },
    });
    page = await app.firstWindow();
    await openChat(page, "cards-chat");
    await ask(page, "Anzi, eliminala.");
    await expect(page.getByRole("region", { name: "Da confermare: Eliminare questa flashcard?" })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText("Questa proposta è stata sostituita da una più recente: non cambia niente.")).toBeVisible();
    await expect(card()).toHaveCount(0);
    expect(texts(userData)).toEqual(BEFORE);
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});
