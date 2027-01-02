import { importPickedSource } from "./picked-source";
import { expect, test } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { animationsSettled, clickSettled } from "./settled";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import { seedSubjects } from "./seed";
import { drawingProblems } from "../fixtures/map-svg";
import { radialFixtures, storedGraph } from "../fixtures/maps";

test("MAP-05 large map: left-to-right layout, folding, quiet cross-links", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-check-"));
  const file = join(userData, "derivatives.ptsb");
  writeFileSync(
    file,
    makeBook({
      id: "calculus",
      title: "Analisi",
      chapters: [
        {
          title: "Derivate",
          text: "## p1 | Derivata\nLa derivata misura il cambiamento. La derivata di $x^2$ è $2x$.\n\n## p2 | Prodotto\nLa regola del prodotto deriva $fg$ come $f'g+fg'$.\n\n## p3 | Composizione\nLa regola della catena deriva $f(g(x))$ come $f'(g(x))g'(x)$. Una tangente descrive la variazione locale.\n",
        },
      ],
    }),
  );
  const planReplies = {
    topics: {
      topics: [
        {
          title: "Derivate",
          summary: "Regole di derivazione",
          subtopics: ["Prodotto", "Catena"],
          segmentIds: ["{{segment:0}}"],
        },
      ],
    },
    markdown: {
      markdown: "## Derivate\nLe derivate misurano il cambiamento [P1].",
    },
    questions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        stem: `Derivata ${i}`,
        options: ["2x", "x", "0", "1"],
        correct: 0,
        topicIndex: 0,
        passageIds: ["{{passage:0}}"],
        explanation: "La derivata di x al quadrato è 2x.",
      })),
    },
  };

  // Root, four chapters, then sections and leaves; long labels wrap, a few links cross branches.
  const total = Number(process.env.PYXIS_MAP_NODES ?? 25);
  const chapters = 4;
  const sections = Math.floor((total - 1 - chapters) / 2);
  const nodes: Array<{ id: string; label: string; parent: string | null }> = [
    {
      id: "n0",
      label: "Derivate: dal rapporto incrementale alle applicazioni",
      parent: null,
    },
  ];
  for (let i = 1; i < total; i++) {
    const parent =
      i <= chapters
        ? "n0"
        : i <= chapters + sections
          ? `n${1 + ((i - chapters - 1) % chapters)}`
          : `n${chapters + 1 + ((i - chapters - sections - 1) % sections)}`;
    nodes.push({
      id: `n${i}`,
      parent,
      label:
        i <= chapters
          ? `Capitolo ${i}: ${i % 2 ? "regole di derivazione" : "applicazioni"}`
          : i % 4 === 0
            ? `Teorema ${i}: enunciato con ipotesi, tesi e un esempio svolto passo per passo, $f'(x)$`
            : `Argomento ${i}`,
    });
  }
  const links = [
    ["n1", `n${total - 1}`, "stesso metodo"],
    ["n2", `n${chapters + 3}`, "applica il teorema"],
    [`n${chapters + 2}`, `n${total - 2}`, "caso particolare"],
  ] as const;
  // The reply is looked up by the first property of the map's schema.
  const mapReplies = {
    concepts: {
      concepts: [],
      nodes: nodes.map((node) => ({ ...node, sources: "{{allPassages}}" })),
      edges: [
        ...nodes.slice(1).map((node) => `${node.parent} -> ${node.id}: comprende`),
        ...links.map(([from, to, label]) => `${from} -> ${to}: ${label}`),
      ],
    },
  };

  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify(planReplies),
    PYXIS_E2E_MAP_REPLIES: process.env.PYXIS_LIVE_MAP
      ? undefined
      : JSON.stringify(mapReplies),
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    // Hidden windows on Windows and Linux can stall CSS/JS motion mid-way (stuck modal leave, half-faded colors); the app honors this setting.
    await page.emulateMedia({ reducedMotion: "reduce" });
    // How many levels a map opens with follows the window's size.
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
    await fromChiediToExams(page);
    const source = (await importPickedSource(page, app, file)) as {
      sourceId: string;
    };
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(() =>
              window.pyxis.invoke("sources.list", {}),
            )) as Array<{ id: string; status: string }>
          ).find((s) => s.id === source.sourceId)?.status,
      )
      .toBe("ready");
    const created = (await page.evaluate(
      (sourceId) =>
        window.pyxis.invoke("plans.create", {
          title: "Analisi",
          sourceIds: [sourceId],
        }),
      source.sourceId,
    )) as { planId: string };
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(
              (planId) => window.pyxis.invoke("plans.build", { planId }),
              created.planId,
            )) as { state: string }
          ).state,
      )
      .toBe("succeeded");
    const plan = (await page.evaluate(
      (planId) => window.pyxis.invoke("plans.read", { planId }),
      created.planId,
    )) as { topics: Array<{ id: string }> };
    const input = { planId: created.planId, topicId: plan.topics[0]!.id };
    await page.evaluate(({ planId, topicId }) => {
      window.location.hash = `/plans/${planId}/map/${topicId}`;
    }, input);
    await page.getByRole("button", { name: "Crea la mappa", exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(
              (input) => window.pyxis.invoke("maps.build", input),
              input,
            )) as { state: string }
          )?.state,
        { timeout: 120_000 },
      )
      .toBe("succeeded");
    const maps = (await page.evaluate(
      (input) => window.pyxis.invoke("maps.list", input),
      input,
    )) as Array<{ id: string; model?: string }>;
    expect(maps.length).toBeGreaterThan(0);

    const view = async () =>
      page.locator(".react-flow__viewport").evaluate((el) => {
        const m = new DOMMatrix(getComputedStyle(el).transform);
        return { x: m.e, y: m.f, zoom: m.a };
      });
    const boxes = async () => {
      const found = await page.locator(".react-flow__node").evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            id: (el as HTMLElement).dataset.id!,
            x: r.x,
            y: r.y,
            w: r.width,
            h: r.height,
          };
        }),
      );
      return found;
    };
    await expect(page.locator(".react-flow__node").first()).toBeVisible();
    // The layout waits for every node to be measured, then the view opens once and stays put.
    let seen = "";
    await expect
      .poll(async () => {
        const next = JSON.stringify([await view(), (await boxes()).length]);
        const settled = next === seen;
        seen = next;
        return settled;
      })
      .toBe(true);
    // It opens at a readable zoom, never bigger than its own size, with the levels that fit; "Apri tutto" shows the rest.
    const zoom = (await view()).zoom;
    expect(zoom).toBeGreaterThanOrEqual(0.85 - 0.001);
    expect(zoom).toBeLessThanOrEqual(1);
    const opening = (await boxes()).length;
    expect(opening).toBeLessThan(total);
    await openAll(page);
    await expect(page.locator(".react-flow__node")).toHaveCount(total);
    const opened = await view();
    // Under the title: the exam's icon and link, a dot, then the hint, all centred on one line.
    const line = page.locator(".px-map-sub");
    await expect(line).toHaveText(/^Analisi·clicca un concetto/);
    const middles = await line.evaluate((p) =>
      [...p.querySelectorAll("svg, a > span, :scope > span")].map((el) => {
        const box = el.getBoundingClientRect();
        return box.top + box.height / 2;
      }),
    );
    expect(middles).toHaveLength(4);
    expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(1);
    const placed = await boxes();
    const root = placed.find((box) => box.id === "n0")!;
    // Root on the left, every depth column to the right of it.
    for (const box of placed)
      if (box.id !== "n0") expect(box.x).toBeGreaterThan(root.x + root.w);
    // Real gaps: no two nodes touch, and the columns of a map too big for its canvas are at least 60px apart at zoom 1.
    for (const a of placed)
      for (const b of placed) {
        if (a.id >= b.id) continue;
        const apartX = a.x + a.w <= b.x || b.x + b.w <= a.x;
        const apartY = a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apartX || apartY, `${a.id} overlaps ${b.id}`).toBe(true);
      }
    const gaps = placed
      .filter((a) => a.id !== "n0")
      .map((a) =>
        Math.min(
          ...placed.filter((b) => b.x < a.x - 1).map((b) => a.x - (b.x + b.w)),
        ),
      );
    expect(Math.min(...gaps) / opened.zoom).toBeGreaterThanOrEqual(60 - 0.5);
    const text = page.locator(".px-concept-node .px-markdown").first();
    expect(
      await text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
    ).toBeGreaterThanOrEqual(14);
    // Tree edges carry no label; cross-links stay quiet until an end is selected.
    await expect(page.locator(".px-cross-edge")).toHaveCount(links.length);
    await expect(page.locator(".px-cross-label")).toHaveCount(0);
    await page.locator('.react-flow__node[data-id="n2"]').focus();
    await expect(page.locator(".px-cross-label")).toHaveText(
      "applica il teorema",
    );
    await page.locator(".react-flow__pane").click({ position: { x: 4, y: 4 } });
    await expect(page.locator(".px-cross-label")).toHaveCount(0);
    // Folding hides a whole branch and the chevron says how many nodes it holds.
    const before = placed.length;
    const fold = page.locator(
      '.react-flow__node[data-id="n1"] .px-concept-fold',
    );
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await fold.dispatchEvent("click");
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    // The branch slides back into n1 and fades before it leaves the map.
    await expect.poll(async () => (await boxes()).length).toBeLessThan(before);
    // Folding and unfolding move the map in one motion. Every change the map makes to a node is recorded as it
    // happens, without page timers, which a hidden test window may hold back for seconds: where it is, its size, its
    // opacity, whether it is selected and how visible its link handles are. The record ends with the map's own signals,
    // once it has stopped moving and shows the expected number of nodes.
    type Spot = { x: number; y: number };
    type Sample = Spot & { at: number; w: number; h: number; o: number; selected: boolean; handles: number; moving: boolean; label: number };
    await page.evaluate(`window.__recordMotion = (until) => new Promise((done) => {
      const canvas = document.querySelector(".px-map-canvas");
      const count = () => document.querySelectorAll(".react-flow__node").length;
      const before = count();
      const track = {};
      const start = performance.now();
      const record = () => {
        const at = performance.now() - start;
        const moving = canvas.hasAttribute("data-moving");
        const shown = document.querySelector(".px-cross-label");
        const label = shown ? Number(shown.style.opacity || 1) : -1;
        for (const node of document.querySelectorAll(".react-flow__node")) {
          // A spot near 0 can read as 1e-14px, so the number may carry an exponent.
          const match = /translate\\(([-+\\d.e]+)px,\\s*([-+\\d.e]+)px\\)/.exec(node.style.transform);
          const handles = Math.max(0, ...[...node.querySelectorAll(".react-flow__handle")].map((h) => Number(getComputedStyle(h).opacity)));
          (track[node.dataset.id] ??= []).push({
            x: Number(match[1]), y: Number(match[2]), at, moving, handles, label,
            w: node.offsetWidth, h: node.offsetHeight,
            o: Number(node.style.opacity || 1), selected: node.classList.contains("selected"),
          });
        }
      };
      record();
      let moved = false;
      const settled = () => !canvas.hasAttribute("data-moving") && (until === "fewer" ? count() < before : count() > before);
      window.__motion = { moved: () => moved, nodes: count, before, stop: () => watch.disconnect() };
      const watch = new MutationObserver(() => {
        record();
        if (canvas.hasAttribute("data-moving")) moved = true;
        if ((moved || !window.matchMedia("(prefers-reduced-motion: no-preference)").matches) && settled()) {
          watch.disconnect();
          done(track);
        }
      });
      watch.observe(canvas, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "data-moving", "class"] });
    })`);
    // A fold that never settles must fail here, saying which signal never came, rather than at the test's time limit.
    // The limit runs in the test, where timers aren't held back.
    const recordMotion = async (until: "fewer" | "more", act: () => Promise<void>) => {
      const sampling = page.evaluate(`window.__recordMotion(${JSON.stringify(until)})`) as Promise<Record<string, Sample[]>>;
      await act();
      let limit: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        sampling,
        new Promise<never>((_, fail) => {
          limit = setTimeout(() => {
            void page
              .evaluate(`(() => { const r = window.__motion; r.stop(); return { moved: r.moved(), nodes: r.nodes(), before: r.before, moving: !!document.querySelector(".px-map-canvas[data-moving]") }; })()`)
              .then((state) => fail(new Error(`The map never settled within 10 s: ${JSON.stringify(state)}`)), fail);
          }, 10_000);
        }),
      ]).finally(() => clearTimeout(limit));
    };
    const away = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
    // Where a node sits tucked inside n1 in the same sample: its left edge on n1's right edge, centred on n1. A branch
    // grows out of there and folds back into it.
    const tucked = (track: Record<string, Sample[]>, spot: Sample) => {
      const n1 = track["n1"]!.find((s) => s.at === spot.at)!;
      return { x: n1.x + n1.w, y: n1.y + (n1.h - spot.h) / 2 };
    };
    // What every fold and unfold keeps to: nodes that stay on the map head straight for their end and never step
    // back, link handles stay hidden while nodes slide under the pointer, and n1's selection doesn't change.
    const checkMotion = (track: Record<string, Sample[]>) => {
      const last = track["n1"]!.at(-1)!.at;
      for (const [id, spots] of Object.entries(track)) {
        if (spots.at(-1)!.at !== last) continue;
        const end = spots.at(-1)!;
        spots.slice(1).forEach((spot, i) => {
          expect(away(spot, end), `${id} steps back at ${Math.round(spot.at)} ms`).toBeLessThanOrEqual(away(spots[i]!, end) + 0.5);
        });
      }
      for (const [id, spots] of Object.entries(track))
        for (const spot of spots)
          if (spot.moving) expect(spot.handles, `${id} shows its handles at ${Math.round(spot.at)} ms`).toBe(0);
      expect(new Set(track["n1"]!.map((spot) => spot.selected)).size, "n1's selection changes").toBe(1);
    };
    // Unfolding grows the branch out of n1: each new node first shows tucked inside n1 and ends farther out.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const unfolded = await recordMotion("more", () => fold.dispatchEvent("click"));
    await expect(page.locator(".react-flow__node")).toHaveCount(before);
    const grown = Object.entries(unfolded).filter(([, spots]) => spots[0]!.at > unfolded["n1"]![0]!.at);
    expect(grown.length).toBeGreaterThan(0);
    for (const [id, spots] of grown) {
      expect(away(spots[0]!, tucked(unfolded, spots[0]!)), `${id} grows out of n1`).toBeLessThan(24);
      expect(spots[0]!.o, `${id} fades in`).toBeLessThan(1);
      expect(away(spots.at(-1)!, tucked(unfolded, spots.at(-1)!)), `${id} ends a column farther out`).toBeGreaterThan(60 - 0.5);
    }
    checkMotion(unfolded);
    // Folding with a real click, as a person does, with the pointer over n1 as its siblings slide. Each node of the
    // branch stays in sight while it slides into n1, and the last time it shows it is inside n1, faded out, in the same
    // frame that puts n1 at its end. That last frame doesn't depend on how many frames the screen managed before it.
    // n6 is selected, so its link to n23, which folds away with the branch, shows its label; the label fades with it.
    await page.locator('.react-flow__node[data-id="n6"]').focus();
    await expect(page.locator(".px-cross-label")).toHaveText("caso particolare");
    const closed = await recordMotion("fewer", () => fold.click({ timeout: 10_000 }));
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    const last = closed["n1"]!.at(-1)!.at;
    const gone = Object.entries(closed).filter(([, spots]) => spots.at(-1)!.at < last);
    expect(gone.length).toBeGreaterThan(0);
    for (const [id, spots] of gone) {
      const moved = spots.findIndex((spot) => spot.x !== spots[0]!.x || spot.y !== spots[0]!.y);
      expect(moved, `${id} moves before it leaves`).toBeGreaterThan(0);
      // Timed from the sample where the map says it moves, which comes before the motion's first frame, so a stalled
      // frame can't shorten it.
      const began = spots.find((spot) => spot.moving)!;
      expect(spots.at(-1)!.at - began.at, `${id} stays while it slides`).toBeGreaterThan(150);
      const end = spots.at(-1)!;
      const n1 = closed["n1"]!.find((spot) => spot.at === end.at)!;
      expect(away(n1, closed["n1"]!.at(-1)!), `${id} last shows when n1 has ended`).toBeLessThan(0.5);
      expect(away(end, tucked(closed, end)), `${id} ends inside n1`).toBeLessThan(24);
      expect(end.o, `${id} has faded out`).toBe(0);
    }
    expect(closed["n23"]!.at(-1)!.label, "the label of n23's link fades out with n23").toBe(0);
    checkMotion(closed);
    await expect(page.locator(".px-map-canvas[data-moving]")).toHaveCount(0);
    await fold.dispatchEvent("click");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".react-flow__node")).toHaveCount(before);
    await expect(page.locator(".px-map-canvas[data-moving]")).toHaveCount(0);
    // With reduced motion the map cuts: a new node enters where it ends.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await fold.dispatchEvent("click");
    await expect.poll(async () => (await boxes()).length).toBeLessThan(before);
    const cut = await recordMotion("more", () => fold.dispatchEvent("click"));
    const entered = Object.values(cut).filter((spots) => spots[0]!.at > cut["n1"]![0]!.at);
    expect(entered.length).toBeGreaterThan(0);
    for (const spots of entered) expect(away(spots[0]!, spots.at(-1)!)).toBeLessThan(1);
    expect(Object.values(cut).every((spots) => spots.every((spot) => !spot.moving))).toBe(true);
    for (const [language, theme] of [
      ["it", "dark"],
      ["it", "light"],
      ["en", "dark"],
      ["en", "light"],
    ] as const) {
      await page.evaluate(
        async ({ language, theme }) => {
          localStorage.setItem("pyxis.lang", language);
          await window.pyxis.setAppearance(theme);
        },
        { language, theme },
      );
      await page.reload();
      await expect(page.locator(".react-flow__node")).toHaveCount(opening);
      await animationsSettled(page);
      await saveShot(page, `map-large-${total}-${language}-${theme}-1280.png`);
      await expectNoAxeViolations(page);
    }
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

/** The concept boxes on screen, in screen pixels. */
async function conceptBoxes(page: Page) {
  return page.locator(".react-flow__node").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { id: (el as HTMLElement).dataset.id!, x: r.x, y: r.y, w: r.width, h: r.height };
    }),
  );
}
/** Every pair of concept boxes that intersect, as "a×b". */
async function overlapping(page: Page) {
  const boxes = await conceptBoxes(page);
  const found: string[] = [];
  for (const [i, a] of boxes.entries())
    for (const b of boxes.slice(i + 1))
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) found.push(`${a.id}×${b.id}`);
  return found;
}
/** Waits until the map has stopped moving and its view and boxes hold still. */
async function mapAtRest(page: Page) {
  await expect(page.locator(".px-map-canvas[data-moving]")).toHaveCount(0);
  let seen = "";
  await expect
    .poll(async () => {
      const next = JSON.stringify([
        await page.locator(".react-flow__viewport").evaluate((el) => getComputedStyle(el).transform),
        await conceptBoxes(page),
      ]);
      const still = next === seen;
      seen = next;
      return still;
    })
    .toBe(true);
}
/** Opens every branch from the line in the canvas's corner, which shows the whole map. */
async function openAll(page: Page) {
  await page.locator(".px-map-levels").getByRole("button", { name: /^(Apri tutto|Open all)$/ }).click();
  await mapAtRest(page);
}
/** The concepts and fold buttons not wholly inside the canvas, or under its tools. */
async function outOfSight(page: Page) {
  return page.locator(".px-map-canvas").evaluate((element) => {
    const canvas = element.getBoundingClientRect();
    // The line about the levels is there only on a map with some closed.
    const tools = [...element.querySelectorAll(".px-map-strip, .px-map-levels")].map((tool) => tool.getBoundingClientRect());
    return [...element.querySelectorAll<HTMLElement>(".react-flow__node, .px-concept-fold")]
      .filter((item) => {
        const box = item.getBoundingClientRect();
        const cut = box.left < canvas.left || box.top < canvas.top || box.right > canvas.right || box.bottom > canvas.bottom;
        return cut || tools.some((tool) => box.right > tool.left && box.left < tool.right && box.bottom > tool.top && box.top < tool.bottom);
      })
      .map((item) => item.closest<HTMLElement>(".react-flow__node")!.dataset.id);
  });
}
const viewZoom = (page: Page) =>
  page.locator(".react-flow__viewport").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);

test("MAP-11 radial layout: no overlaps, readable fit, folding, switch back and Annulla", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-radial-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    // The five fixture maps, all of one subject with no exam.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "cinema", name: "Cinema" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-cinema','cinema',?,'general',1)").run(
      JSON.stringify({
        version: 1,
        maps: Object.entries(radialFixtures).map(([id, map]) => ({
          id,
          title: map.title,
          passageIds: [],
          grounding: "general",
          graph: storedGraph(map),
        })),
      }),
    );
    db.close();
    const open = async (id: string) => {
      await page.evaluate((id) => {
        location.hash = `/maps/cinema?from=maps&map=${id}`;
      }, id);
      await page.reload();
      await expect(page.locator(".react-flow__node").first()).toBeVisible();
      await mapAtRest(page);
    };
    const layout = (name: string) => page.getByRole("radio", { name, exact: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await open("filmHistory");
    const branches = radialFixtures.filmHistory.nodes.filter((node) => node.parent === "root");
    await expect(page.locator(".react-flow__node")).toHaveCount(1 + branches.length);
    await layout("Radiale").click();
    await expect(layout("Radiale")).toHaveAttribute("aria-checked", "true");
    await mapAtRest(page);
    // Labels stay readable: the view never opens below the smallest zoom, so 14 px text shows at 11 px or more.
    await expect(page.locator(".react-flow__node")).toHaveCount(1 + branches.length);
    expect(await overlapping(page)).toEqual([]);
    expect(await viewZoom(page)).toBeGreaterThanOrEqual(0.85 - 1e-3);
    const text = page.locator('.react-flow__node[data-id="b2"] .px-markdown');
    const fontSize = await text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontSize * (await viewZoom(page))).toBeGreaterThanOrEqual(11);
    await openAll(page);
    await expect(page.locator(".react-flow__node")).toHaveCount(radialFixtures.filmHistory.nodes.length);
    expect(await overlapping(page)).toEqual([]);
    // The root in the middle of the canvas, every main branch around it.
    const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
    const placed = await conceptBoxes(page);
    const root = placed.find((box) => box.id === "root")!;
    expect(Math.abs(root.x + root.w / 2 - (canvas.x + canvas.width / 2))).toBeLessThan(canvas.width / 4);
    expect(Math.abs(root.y + root.h / 2 - (canvas.y + canvas.height / 2))).toBeLessThan(canvas.height / 4);
    // Links outside the hierarchy show only while an end is selected, with their label.
    await expect(page.locator(".px-cross-edge")).toHaveCount(0);
    await page.locator('.react-flow__node[data-id="b3"]').focus();
    await expect(page.locator(".px-cross-edge")).toHaveCount(1);
    await expect(page.locator(".px-cross-label")).toHaveText("ispira");
    await page.locator(".react-flow__pane").click({ position: { x: 4, y: 4 } });
    await expect(page.locator(".px-cross-edge")).toHaveCount(0);

    // Folding Hollywood classica hides its five concepts and keeps the rest apart; unfolding brings them back.
    const fold = page.locator('.react-flow__node[data-id="b2"] .px-concept-fold');
    await fold.dispatchEvent("click");
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".react-flow__node")).toHaveCount(radialFixtures.filmHistory.nodes.length - 5);
    await mapAtRest(page);
    expect(await overlapping(page)).toEqual([]);
    await fold.dispatchEvent("click");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".react-flow__node")).toHaveCount(radialFixtures.filmHistory.nodes.length);
    await mapAtRest(page);
    expect(await overlapping(page)).toEqual([]);

    // Back to the tree, then Annulla brings the radial layout back.
    await layout("Albero").click();
    await expect(layout("Albero")).toHaveAttribute("aria-checked", "true");
    await mapAtRest(page);
    const tree = await conceptBoxes(page);
    const treeRoot = tree.find((box) => box.id === "root")!;
    for (const box of tree) if (box.id !== "root") expect(box.x).toBeGreaterThan(treeRoot.x + treeRoot.w);
    await page.getByRole("button", { name: "Annulla", exact: true }).click();
    await expect(layout("Radiale")).toHaveAttribute("aria-checked", "true");
    await mapAtRest(page);
    expect(await overlapping(page)).toEqual([]);

    // The switch moves every concept from its place in the tree to its place in the radial layout.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await layout("Albero").click();
    await mapAtRest(page);
    const from = new Map((await conceptBoxes(page)).map((box) => [box.id, box]));
    const moving = page.evaluate(
      () =>
        new Promise<number>((done) => {
          const canvas = document.querySelector(".px-map-canvas")!;
          let frames = 0;
          const watch = new MutationObserver(() => {
            if (canvas.hasAttribute("data-moving")) frames++;
            else if (frames) {
              watch.disconnect();
              done(frames);
            }
          });
          watch.observe(canvas, { subtree: true, attributes: true, attributeFilter: ["style", "data-moving"] });
        }),
    );
    await layout("Radiale").click();
    expect(await moving).toBeGreaterThan(1);
    await mapAtRest(page);
    const to = await conceptBoxes(page);
    expect(to.filter((box) => Math.hypot(box.x - from.get(box.id)!.x, box.y - from.get(box.id)!.y) > 40).length).toBeGreaterThan(10);
    expect(await overlapping(page)).toEqual([]);
    await page.emulateMedia({ reducedMotion: "reduce" });

    // Every fixture in both layouts: Italian dark at 1280, and English light at 960 with large text. No two concepts
    // touch in the radial layout, which opens at a readable zoom.
    for (const [language, theme, width, textSize] of [
      ["it", "dark", 1280, "md"],
      ["en", "light", 960, "lg"],
    ] as const) {
      await page.evaluate(
        async ({ language, theme, textSize }) => {
          localStorage.setItem("pyxis.lang", language);
          await window.pyxis.setAppearance(theme);
          await window.pyxis.invoke("profile.save", { dyslexia: false, textSize });
        },
        { language, theme, textSize },
      );
      await page.setViewportSize({ width, height: 800 });
      for (const id of Object.keys(radialFixtures)) {
        for (const kind of ["radial", "tree"] as const) {
          await page.evaluate(
            ({ id, kind }) => window.pyxis.invoke("maps.layout", { subjectId: "cinema", mapId: id, layout: kind }),
            { id, kind },
          );
          await open(id);
          if (kind === "radial") {
            expect(await overlapping(page), `${id} at ${width}`).toEqual([]);
            expect(await viewZoom(page)).toBeGreaterThanOrEqual(0.85 - 1e-3);
          }
          await animationsSettled(page);
          await saveShot(page, `map-${id}-${kind}-${language}-${theme}-${width}${textSize === "lg" ? "-large" : ""}.png`);
        }
      }
    }
    await expectNoAxeViolations(page);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("MAP-13 Adatta la mappa brings the whole large map into the window, radial and tree, at both window sizes", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-fit-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    // The 25-concept map, which opens at a readable zoom and then needs far less to be shown whole.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "cinema", name: "Cinema" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-cinema','cinema',?,'general',1)").run(
      JSON.stringify({
        version: 1,
        maps: (["radial", "tree"] as const).map((kind) => ({
          id: kind,
          title: radialFixtures.filmHistory.title,
          passageIds: [],
          grounding: "general",
          graph: storedGraph(radialFixtures.filmHistory, kind),
        })),
      }),
    );
    db.close();
    const fit = page.getByRole("button", { name: "Adatta la mappa" });
    for (const [width, height] of [
      [960, 640],
      [1280, 800],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const kind of ["radial", "tree"] as const) {
        const where = `${kind} at ${width}`;
        await page.evaluate((id) => {
          location.hash = `/maps/cinema?from=maps&map=${id}`;
        }, kind);
        await page.reload();
        await expect(page.locator(".react-flow__node").first()).toBeVisible();
        await mapAtRest(page);
        const outside = async () => {
          const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
          return (await conceptBoxes(page))
            .filter((box) => box.x < canvas.x || box.y < canvas.y || box.x + box.w > canvas.x + canvas.width || box.y + box.h > canvas.y + canvas.height)
            .map((box) => box.id);
        };
        // The page opens at a readable zoom, with the branches closed. With all of them open the map needs far less.
        const before = await viewZoom(page);
        await openAll(page);
        await expect(page.locator(".react-flow__node"), where).toHaveCount(radialFixtures.filmHistory.nodes.length);
        await fit.click();
        await mapAtRest(page);
        expect(await outside(), `${where} after Adatta la mappa`).toEqual([]);
        expect(await viewZoom(page), where).toBeLessThan(before);
        // Pressed again with the whole map in view, it leaves the view where it is.
        const fitted = await page.locator(".react-flow__viewport").evaluate((el) => getComputedStyle(el).transform);
        await fit.click();
        await mapAtRest(page);
        expect(await page.locator(".react-flow__viewport").evaluate((el) => getComputedStyle(el).transform), where).toBe(fitted);
        // Zoomed in and moved off, the button brings the whole map back.
        await page.locator(".react-flow__pane").hover();
        await page.keyboard.down("Meta");
        await page.mouse.wheel(0, -600);
        await page.keyboard.up("Meta");
        await mapAtRest(page);
        expect(await outside(), `${where} zoomed in`).not.toEqual([]);
        await fit.click();
        await mapAtRest(page);
        expect(await outside(), `${where} after Adatta la mappa from a zoomed view`).toEqual([]);
      }
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("MAP-14 a map opens whole and centred at every window size, says how many levels show, and saves nothing", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-opening-"));
  let db: DatabaseSync | undefined;
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    // A small map that fits any window, one with labels cut short in a narrow window, and one of 41 concepts on three levels.
    const small = {
      title: "Dinamica",
      nodes: [
        { id: "root", parent: null, label: "Dinamica" },
        { id: "m", parent: "root", label: "Massa $m$" },
        { id: "f", parent: "root", label: "Forza $F = ma$" },
        { id: "f1", parent: "f", label: "Attrito" },
        { id: "f2", parent: "f", label: "Peso" },
      ],
      links: [{ from: "f1", to: "f2", label: "si oppone a" }],
    };
    const labels = {
      title: "Cinematica",
      nodes: [
        { id: "root", parent: null, label: "Cinematica del punto materiale" },
        { id: "p", parent: "root", label: "Posizione, spostamento e legge oraria" },
        { id: "v", parent: "root", label: "Velocità $v = \\dot x$" },
        { id: "a", parent: "root", label: "Accelerazione" },
        { id: "v1", parent: "v", label: "Velocità media" },
        { id: "a1", parent: "a", label: "Moto uniformemente accelerato in una dimensione" },
      ],
      links: [],
    };
    const big = {
      title: "Meccanica",
      nodes: [
        { id: "root", parent: null as string | null, label: "Meccanica" },
        ...["Cinematica", "Dinamica", "Energia", "Urti"].flatMap((label, a) => [
          { id: `a${a}`, parent: "root", label },
          ...[0, 1, 2].flatMap((b) => [
            { id: `a${a}b${b}`, parent: `a${a}`, label: `Legge ${b + 1}` },
            ...[0, 1].map((c) => ({ id: `a${a}b${b}c${c}`, parent: `a${a}b${b}`, label: `Esempio ${c + 1} della legge ${b + 1}` })),
          ]),
        ]),
      ],
      links: [],
    };
    db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "phys", name: "Fisica" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-phys','phys',?,'general',1)").run(
      JSON.stringify({
        version: 1,
        maps: Object.entries({ small, labels, big }).map(([id, map]) => ({ id, title: map.title, passageIds: [], grounding: "general", graph: storedGraph(map) })),
      }),
    );
    const stored = () => (db!.prepare("SELECT graph_json FROM maps WHERE id = 'row-phys'").get() as { graph_json: string }).graph_json;
    const saved = stored();
    const open = async (id: string) => {
      await page.evaluate((id) => {
        location.hash = `/maps/phys?from=maps&map=${id}`;
      }, id);
      await page.reload();
      await expect(page.locator(".react-flow__node").first()).toBeVisible();
      await mapAtRest(page);
    };
    const nodes = page.locator(".react-flow__node");
    const line = page.locator(".px-map-levels");
    const fold = (id: string) => page.locator(`.react-flow__node[data-id="${id}"] .px-concept-fold`);
    for (const [width, height] of [
      [640, 640],
      [960, 640],
      [1280, 800],
    ] as const) {
      await page.setViewportSize({ width, height });
      const where = `${width}x${height}`;
      // The small map is whole, at most at its own size, and has no line in the corner.
      await open("small");
      await expect(nodes, where).toHaveCount(small.nodes.length);
      await expect(line, where).toHaveCount(0);
      expect(await outOfSight(page), where).toEqual([]);
      expect(await viewZoom(page), where).toBeLessThanOrEqual(1);
      const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
      const boxes = await conceptBoxes(page);
      const middle = (Math.min(...boxes.map((box) => box.x)) + Math.max(...boxes.map((box) => box.x + box.w))) / 2;
      expect(Math.abs(middle - (canvas.x + canvas.width / 2)), `${where}: centred`).toBeLessThan(2);
      // The dashed link between two concepts of one column goes round them on the right, not behind them.
      const ends = boxes.filter((box) => box.id === "f1" || box.id === "f2");
      const bend = await page.locator(".px-cross-edge path").first().evaluate((path: SVGPathElement) => {
        const at = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
        return at.x;
      });
      expect(ends, where).toHaveLength(2);
      expect(bend, `${where}: the link's bend`).toBeGreaterThan(Math.max(...ends.map((box) => box.x + box.w)));

      // The big one closes its deepest levels until it fits at a readable zoom, and says so.
      await open("big");
      await expect(nodes, where).toHaveCount(5);
      await expect(line, where).toHaveText("Mostro 1 livello su 3 · 41 concettiApri tutto");
      await expect(fold("a0"), where).toHaveText("9");
      expect(await outOfSight(page), where).toEqual([]);
      expect(await viewZoom(page), where).toBeGreaterThanOrEqual(0.85 - 1e-3);
      expect(await viewZoom(page), where).toBeLessThanOrEqual(1);
      await saveShot(page, `maps-opening/big-${where}.png`);
    }

    // A map nobody has moved follows the window: made smaller, it is still whole and centred.
    await open("small");
    await page.setViewportSize({ width: 640, height: 640 });
    await expect
      .poll(async () => {
        const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
        const boxes = await conceptBoxes(page);
        const middle = (Math.min(...boxes.map((box) => box.x)) + Math.max(...boxes.map((box) => box.x + box.w))) / 2;
        return Math.abs(middle - (canvas.x + canvas.width / 2));
      })
      .toBeLessThan(2);
    expect(await outOfSight(page)).toEqual([]);
    // Labels cut short by a narrow window close no level, as long as the column under the root reads whole.
    await open("labels");
    await expect(nodes).toHaveCount(labels.nodes.length);
    await expect(line).toHaveCount(0);
    expect(await outOfSight(page)).toEqual([]);
    expect(await viewZoom(page)).toBeGreaterThanOrEqual(0.85 - 1e-3);
    await saveShot(page, "maps-opening/labels-640x640.png");
    // A low window closes one. Made larger, its concepts grow with it, and the view fits them at the width they have now.
    await page.setViewportSize({ width: 640, height: 520 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open("labels");
    await expect(line).toHaveText(/^Mostro 1 livello su 2/);
    await page.setViewportSize({ width: 1100, height: 720 });
    await expect(nodes).toHaveCount(labels.nodes.length);
    await expect.poll(() => outOfSight(page)).toEqual([]);
    await mapAtRest(page);
    expect(await outOfSight(page)).toEqual([]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await open("big");

    // Opening one branch leaves the others closed.
    await fold("a1").click();
    await expect(fold("a1")).toHaveAttribute("aria-expanded", "true");
    await mapAtRest(page);
    await expect(nodes).toHaveCount(8);
    for (const id of ["a0", "a2", "a3", "a1b0"]) await expect(fold(id)).toHaveAttribute("aria-expanded", "false");
    await expect(line).toBeVisible();

    // "Apri tutto" shows all of it at the zoom that takes, and the same line leads back to the readable view.
    await openAll(page);
    await expect(nodes).toHaveCount(big.nodes.length);
    await expect(line).toHaveText(/^41 concetti, zoom \d+%Torna alla vista leggibile$/);
    expect(await outOfSight(page)).toEqual([]);
    await line.getByRole("button", { name: "Torna alla vista leggibile" }).click();
    await mapAtRest(page);
    await expect(nodes).toHaveCount(5);
    expect(await outOfSight(page)).toEqual([]);
    await expectNoAxeViolations(page);

    // Another map opened from there has an opening view of its own, and so does the first one on the way back.
    await openAll(page);
    for (const [id, count, levels] of [["small", small.nodes.length, []], ["big", 5, [/^Mostro 1 livello su 3/]]] as const) {
      await page.evaluate((id) => {
        location.hash = `/maps/phys?from=maps&map=${id}`;
      }, id);
      await expect(line, id).toHaveText([...levels]);
      await expect(nodes, id).toHaveCount(count);
      await mapAtRest(page);
      await expect(nodes.first(), id).toBeVisible();
      expect(await outOfSight(page), id).toEqual([]);
    }

    // A concept the keyboard reaches comes out from under the line in the corner, where dragging the canvas had left it.
    const first = page.locator('.react-flow__node[data-id="a0"]');
    const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
    const hidden = (await first.boundingBox())!.y - canvas.y - 4;
    await page.mouse.move(canvas.x + 20, canvas.y + canvas.height - 40);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 20, canvas.y + canvas.height - 40 - hidden, { steps: 8 });
    await page.mouse.up();
    expect((await first.boundingBox())!.y - canvas.y).toBeLessThan(20);
    await page.locator('.react-flow__node[data-id="root"]').focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
    await expect.poll(async () => (await first.boundingBox())!.y - canvas.y).toBeGreaterThanOrEqual(40);

    // It was only the view: the map in the database is the one that was there.
    expect(stored()).toBe(saved);

    // While the opening view is worked out nothing shows, the concepts included.
    const opening = await page.locator(".px-map-canvas").evaluate((element) => {
      element.classList.add("is-opening");
      const seen = getComputedStyle(element.querySelector(".react-flow__node")!).visibility;
      element.classList.remove("is-opening");
      return seen;
    });
    expect(opening).toBe("hidden");

    await openAll(page);
    // An edit made with the whole map open keeps it on screen, at the zoom that now takes.
    const wide = await viewZoom(page);
    await page.locator('.react-flow__node[data-id="a0"]').click();
    await page.keyboard.press("Delete");
    await expect(nodes).toHaveCount(big.nodes.length - 10);
    await expect.poll(() => viewZoom(page)).toBeGreaterThan(wide + 0.01);
    await mapAtRest(page);
    expect(await outOfSight(page)).toEqual([]);
    await page.getByRole("button", { name: "Annulla", exact: true }).first().click();
    await expect(nodes).toHaveCount(big.nodes.length);
    await expect.poll(() => viewZoom(page)).toBeCloseTo(wide, 2);
    await mapAtRest(page);
    expect(await outOfSight(page)).toEqual([]);

    // The line in the corner goes with the last closed branch, also when the branch itself is deleted.
    await fold("a0").click();
    await mapAtRest(page);
    await expect(line).toHaveText(/^Mostro/);
    await page.locator('.react-flow__node[data-id="a0"]').focus();
    await page.keyboard.press("Delete");
    await expect(nodes).toHaveCount(big.nodes.length - 10);
    await expect(line).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    if (db?.isOpen) db.close();
    await app.close();
    removeTestFolder(userData);
  }
});

/** Concepts whose names are as long as a real map's: a root with seven main branches, or twelve, of three concepts each. */
const mechanics = [
  ["Grandezze fisiche, unità di misura, cifre e propagazione delle incertezze", "Sistema internazionale e analisi dimensionale", "Cifre significative e arrotondamento", "Errore assoluto, relativo e propagazione"],
  ["Cinematica del punto materiale: moto rettilineo, parabolico e circolare", "Moto uniformemente accelerato e caduta libera", "Moto parabolico: gittata e tempo di volo", "Moto circolare: velocità angolare e accelerazione centripeta"],
  ["Le tre leggi di Newton, i sistemi di riferimento e le forze apparenti", "Principio d'inerzia e riferimenti inerziali", "Seconda legge e diagramma di corpo libero", "Forza centrifuga e forza di Coriolis"],
  ["Forze di attrito, tensione dei fili e piano inclinato", "Attrito statico e dinamico", "Tensione e carrucola ideale", "Scomposizione del peso sul piano inclinato"],
  ["Lavoro, energia cinetica, forze conservative e conservazione dell'energia", "Teorema dell'energia cinetica", "Energia potenziale gravitazionale ed elastica", "Lavoro dell'attrito ed energia dissipata"],
  ["Quantità di moto, impulso, urti elastici e anelastici in una dimensione", "Teorema dell'impulso", "Urto elastico: velocità finali", "Urto completamente anelastico e pendolo balistico"],
  ["Momento angolare, momento d'inerzia e dinamica dei corpi rigidi", "Momento di una forza ed equilibrio", "Teorema di Huygens-Steiner", "Rotolamento senza strisciamento"],
  ["Oscillazioni armoniche, pendolo semplice e risonanza di un sistema forzato", "Massa e molla: periodo e pulsazione", "Oscillazioni smorzate", "Curva di risonanza"],
  ["Gravitazione universale, leggi di Keplero e velocità di fuga da un pianeta", "Campo ed energia gravitazionale", "Orbite circolari e terza legge", "Satellite geostazionario"],
  ["Centro di massa, sistemi di punti materiali e teoremi di König", "Moto del centro di massa", "Forze interne e forze esterne", "Energia cinetica di un sistema"],
  ["Statica dei fluidi: pressione, legge di Stevino e spinta di Archimede", "Principio di Pascal e torchio idraulico", "Barometro di Torricelli", "Condizione di galleggiamento"],
  ["Dinamica dei fluidi ideali: portata, teorema di Bernoulli e tubo di Venturi", "Equazione di continuità", "Teorema di Torricelli", "Viscosità e regime laminare"],
] as const;
const mechanicsMap = (branches: number) => ({
  title: "Meccanica classica",
  nodes: [
    { id: "root", parent: null as string | null, label: "Meccanica classica: dal punto materiale al corpo rigido" },
    ...mechanics.slice(0, branches).flatMap(([label, ...under], i) => [
      { id: `b${i}`, parent: "root", label },
      ...under.map((label, j) => ({ id: `b${i}c${j}`, parent: `b${i}`, label })),
    ]),
  ],
  links: [
    { from: "b0", to: "b6", label: "si misura con" },
    { from: "b3c0", to: "b4c2", label: "dissipa" },
  ],
});

test("MAP-15 a first level that does not fit gets wider, or becomes a column, and chips count what is still out of view", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-forms-"));
  let db: DatabaseSync | undefined;
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    // The third is one the student arranged: a concept dragged to the left of the first level, under the root.
    const [seven, twelve] = [mechanicsMap(7), mechanicsMap(12)];
    const arranged = storedGraph(seven);
    arranged.nodes = arranged.nodes.map((node) => (node.id === "b6" ? { ...node, x: 0, y: 420, pinned: true } : node));
    const graphs = {
      seven: storedGraph(seven),
      twelve: storedGraph(twelve),
      arranged,
      radial: storedGraph(seven, "radial"),
      drop: storedGraph(seven),
    };
    db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "phys", name: "Fisica" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-phys','phys',?,'sources',1)").run(
      JSON.stringify({
        version: 1,
        maps: Object.entries(graphs).map(([id, graph]) => ({ id, title: seven.title, passageIds: [], grounding: "sources", graph })),
      }),
    );
    const stored = () => (db!.prepare("SELECT graph_json FROM maps WHERE id = 'row-phys'").get() as { graph_json: string }).graph_json;
    const saved = stored();
    const open = async (id: string) => {
      await page.evaluate((id) => {
        location.hash = `/maps/phys?from=maps&map=${id}`;
      }, id);
      await page.reload();
      await expect(page.locator(".react-flow__node").first()).toBeVisible();
      await mapAtRest(page);
    };
    const fold = (id: string) => page.locator(`.react-flow__node[data-id="${id}"] .px-concept-fold`);
    const chip = (side: string) => page.locator(`.px-map-chip.is-${side}`);
    const chips = page.locator(".px-map-chip");
    const box = async (id: string) => (await conceptBoxes(page)).find((box) => box.id === id)!;
    /** The concepts that are not whole inside the canvas, between the levels line and the band of the tools. */
    const cutConcepts = async () => {
      const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
      return (await conceptBoxes(page))
        .filter((box) => box.x < canvas.x - 1 || box.x + box.w > canvas.x + canvas.width + 1 || box.y < canvas.y + 39 || box.y + box.h > canvas.y + canvas.height - 55)
        .map((box) => box.id);
    };

    // On a Mac the window's top strip and the wider folded sidebar take some of the page, so the window is that much larger:
    // what fits in the canvas is the same everywhere.
    const sized = async (width: number) => {
      const top = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--top-height")));
      await page.setViewportSize({ width, height: 800 + top });
      const folded = page.locator(".px-side[data-folded]");
      // The sidebar folds by itself up to 1099 px (`NARROW` in Sidebar.tsx), a moment after the window changed size.
      await expect(folded).toHaveCount(width <= 1099 ? 1 : 0);
      if (width > 1099) return;
      const side = await folded.evaluate((element) => parseFloat(getComputedStyle(element).getPropertyValue("--side-width")));
      if (side !== 76) await page.setViewportSize({ width: width + side - 76, height: 800 + top });
    };
    // In a wide window the concepts get wider, so the seven branches show whole at their own size.
    for (const width of [1280, 960]) {
      await sized(width);
      await open("seven");
      await expect(page.locator(".react-flow__node")).toHaveCount(8);
      expect(await outOfSight(page), `${width}`).toEqual([]);
      expect(await overlapping(page), `${width}`).toEqual([]);
      expect(await viewZoom(page), `${width}`).toBeGreaterThanOrEqual(0.97);
      expect((await box("b0")).w, `${width}`).toBeGreaterThan(280);
      await expect(chips).toHaveCount(0);
      await saveShot(page, `maps-forms/seven-${width}.png`);
      // An opened branch keeps the whole map in view where it still reads.
      await fold("b3").click();
      await expect(page.locator(".react-flow__node")).toHaveCount(11);
      await mapAtRest(page);
      expect(await outOfSight(page), `${width}, a branch open`).toEqual([]);
      expect(await overlapping(page), `${width}, a branch open`).toEqual([]);
      expect(await viewZoom(page)).toBeGreaterThanOrEqual(0.85 - 1e-3);
      await saveShot(page, `maps-forms/seven-${width}-open.png`);
    }

    // The links outside the hierarchy count in what the fit button shows, the one that swings out past the last column too.
    await openAll(page);
    await page.getByRole("button", { name: "Adatta la mappa" }).click();
    await mapAtRest(page);
    const crossLinks = page.locator(".px-cross-edge path.react-flow__edge-path");
    await expect(crossLinks).toHaveCount(2);
    const reach = await crossLinks.evaluateAll((paths) => {
      const canvas = document.querySelector(".px-map-canvas")!.getBoundingClientRect();
      return Math.max(...paths.map((path) => path.getBoundingClientRect().right)) - canvas.right;
    });
    expect(reach).toBeLessThanOrEqual(0);

    // In a narrow window the tree turns: the root on top and its branches in a column under it, each a step in.
    await sized(640);
    await open("seven");
    expect(await outOfSight(page)).toEqual([]);
    expect(await overlapping(page)).toEqual([]);
    expect(await viewZoom(page)).toBeGreaterThanOrEqual(0.85 - 1e-3);
    const rows = (await conceptBoxes(page)).filter((box) => box.id !== "root");
    const top = await box("root");
    for (const row of rows) {
      expect(row.y).toBeGreaterThan(top.y + top.h);
      expect(row.x).toBeCloseTo(rows[0]!.x, 0);
      expect(row.x).toBeGreaterThan(top.x);
    }
    await saveShot(page, "maps-forms/seven-640.png");
    await fold("b3").click();
    await expect(page.locator(".react-flow__node")).toHaveCount(11);
    await mapAtRest(page);
    // Too tall to read whole now: the branch and its concepts are in view, under it, and a chip counts the rest.
    const cut = await cutConcepts();
    for (const id of ["b3", "b3c0", "b3c1", "b3c2"]) expect(cut).not.toContain(id);
    expect((await box("b3c0")).x).toBeGreaterThan((await box("b3")).x);
    expect(await overlapping(page)).toEqual([]);
    const said = async () => {
      let sum = 0;
      for (const text of await chips.allInnerTexts()) sum += /Un altro/.test(text) ? 1 : Number(/\d+/.exec(text)![0]);
      return sum;
    };
    expect(cut.length).toBeGreaterThan(0);
    expect(await said()).toBe(cut.length);
    await saveShot(page, "maps-forms/seven-640-open.png");

    // A map with too many branches starts at its first concept at the smallest size that reads, with the count of the rest.
    await sized(960);
    await open("twelve");
    expect(await viewZoom(page)).toBeCloseTo(0.85, 2);
    const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
    expect((await box("b0")).y - canvas.y).toBeCloseTo(40, 0);
    await expect(chips).toHaveCount(1);
    const below = (await cutConcepts()).length;
    await expect(chip("down")).toHaveText(`Altri ${below} concetti`);
    await expect(chip("down")).toHaveAccessibleName(`Altri ${below} concetti sotto`);
    await saveShot(page, "maps-forms/twelve-960.png");
    await expectNoAxeViolations(page);
    // Its press brings the next ones, down to the last, and the keyboard is not left nowhere when it goes.
    await chip("down").focus();
    for (let press = 0; press < 4 && (await chip("down").count()); press++) {
      await page.keyboard.press("Enter");
      await mapAtRest(page);
    }
    await expect(chip("down")).toHaveCount(0);
    expect(await cutConcepts()).not.toContain("b11");
    await expect(chip("up")).toBeVisible();
    await expect(page.getByRole("button", { name: "Adatta la mappa" })).toBeFocused();
    await saveShot(page, "maps-forms/twelve-960-end.png");
    // The student is left there when the window changes size.
    const there = await viewZoom(page);
    await sized(1000);
    await mapAtRest(page);
    expect(await viewZoom(page)).toBe(there);
    await expect(chip("up")).toBeVisible();

    // A wheel zoom moves the count with the view.
    await page.locator(".react-flow__pane").hover({ position: { x: 5, y: 300 } });
    await page.keyboard.down("Meta");
    await page.mouse.wheel(0, 900);
    await page.keyboard.up("Meta");
    await expect(chips).toHaveCount(0);

    // A radial map that cannot fit opens on its root, with a chip at each side it goes on past.
    await sized(640);
    await open("radial");
    expect(await viewZoom(page)).toBeCloseTo(0.85, 2);
    expect(await cutConcepts()).not.toContain("root");
    expect(await said()).toBe((await cutConcepts()).length);
    await expect(chip("left")).toBeVisible();
    await expect(chip("right")).toBeVisible();
    await saveShot(page, "maps-forms/radial-640.png");
    // To the tree and back in this window: the column, then the rings.
    await page.getByRole("radio", { name: "Albero" }).click();
    await mapAtRest(page);
    expect(await outOfSight(page)).toEqual([]);
    await page.getByRole("button", { name: "Annulla", exact: true }).click();
    await mapAtRest(page);
    await expect(page.getByRole("radio", { name: "Radiale" })).toHaveAttribute("aria-checked", "true");
    expect(await overlapping(page)).toEqual([]);
    expect(await viewZoom(page)).toBeCloseTo(0.85, 2);
    // Undoing the switch leaves "Ripeti" with something to redo, so the stored map is compared before the next change.
    expect(JSON.parse(stored()).maps.map((map: { graph: { nodes: unknown } }) => map.graph.nodes)).toEqual(
      JSON.parse(saved).maps.map((map: { graph: { nodes: unknown } }) => map.graph.nodes),
    );

    // The arranged map keeps the concept where the student put it, left of the others and under the root, at every width.
    for (const width of [1280, 960, 640]) {
      await sized(width);
      await open("arranged");
      const [dragged, other, root] = [await box("b6"), await box("b5"), await box("root")];
      expect(dragged.x + dragged.w, `${width}`).toBeLessThan(other.x + other.w);
      expect(dragged.x, `${width}`).toBeLessThan(other.x);
      expect(dragged.y, `${width}`).toBeGreaterThan(root.y + root.h);
      expect(await overlapping(page), `${width}`).toEqual([]);
      // A chip at the side stands clear of the concepts where there is room for it.
      for (const side of ["left", "right"]) {
        if (!(await chip(side).count())) continue;
        const at = (await chip(side).boundingBox())!;
        const over = (await conceptBoxes(page)).filter(
          (box) => box.x < at.x + at.width && box.x + box.w > at.x && box.y < at.y + at.height && box.y + box.h > at.y,
        );
        expect(over.map((box) => box.id), `${width}, ${side}`).toEqual([]);
      }
      await saveShot(page, `maps-forms/arranged-${width}.png`);
    }

    // A concept dropped in the column stays where it was dropped, there and after a reload, and Annulla takes it back.
    await open("drop");
    const from = await box("b2");
    await page.mouse.move(from.x + 20, from.y + from.h / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + 26, from.y + from.h / 2 + 3, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => JSON.parse(stored()).maps.find((map: { id: string }) => map.id === "drop").graph.nodes.find((node: { id: string }) => node.id === "b2").pinned).toBe(true);
    await mapAtRest(page);
    // The view centres the map again when it opens, so the place is read against a concept that did not move.
    const fromRoot = async () => {
      const [at, root] = [await box("b2"), await box("root")];
      return { x: at.x - root.x, y: at.y - root.y };
    };
    const dropped = await fromRoot();
    expect(Math.abs((await box("b2")).x - from.x)).toBeGreaterThan(1);
    await open("drop");
    expect((await fromRoot()).x).toBeCloseTo(dropped.x, 0);
    expect((await fromRoot()).y).toBeCloseTo(dropped.y, 0);
    await page.getByRole("button", { name: "Annulla", exact: true }).click();
    await expect.poll(async () => Math.abs((await box("b2")).x - (await box("b1")).x)).toBeLessThan(1);

    // A window that changes size while a branch is open keeps the branch and takes the form of its new size.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await sized(1280);
    await open("seven");
    await fold("b3").click();
    await mapAtRest(page);
    await sized(640);
    await expect.poll(async () => (await box("b0")).y > (await box("root")).y + (await box("root")).h).toBe(true);
    await mapAtRest(page);
    await expect(fold("b3")).toHaveAttribute("aria-expanded", "true");
    expect(await overlapping(page)).toEqual([]);
    await sized(1280);
    await expect.poll(async () => (await box("b0")).x > (await box("root")).x + (await box("root")).w).toBe(true);
    await mapAtRest(page);
    await expect(fold("b3")).toHaveAttribute("aria-expanded", "true");
    expect(await outOfSight(page)).toEqual([]);
    // The links end at the concepts' edges after the widths changed.
    const ends = await page.evaluate(() => {
      const root = document.querySelector('.react-flow__node[data-id="root"]')!.getBoundingClientRect();
      const [path] = [...document.querySelectorAll<SVGPathElement>(".px-tree-edge .react-flow__edge-path")];
      const at = path!.getPointAtLength(0).matrixTransform(path!.getScreenCTM()!);
      return Math.abs(at.x - root.right);
    });
    expect(ends).toBeLessThan(6);
    expect(errors).toEqual([]);
  } finally {
    if (db?.isOpen) db.close();
    await app.close();
    removeTestFolder(userData);
  }
});

/**
 * The ends of the hierarchy's links that do not touch their concept, as "from→to: how far, in pixels", and the concepts
 * on screen that no link leads to.
 */
async function looseLinks(page: Page) {
  return page.locator(".px-map-canvas").evaluate((canvas) => {
    const paths = [...canvas.querySelectorAll<SVGPathElement>(".px-tree-edge .react-flow__edge-path")];
    const linked = new Set(paths.map((path) => (JSON.parse(path.closest<SVGElement>(".react-flow__edge")!.dataset.id!) as string[])[1]));
    const alone = [...canvas.querySelectorAll<HTMLElement>(".react-flow__node")]
      .map((node) => node.dataset.id!)
      .filter((id) => id !== "root" && !linked.has(id));
    const loose = paths.flatMap((path) => {
      const ends = JSON.parse(path.closest<SVGElement>(".react-flow__edge")!.dataset.id!) as [string, string];
      const points = [0, path.getTotalLength()].map((at) => path.getPointAtLength(at).matrixTransform(path.getScreenCTM()!));
      const far = (id: string) => {
        const box = canvas.querySelector(`.react-flow__node[data-id="${id}"]`)!.getBoundingClientRect();
        return Math.min(
          ...points.map((at) =>
            Math.hypot(Math.max(box.left - at.x, 0, at.x - box.right), Math.max(box.top - at.y, 0, at.y - box.bottom)),
          ),
        );
      };
      const gaps = ends.map((id) => Math.round(far(id)));
      return gaps.some((gap) => gap > 4) ? [`${ends.join("→")}: ${gaps.join(", ")}`] : [];
    });
    return [...loose, ...alone.map((id) => `no link to ${id}`)];
  });
}

test("MAP-16 every link still reaches its concept after a switch of layout, and the chips count only what is cut", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-switch-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const graphs = { twelve: storedGraph(mechanicsMap(12)), seven: storedGraph(mechanicsMap(7)), rings: storedGraph(mechanicsMap(12), "radial") };
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "phys", name: "Fisica" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-phys','phys',?,'sources',1)").run(
      JSON.stringify({
        version: 1,
        maps: Object.entries(graphs).map(([id, graph]) => ({ id, title: "Meccanica classica", passageIds: [], grounding: "sources", graph })),
      }),
    );
    db.close();
    // The concepts change width with the layout while they move to their new places, so the motion is on.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    for (const width of [1280, 640]) {
      await page.setViewportSize({ width, height: 860 });
      for (const id of ["twelve", "seven", "rings"]) {
        await page.evaluate((id) => {
          location.hash = `/maps/phys?from=maps&map=${id}`;
        }, id);
        await page.reload();
        await expect(page.locator(".react-flow__node").first()).toBeVisible();
        await mapAtRest(page);
        const rest = async (where: string) => {
          await mapAtRest(page);
          expect(await looseLinks(page), `${id} at ${width}, ${where}`).toEqual([]);
        };
        await rest("as it opens");
        const names = id === "rings" ? ["Albero", "Radiale", "Albero", "Radiale"] : ["Radiale", "Albero", "Radiale"];
        for (const [turn, name] of names.entries()) {
          await page.getByRole("radio", { name }).click();
          await expect(page.getByRole("radio", { name })).toHaveAttribute("aria-checked", "true");
          await rest(`switch ${turn + 1} to ${name}`);
        }
        if (id === "twelve") await saveShot(page, `maps-switch/twelve-${width}.png`);
        // The switch back, by Annulla, is a change of layout too.
        await page.getByRole("button", { name: "Annulla", exact: true }).click();
        await expect(page.getByRole("radio", { name: "Albero" })).toHaveAttribute("aria-checked", "true");
        await rest("after Annulla");
      }
    }
    // A branch whole inside the frame is not counted, however near the frame's edge it is.
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.evaluate(() => {
      location.hash = "/maps/phys?from=maps&map=twelve";
    });
    await page.reload();
    await expect(page.locator(".react-flow__node").first()).toBeVisible();
    await mapAtRest(page);
    await page.getByRole("radio", { name: "Radiale" }).click();
    await expect(page.getByRole("radio", { name: "Radiale" })).toHaveAttribute("aria-checked", "true");
    await mapAtRest(page);
    const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
    const pastSide = async () =>
      (await conceptBoxes(page)).filter((box) => box.x < canvas.x - 1 || box.x + box.w > canvas.x + canvas.width + 1).map((box) => box.id);
    // The student drags the map until the first branch that is whole at the left stands 5 px inside the frame.
    const before = await pastSide();
    const near = (await conceptBoxes(page)).filter((box) => !before.includes(box.id)).sort((a, b) => a.x - b.x)[0]!;
    const by = canvas.x + 5 - near.x;
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + 90);
    await page.mouse.down();
    await page.mouse.move(canvas.x + canvas.width / 2 + by, canvas.y + 90, { steps: 6 });
    await page.mouse.up();
    await mapAtRest(page);
    expect((await conceptBoxes(page)).find((box) => box.id === near.id)!.x - canvas.x).toBeCloseTo(5, 0);
    const cut = await pastSide();
    expect(cut).not.toContain(near.id);
    await saveShot(page, "maps-switch/twelve-1280-dragged.png");
    let counted = 0;
    for (const side of ["left", "right"])
      for (const text of await page.locator(`.px-map-chip.is-${side}`).allInnerTexts())
        counted += /^(Un|1) /.test(text.trim()) ? 1 : Number(/\d+/.exec(text)![0]);
    expect(counted).toBe(cut.length);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("MAP-12 exporting a radial map as SVG draws the picture the page shows", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-radial-export-"));
  const saved = join(userData, "export.bin");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_SAVE: saved } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const fixtures = { filmHistory: radialFixtures.filmHistory, physics: radialFixtures.physics };
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "cinema", name: "Cinema" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-cinema','cinema',?,'general',1)").run(
      JSON.stringify({
        version: 1,
        maps: Object.entries(fixtures).map(([id, map]) => ({
          id,
          title: map.title,
          passageIds: [],
          grounding: "general",
          graph: storedGraph(map, "radial"),
        })),
      }),
    );
    db.close();
    for (const [id, map] of Object.entries(fixtures)) {
      await page.evaluate((id) => {
        location.hash = `/maps/cinema?from=maps&map=${id}`;
      }, id);
      await page.reload();
      await expect(page.locator(".react-flow__node").first()).toBeVisible();
      await mapAtRest(page);
      rmSync(saved, { force: true });
      await page.getByRole("button", { name: "Altro", exact: true }).click();
      await clickSettled(page, page.getByRole("menuitem", { name: "Esporta" }));
      await clickSettled(page, page.getByRole("menuitem", { name: "Mappa intera SVG" }));
      await expect.poll(() => existsSync(saved), { timeout: 30_000 }).toBe(true);
      await expect(page.getByText("File salvato")).toBeVisible();
      // The file is the whole map, unfolded, drawn from the radial plan: no two boxes touch, no link passes behind a
      // box that is not one of its ends, and the root is in the middle.
      const svg = readFileSync(saved, "utf8");
      const graph = storedGraph(map, "radial");
      const problems = drawingProblems(svg, graph);
      expect(problems.overlaps, id).toEqual([]);
      expect(problems.behind, id).toEqual([]);
      expect(problems.rootOffset.x, id).toBeLessThan(0.1);
      expect(problems.rootOffset.y, id).toBeLessThan(0.1);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
