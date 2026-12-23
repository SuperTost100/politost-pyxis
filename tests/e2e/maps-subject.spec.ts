import { expect, test } from "@playwright/test";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { seedPlan, seedSource, seedSubjects } from "./seed";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { saveShot, SHOTS } from "./shots";
import { expectNoAxeViolations } from "./axe";
import { clickSettled } from "./settled";

function collection(id: string, title: string, labels: string[]) {
  return JSON.stringify({
    version: 1,
    maps: [
      {
        id,
        title,
        passageIds: [],
        graph: {
          layout: "tree",
          undo: null,
          nodes: labels.map((label, i) => ({ id: `n${i}`, label, parent: i ? "n0" : null, x: 0, y: 0, pinned: false })),
          edges: labels.slice(1).map((_, i) => ({ from: "n0", to: `n${i + 1}` })),
        },
      },
    ],
  });
}

test("a map belongs to a subject: built without an exam, listed by subject, with its source beside it", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-maps-subject-"));
  const labels = ["Cinematica", "Velocità", "Accelerazione", "Moto rettilineo", "Moto circolare", "Vettori", "Traiettoria", "Spostamento"];
  // The reply is looked up by the first property of the map's schema.
  const mapReplies = {
    concepts: {
      concepts: [],
      nodes: labels.map((label, i) => ({ id: `n${i}`, label, parent: i ? "n0" : null, sources: "{{allPassages}}" })),
      edges: [],
    },
  };
  // The recorded flashcards a map's outline gives: a question tied to the first passage and a concept with none.
  const cardReplies = {
    cards: {
      cards: [
        { kind: "qa", front: "Che cos'è la velocità media?", back: "Lo spostamento diviso il tempo.", passageId: "{{passage:0}}" },
        { kind: "concept", term: "Accelerazione", definition: "Quanto cambia la velocità in un istante.", passageId: null },
      ],
    },
  };
  const picture = join(userData, "map.png");
  const app = await launchPyxis({
    userData,
    env: {
      PYXIS_E2E_SAVE: picture,
      PYXIS_E2E_MAP_REPLIES: JSON.stringify(mapReplies),
      PYXIS_E2E_MAP_DELAY: "1500",
      PYXIS_E2E_PLAN_REPLIES: JSON.stringify(cardReplies),
    },
  });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));

    // With no subject at all, Mappe offers one way to add material.
    await page.getByText("Mappe", { exact: true }).click();
    await expect(page).toHaveURL(/#\/maps$/);
    await expect(page.getByText(/Prima serve il materiale: collega la cartella dove lo tieni/)).toBeVisible();
    await expect(page.locator(".px-empty").getByRole("button")).toHaveText(["Collega una cartella"]);
    await saveShot(page, "maps-subject/empty-no-subjects.png");
    // The folder step of setup opens from here, and leaving it comes back to Mappe.
    await page.getByRole("button", { name: "Collega una cartella" }).click();
    await expect(page).toHaveURL(/#\/onboarding\?again=1&step=material&from=maps$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Dove tieni il materiale di studio?");
    await expect(page.getByRole("button", { name: "Torna a Mappe" })).toBeVisible();
    await page.getByRole("button", { name: "Lo faccio dopo" }).click();
    await expect(page).toHaveURL(/#\/maps$/);

    // A subject with material and no exam.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "phys", name: "Fisica I" }, { id: "chem", name: "Chimica" }]);
    seedSource(db, {
      id: "mazzoldi",
      title: "Mazzoldi",
      subjectId: "phys",
      document: { id: "mazzoldi-doc" },
      passages: [
        { id: "pa-1", text: "La velocità media è lo spostamento diviso il tempo impiegato.", section: "Cinematica" },
        { id: "pa-2", text: "L'accelerazione misura quanto cambia la velocità in un istante.", section: "Cinematica" },
        { id: "pa-3", text: "Nel moto circolare uniforme l'accelerazione punta verso il centro.", section: "Moto circolare" },
      ],
    });
    db.close();
    await page.reload();

    // With subjects and no maps, the empty state offers a new map and no longer asks for an exam first.
    await expect(page.getByText(/Parti da un argomento per crearne una/)).toBeVisible();
    await expect(page.getByText(/Crea prima un esame/)).toHaveCount(0);
    await page.getByRole("button", { name: "Nuova mappa" }).click();
    const dialog = page.getByRole("dialog", { name: "Nuova mappa" });
    await dialog.getByLabel("Materia").click();
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Fisica I"]'));
    // No exam means no topics: the dialog has no topic select, no disabled one and no note about it.
    await expect(dialog.getByLabel("Argomento")).toBeHidden();
    await expect(dialog.getByText("non hanno ancora argomenti")).toHaveCount(0);
    await expect(dialog.getByLabel("Come la vuoi?")).toBeVisible();
    await saveShot(page, "maps-subject/new-map-subject.png");
    await clickSettled(page, dialog.getByRole("button", { name: "Crea la mappa" }));
    await expect(page).toHaveURL(/#\/maps\/phys\?from=maps$/);
    // One click builds the map: the page shows the working mark where the map will appear, and no second button.
    await expect(page.locator(".px-map-working")).toBeVisible();
    await expect(page.getByRole("button", { name: "Crea la mappa", exact: true })).toHaveCount(0);
    await expect(page.locator(".px-map-sub")).toHaveText("Fisica I");
    await saveShot(page, "maps-subject/building-after-confirm.png");
    await expect(page.locator(".react-flow__node")).toHaveCount(labels.length, { timeout: 60_000 });
    // The map is named after the subject, and so is its root.
    await expect(page.getByRole("heading", { level: 1, name: "Fisica I" })).toBeVisible();
    await expect(page.locator('.react-flow__node[data-id="n0"]')).toContainText("Fisica I");
    expect(
      await page.evaluate(() => window.pyxis.invoke("maps.list", { subjectId: "phys" })),
    ).toHaveLength(1);
    // Mappe stays the section the map belongs to.
    await expect(page.getByRole("complementary", { name: "Barra laterale" }).getByRole("link", { name: /^Mappe/ })).toHaveAttribute("aria-current", "page");

    // The concept's source opens beside the map at the cited passage, and the map stays usable next to it.
    const canvas = page.locator(".px-map-canvas");
    const wide = (await canvas.boundingBox())!.width;
    await page.locator('.react-flow__node[data-id="n2"]').click();
    const foot = page.locator(".px-map-foot");
    const sourceButton = foot.getByRole("button", { name: "Mazzoldi", exact: true });
    await sourceButton.click();
    const panel = page.getByRole("complementary", { name: /Mazzoldi/ });
    await expect(panel.locator(".source-viewer-paragraph.is-current")).toContainText("La velocità media");
    await expect(panel).toBeFocused();
    await expect(page).toHaveURL(/#\/maps\/phys\?from=maps/);
    await expect.poll(async () => (await canvas.boundingBox())!.width).toBeLessThan(wide - 200);
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThan((await canvas.boundingBox())!.x + (await canvas.boundingBox())!.width);
    await saveShot(page, "maps-subject/source-panel.png");
    // Another concept can be picked with the panel open.
    await page.locator('.react-flow__node[data-id="n3"]').click();
    await expect(foot.locator(".px-map-node-label")).toHaveText("Moto rettilineo");
    await expect(panel).toBeVisible();
    await foot.getByRole("button", { name: "Mazzoldi", exact: true }).click();
    await expect(panel).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(foot.getByRole("button", { name: "Mazzoldi", exact: true })).toBeFocused();
    await expect.poll(async () => (await canvas.boundingBox())!.width).toBeGreaterThan(wide - 2);
    // The close button closes it too.
    await foot.getByRole("button", { name: "Mazzoldi", exact: true }).click();
    await panel.getByRole("button", { name: "Chiudi" }).click();
    await expect(panel).toBeHidden();
    await expect(foot.getByRole("button", { name: "Mazzoldi", exact: true })).toBeFocused();

    // The narrowest window has no room for both: the source lies over the map, as wide as it, and closing it gives the
    // focus back to its button.
    await page.setViewportSize({ width: 640, height: 640 });
    const mapCard = page.locator(".px-map-card");
    await foot.getByRole("button", { name: "Mazzoldi", exact: true }).click();
    await expect(panel).toBeFocused();
    // The card is measured each time too: right after the resize the sidebar has not made way yet.
    await expect.poll(async () => Math.abs((await panel.boundingBox())!.width - (await mapCard.boundingBox())!.width)).toBeLessThanOrEqual(1);
    await expect.poll(async () => Math.abs((await panel.boundingBox())!.x - (await mapCard.boundingBox())!.x)).toBeLessThanOrEqual(1);
    await expect(canvas).toBeHidden();
    // The concepts under it are out of the keyboard's reach too, or Delete would remove one that can't be seen.
    await expect(page.locator(".react-flow__node").first()).toBeHidden();
    // The picture of the view is still the map: the source is out of the way while it is taken, then it is back.
    await page.evaluate(() => {
      const [canvas, panel] = [document.querySelector(".px-map-canvas")!, document.querySelector(".px-map-source")!];
      new MutationObserver((_, observer) => {
        Object.assign(window, { taken: [canvas, panel].map((element) => getComputedStyle(element).visibility) });
        observer.disconnect();
      }).observe(canvas, { attributeFilter: ["data-exporting"] });
    });
    await page.locator(".px-map-actions").getByRole("button", { name: "Altro", exact: true }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Esporta" }));
    await clickSettled(page, page.getByRole("menuitem", { name: "Solo quello che vedi" }));
    await expect.poll(() => existsSync(picture)).toBe(true);
    if (SHOTS) copyFileSync(picture, join(SHOTS, "maps-subject", "narrow-export.png"));
    expect(await page.evaluate(() => (window as unknown as { taken: string[] }).taken)).toEqual(["visible", "hidden"]);
    await expect(canvas).toBeHidden();
    await panel.focus();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(canvas).toBeVisible();
    await expect(foot.getByRole("button", { name: "Mazzoldi", exact: true })).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 800 });

    // Flashcards from a map belong to its subject. Fisica I has no exam, so the dialog only says where they go, and an
    // exam of another subject whose topic cites the same passages is not offered.
    const chem = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedPlan(chem, { id: "p-chem", subjectId: "chem", title: "Chimica generale", topics: [{ id: "t-chem", title: "Cinetica" }] });
    chem.exec("INSERT INTO topic_passages(topic_id,passage_id) VALUES('t-chem','pa-1'),('t-chem','pa-2'),('t-chem','pa-3')");
    chem.close();
    await page.getByRole("button", { name: "Crea flashcard da questa mappa" }).click();
    const cards = page.getByRole("dialog", { name: "Crea flashcard" });
    await expect(cards.locator(".px-mc-lead")).toHaveText(
      "Vanno in Fisica I, che non ha esami: le ritrovi tra le flashcard della materia.",
    );
    await expect(cards.locator("#mc-plan")).toHaveCount(0);
    await expect(cards.locator("#mc-subject")).toHaveCount(0);
    await expect(cards).not.toContainText("Chimica generale");
    await saveShot(cards, "maps-subject/cards-no-exam.png");
    await cards.getByRole("button", { name: "Crea flashcard", exact: true }).click();
    const proposed = cards.getByRole("list", { name: "Flashcard proposte" }).getByRole("listitem");
    await expect(proposed).toHaveCount(2);
    await clickSettled(page, cards.getByRole("button", { name: "Salva 2 flashcard" }));
    await expect(cards).toHaveCount(0);
    await expect(page.getByText("2 flashcard salvate in Fisica I.")).toBeVisible();
    const saved = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    expect(
      saved.prepare("SELECT front, plan_id, topic_id, subject_id, passage_id FROM cards ORDER BY front").all(),
    ).toEqual([
      { front: "Accelerazione", plan_id: null, topic_id: null, subject_id: "phys", passage_id: null },
      { front: "Che cos'è la velocità media?", plan_id: null, topic_id: null, subject_id: "phys", passage_id: "pa-1" },
    ]);
    saved.close();

    // They are due in the daily review with every other flashcard, and the card says which subject it belongs to.
    await page.evaluate(() => {
      window.location.hash = "/cards/due";
    });
    const card = page.getByRole("article", { name: "Flashcard" });
    await expect(card).toContainText("Che cos'è la velocità media?");
    await expect(page.getByText("Fisica I · 1 di 2")).toBeVisible();
    await page.getByRole("button", { name: /^Gira/ }).click();
    await expect(card).toContainText("Lo spostamento diviso il tempo.");
    await saveShot(page, "maps-subject/cards-review-no-exam.png");
    await page.getByRole("button", { name: /^La sapevo/ }).click();
    await expect(card).toContainText("Accelerazione");
    const reviewed = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    expect(reviewed.prepare("SELECT COUNT(*) AS n FROM card_reviews").get()).toEqual({ n: 1 });
    // A card with no exam is evidence for no exam's path.
    expect(reviewed.prepare("SELECT COUNT(*) AS n FROM learning_events WHERE kind = 'card_rated'").get()).toEqual({ n: 0 });
    reviewed.close();

    // The card browser lists them under their subject, as "Senza esame", and reviews them on their own from there.
    await page.evaluate(() => {
      window.location.hash = "/flashcards/all";
    });
    const physics = page.locator(".px-cardbrowser-subject").filter({ has: page.getByRole("heading", { name: "Fisica I" }) });
    await expect(physics.locator(".px-ct-topic")).toHaveText(["Senza esame", "Senza esame"]);
    await expect(physics.locator(".px-ct")).toHaveCount(2);
    await saveShot(page, "maps-subject/cards-browser-no-exam.png");
    await page.locator("#card-exam").click();
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Senza esame"]'));
    await expect(page.locator(".px-cardbrowser-summary")).toContainText("2 flashcard");
    await physics.getByRole("button", { name: "Ripassa quelle senza esame di Fisica I" }).click();
    await expect(page).toHaveURL(/#\/cards\/subject\/phys$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fisica I");
    await expect(card).toContainText("Accelerazione");
    await page.getByRole("button", { name: /^Gira/ }).click();
    await page.getByRole("button", { name: /^La sapevo/ }).click();
    await expect(card).toHaveCount(0);
    expect(errors).toEqual([]);

    // An exam's map from before still opens at the exam's address, and an exam without a subject keeps it too.
    const again = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedPlan(again, { id: "p-mech", subjectId: "phys", title: "Meccanica", topics: [{ id: "t-motion", title: "Moto" }] });
    seedPlan(again, { id: "p-loose", title: "Appunti", topics: [{ id: "t-loose", title: "Varie" }] });
    const insert = again.prepare(
      "INSERT INTO maps(id,plan_id,topic_id,graph_json,grounding,created_at) VALUES(?,?,?,?,'sources',1)",
    );
    insert.run("row-motion", "p-mech", "t-motion", collection("m-motion", "Moto rettilineo", ["Moto", "Velocità", "Tempo"]));
    insert.run("row-loose", "p-loose", "t-loose", collection("m-loose", "Note sparse", ["Note", "Varie"]));
    again.close();
    await page.reload();
    await page.evaluate(() => {
      window.location.hash = "/plans/p-mech/map/t-motion";
    });
    await expect(page.getByRole("heading", { level: 1, name: "Moto rettilineo" })).toBeVisible();
    await expect(page.locator(".react-flow__node")).toHaveCount(3);
    await expect(page.getByRole("link", { name: "Apri l’esame Meccanica" })).toBeVisible();

    // Mappe groups maps by subject: the whole subject's map first, then its exams' maps; no subject comes last.
    await page.getByRole("complementary", { name: "Barra laterale" }).getByRole("link", { name: /^Mappe/ }).click();
    await expect(page).toHaveURL(/#\/maps$/);
    await expect(page.getByRole("status")).toHaveText("3 mappe");
    const groups = page.locator(".px-maps-subject");
    await expect(groups.locator("h2")).toHaveText(["Fisica I", "Nessuna materia"]);
    await expect(groups.first().locator(".px-maps-card-title")).toHaveText(["Fisica I", "Moto rettilineo"]);
    await expect(groups.first().locator(".px-maps-card-origin")).toHaveText(["Tutta la materia", "Meccanica · Moto"]);
    await saveShot(page, "maps-subject/maps-by-subject.png");
    // The exam's map opens by its subject now; the one without a subject at its exam's address.
    await page.getByRole("link", { name: /^Moto rettilineo Meccanica · Moto/ }).click();
    await expect(page).toHaveURL(/#\/maps\/phys\/t-motion\?from=maps&map=m-motion$/);
    await expect(page.locator(".react-flow__node")).toHaveCount(3);
    await page.getByRole("complementary", { name: "Barra laterale" }).getByRole("link", { name: /^Mappe/ }).click();
    await page.getByRole("link", { name: /^Note sparse/ }).click();
    await expect(page).toHaveURL(/#\/plans\/p-loose\/map\/t-loose\?from=maps&map=m-loose$/);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);

    // A new map of one topic of the subject's exam opens by subject and topic.
    await page.getByRole("complementary", { name: "Barra laterale" }).getByRole("link", { name: /^Mappe/ }).click();
    await page.getByRole("button", { name: "Nuova mappa" }).click();
    await clickSettled(page, dialog.getByLabel("Materia"));
    await clickSettled(
      page,
      page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Fisica I · 1 mappa"]'),
    );
    await clickSettled(page, dialog.getByLabel("Argomento"));
    await expect(page.locator(".ant-select-dropdown:visible .ant-select-item-group")).toHaveText(["Meccanica"]);
    await clickSettled(
      page,
      page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Moto · 1 mappa"]'),
    );
    await clickSettled(page, dialog.getByRole("button", { name: "Apri la mappa" }));
    await expect(page).toHaveURL(/#\/maps\/phys\/t-motion\?from=maps$/);
    await expect(page.locator(".react-flow__node")).toHaveCount(3);

    // Now Fisica I has an exam: from the map of one of its topics the dialog offers the exam, optional and preselected
    // on the exam and topic that hold the map's topic.
    await page.getByRole("button", { name: "Crea flashcard da questa mappa" }).click();
    await expect(cards.locator(".px-mc-lead")).toHaveText("Vanno in Fisica I.");
    const picked = (id: string) => cards.locator(id).locator("xpath=ancestor::div[contains(@class,'ant-select')][1]");
    await expect(picked("#mc-plan")).toContainText("Meccanica");
    await expect(picked("#mc-topic")).toContainText("Moto");
    await expect(cards.getByText("Con l’esame contano anche nel suo percorso.")).toBeVisible();
    await saveShot(cards, "maps-subject/cards-with-exam.png");
    // "Nessun esame" takes the exam away again, and the cards can still be made.
    await cards.locator("#mc-plan").click();
    await clickSettled(
      page,
      page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Nessun esame"]'),
    );
    await expect(cards.locator("#mc-topic")).toHaveCount(0);
    await expect(cards.getByRole("button", { name: "Crea flashcard", exact: true })).toBeEnabled();
    await cards.getByRole("button", { name: "Annulla" }).click();
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

type Concept = string | [label: string, children: string[]];
/** One part of the topic's material as the model returns it: a root that names the part, then its concepts in two levels. */
function partReply(root: string, concepts: Concept[]) {
  const nodes: Array<{ id: string; label: string; parent: string | null; sources: string }> = [
    { id: "n0", label: root, parent: null, sources: "{{allPassages}}" },
  ];
  for (const concept of concepts) {
    const [label, children] = typeof concept === "string" ? [concept, []] : concept;
    const id = `n${nodes.length}`;
    nodes.push({ id, label, parent: "n0", sources: "{{allPassages}}" });
    for (const child of children)
      nodes.push({ id: `n${nodes.length}`, label: child, parent: id, sources: "{{allPassages}}" });
  }
  return { concepts: [], nodes, edges: [] };
}
// The first part has the most concepts, twelve at its first level, so it is the branch that does not fit the canvas.
const kinematics: Concept[] = [
  "Posizione e spostamento",
  ["Velocità", ["Velocità media", "Velocità istantanea"]],
  "Accelerazione",
  ["Moto rettilineo uniforme", ["Legge oraria"]],
  [
    "Moto uniformemente accelerato",
    [
      "Legge della velocità",
      "Legge dello spazio",
      "Caduta libera",
      "Spazio di frenata",
      "Velocità senza il tempo",
      "Lancio verso l’alto",
      "Accelerazione di gravità",
    ],
  ],
  "Moto circolare uniforme",
  "Moto parabolico",
  "Moto relativo",
  "Vettori",
  "Sistemi di riferimento",
  "Traiettoria",
  "Grafici del moto",
];
const dynamics: Concept[] = [
  ["Principi della dinamica", ["Inerzia", "Forza e accelerazione", "Azione e reazione"]],
  "Forza peso",
  ["Attrito", ["Attrito statico", "Attrito dinamico"]],
  "Forza elastica",
  // The same concept as in the kinematics part, in another spelling: it stays under Cinematica and takes this child.
  ["velocità", ["Velocità limite"]],
];
const energy: Concept[] = [
  "Lavoro e potenza",
  "Energia cinetica",
  ["Energia potenziale", ["Gravitazionale", "Elastica"]],
  "Conservazione dell’energia meccanica",
  [
    "Quantità di moto",
    ["Impulso", "Teorema dell’impulso", "Urti elastici", "Urti anelastici", "Conservazione della quantità di moto"],
  ],
  "Centro di massa",
];
const branches = [
  { name: "Cinematica", concepts: kinematics },
  { name: "Dinamica", concepts: dynamics },
  { name: "Energia e quantità di moto", concepts: energy },
];
/** The first-level labels each branch keeps once the same concept in two parts is one node. */
const under = (name: string) =>
  branches
    .find((branch) => branch.name === name)!
    .concepts.map((c) => (typeof c === "string" ? c : c[0]))
    .filter((label) => label !== "velocità");
/** The smallest label on screen, in px: each concept's font size times the canvas's zoom. */
const smallestLabel = (page: import("@playwright/test").Page) =>
  page.evaluate(() => {
    const zoom = new DOMMatrix(getComputedStyle(document.querySelector(".react-flow__viewport")!).transform).a;
    const sizes = [...document.querySelectorAll(".react-flow__node .px-markdown")].map(
      (label) => parseFloat(getComputedStyle(label).fontSize) * zoom,
    );
    return Math.min(...sizes);
  });
/** The label size the view may not go below: a concept is 14 px at the smallest text size setting's 0.94, so 11 px. */
const READABLE = 11;

test("one request makes one map, even when the topic's material is read in three parts", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-maps-parts-"));
  // Each part answers with a root that names what it covers, and "Velocità" is in two of them.
  const mapReplies = { concepts: branches.map((branch) => partReply(branch.name, branch.concepts)) };
  const app = await launchPyxis({
    userData,
    env: { PYXIS_E2E_MAP_REPLIES: JSON.stringify(mapReplies), PYXIS_E2E_MAP_DELAY: "1500" },
  });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    // Fifty passages of 2,000 characters are three parts of the model's reading: 24, 24 and 2.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "phys", name: "Fisica I" }]);
    seedSource(db, {
      id: "mazzoldi",
      title: "Mazzoldi",
      subjectId: "phys",
      document: { id: "mazzoldi-doc" },
      passages: Array.from({ length: 50 }, (_, i) => ({
        id: `pa-${i + 1}`,
        text: `Il concetto ${i + 1} descrive un moto e le sue grandezze. `.repeat(50).slice(0, 2000),
        section: "Moto",
      })),
    });
    seedPlan(db, { id: "p-mech", subjectId: "phys", title: "Meccanica", topics: [{ id: "t-motion", title: "Moto" }] });
    db.exec(
      "INSERT INTO topic_passages(topic_id,passage_id) SELECT 't-motion', id FROM passages WHERE source_id = 'mazzoldi'",
    );
    db.close();
    await page.reload();

    await page.getByText("Mappe", { exact: true }).click();
    await page.getByRole("button", { name: "Nuova mappa" }).click();
    const dialog = page.getByRole("dialog", { name: "Nuova mappa" });
    await dialog.getByLabel("Materia").click();
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Fisica I"]'));
    await clickSettled(page, dialog.getByLabel("Argomento"));
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Moto"]'));
    await clickSettled(page, dialog.getByRole("button", { name: "Crea la mappa" }));
    await expect(page).toHaveURL(/#\/maps\/phys\/t-motion\?from=maps$/);
    await expect(page.locator(".px-map-working")).toBeVisible();
    await expect(page.locator(".react-flow__node").first()).toBeVisible({ timeout: 60_000 });

    // Three model calls, one map: the topic's name at the root and each part's root as a main branch.
    const maps = (await page.evaluate(() =>
      window.pyxis.invoke("maps.list", { topicId: "t-motion" }),
    )) as Array<{ title: string; passageCount: number }>;
    expect(maps).toHaveLength(1);
    expect(maps[0]).toMatchObject({ title: "Moto", passageCount: 50 });
    const graph = (await page.evaluate(() =>
      window.pyxis.invoke("maps.open", { topicId: "t-motion" }),
    )) as { nodes: Array<{ id: string; label: string; parent: string | null }> };
    const root = graph.nodes.find((node) => node.parent === null)!;
    expect(root.label).toBe("Moto");
    const children = (id: string) => graph.nodes.filter((node) => node.parent === id).map((node) => node.label);
    expect(children(root.id)).toEqual(branches.map((branch) => branch.name));
    for (const branch of branches) {
      const node = graph.nodes.find((n) => n.label === branch.name)!;
      expect(children(node.id), branch.name).toEqual(under(branch.name));
    }
    // The concept the Dinamica part names in another spelling is one node, under Cinematica, with both parts' children.
    const speed = graph.nodes.find((node) => node.label === "Velocità")!;
    expect(children(speed.id)).toEqual(["Velocità media", "Velocità istantanea", "Velocità limite"]);
    expect(graph.nodes.filter((node) => node.label.toLowerCase() === "velocità")).toHaveLength(1);
    await expect(page.getByRole("heading", { level: 1, name: "Moto" })).toBeVisible();

    // So many concepts do not read at once, so it opens as the root and its main branches, folded below them, at a
    // size that reads: all of them in view, and the smallest label at 11 px or more on screen.
    const canvas = page.locator(".px-map-canvas");
    const inView = async (label: string) => {
      const node = (await page.getByRole("group", { name: label, exact: true }).boundingBox())!;
      const area = (await canvas.boundingBox())!;
      expect(node, label).toBeTruthy();
      expect(node.x, label).toBeGreaterThanOrEqual(area.x);
      expect(node.y, label).toBeGreaterThanOrEqual(area.y);
      expect(node.x + node.width, label).toBeLessThanOrEqual(area.x + area.width);
      expect(node.y + node.height, label).toBeLessThanOrEqual(area.y + area.height);
    };
    const shows = (labels: string[]) =>
      Promise.all(
        labels.map((label) =>
          expect.poll(async () => inView(label).then(() => true, () => false), { message: label }).toBe(true),
        ),
      );
    const names = branches.map((branch) => branch.name);
    await expect(page.locator(".react-flow__node")).toHaveCount(1 + names.length);
    await expect.poll(async () => page.locator(".react-flow__node").count()).toBe(1 + names.length);
    await shows(["Moto", ...names]);
    expect(await smallestLabel(page)).toBeGreaterThanOrEqual(READABLE);
    await saveShot(page, "maps-subject/merged-map.png");

    // The widest branch, Cinematica with twelve concepts, opens with itself and its first concepts in view and with
    // labels still readable. It may be taller than the canvas, so the student pans for the rest.
    const fold = (label: string) => page.getByRole("group", { name: label, exact: true }).locator(".px-concept-fold");
    await fold("Cinematica").dispatchEvent("click");
    await expect(fold("Cinematica")).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".react-flow__node")).toHaveCount(1 + names.length + 12);
    await shows(["Cinematica", ...under("Cinematica").slice(0, 3)]);
    expect(await smallestLabel(page)).toBeGreaterThanOrEqual(READABLE);
    await saveShot(page, "maps-subject/merged-map-branch-open.png");

    // A concept of the second level unfolds the same way: it and its first children come into view.
    const deep = "Moto uniformemente accelerato";
    await fold(deep).dispatchEvent("click");
    await expect(fold(deep)).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".react-flow__node")).toHaveCount(1 + names.length + 12 + 7);
    await shows([deep, "Legge della velocità", "Legge dello spazio", "Caduta libera"]);
    expect(await smallestLabel(page)).toBeGreaterThanOrEqual(READABLE);
    await saveShot(page, "maps-subject/merged-map-concept-open.png");

    // Flashcards from the map take its whole outline and go under the topic's exam.
    await page.getByRole("button", { name: "Crea flashcard da questa mappa" }).click();
    const cards = page.getByRole("dialog", { name: "Crea flashcard" });
    await expect(cards.getByLabel("Esame")).toBeEnabled();
    await cards.getByRole("button", { name: "Annulla" }).click();
    await expect(cards).toHaveCount(0);

    // Mappe lists it as a single tile, and the tile counts every concept of the merged map.
    await page.getByRole("complementary", { name: "Barra laterale" }).getByRole("link", { name: /^Mappe/ }).click();
    await expect(page.getByRole("status")).toHaveText("1 mappa");
    await expect(page.locator(".px-maps-subject").getByRole("link")).toHaveCount(1);
    await expect(page.locator(".px-maps-tile").first().locator(".px-maps-card-meta")).toHaveText(`${graph.nodes.length} concetti`);
    await saveShot(page, "maps-subject/merged-tile.png");
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a stopped build is not a failure, and the open page follows a build that is resumed elsewhere", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-maps-stopped-"));
  const mapReplies = { concepts: partReply("Moto", kinematics) };
  const app = await launchPyxis({
    userData,
    env: { PYXIS_E2E_MAP_REPLIES: JSON.stringify(mapReplies), PYXIS_E2E_MAP_DELAY: "4000" },
  });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "phys", name: "Fisica I" }]);
    seedSource(db, {
      id: "mazzoldi",
      title: "Mazzoldi",
      subjectId: "phys",
      document: { id: "mazzoldi-doc" },
      passages: [
        { id: "pa-1", text: "La velocità media è lo spostamento diviso il tempo impiegato.", section: "Moto" },
        { id: "pa-2", text: "L'accelerazione misura quanto cambia la velocità in un istante.", section: "Moto" },
      ],
    });
    seedPlan(db, { id: "p-mech", subjectId: "phys", title: "Meccanica", topics: [{ id: "t-motion", title: "Moto" }] });
    db.exec("INSERT INTO topic_passages(topic_id,passage_id) SELECT 't-motion', id FROM passages WHERE source_id = 'mazzoldi'");
    db.close();
    await page.reload();

    // The page carries the map's final name before any map exists, and while it is built.
    await page.evaluate(() => {
      location.hash = "#/maps/phys/t-motion";
    });
    await expect(page.getByRole("heading", { level: 1, name: "Moto" })).toBeVisible();
    await page.locator(".px-map-empty").getByRole("button", { name: "Crea la mappa" }).click();
    await expect(page.locator(".px-map-working")).toBeVisible();
    await expect(page.locator(".px-map-working").getByRole("status")).toHaveText("Creo la mappa «Moto»…");
    await expect(page.getByRole("heading", { level: 1, name: "Moto" })).toBeVisible();
    await saveShot(page, "maps-subject/building-title.png");

    // The student stops it, here in the app but not on this page, as Attività does.
    const jobId = await page.evaluate(async () => {
      const job = (await window.pyxis.invoke("maps.build", { topicId: "t-motion" })) as { jobId: string };
      await window.pyxis.invoke("jobs.cancel", { jobId: job.jobId });
      return job.jobId;
    });
    // It says the student stopped it, offers to resume it, and shows no failure.
    await expect(page.getByRole("heading", { name: "Hai fermato la creazione della mappa" })).toBeVisible();
    await expect(page.locator(".px-map-empty").getByRole("button", { name: "Riprendi" })).toBeVisible();
    await expect(page.getByText("Non sono riuscito a creare la mappa")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Crea la mappa" })).toHaveCount(0);
    await expectNoAxeViolations(page);
    await saveShot(page, "maps-subject/build-stopped.png");

    // Its own button resumes it; the student stops it once more.
    await page.locator(".px-map-empty").getByRole("button", { name: "Riprendi" }).click();
    await expect(page.locator(".px-map-working")).toBeVisible();
    await page.evaluate((id) => window.pyxis.invoke("jobs.cancel", { jobId: id }), jobId);
    await expect(page.getByRole("heading", { name: "Hai fermato la creazione della mappa" })).toBeVisible();

    // Resumed from outside the page: it picks up the running build and then the finished map, with no reload.
    await page.evaluate((id) => window.pyxis.invoke("jobs.resumeAll", { jobIds: [id] }), jobId);
    await expect(page.locator(".px-map-working")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Hai fermato la creazione della mappa" })).toHaveCount(0);
    await expect(page.locator(".react-flow__node").first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("heading", { level: 1, name: "Moto" })).toBeVisible();
    expect(await page.evaluate(() => window.pyxis.invoke("maps.list", { topicId: "t-motion" }))).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
