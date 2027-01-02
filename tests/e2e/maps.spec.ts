import { importPickedSource } from "./picked-source";
import { expect, test } from "@playwright/test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import type { ConceptGraph } from "../../src/shared/concept-map";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { SHOTS, saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { atRest, clickSettled } from "./settled";

test("MAP-01 through MAP-04 saved positions, model patch, keyboard and screen PNG", async () => {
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
  const labels = [
    "Derivate",
    "Tasso di variazione",
    "$f(x)=x^2$",
    "$f'(x)=2x$",
    "Regola del prodotto",
    "Composizione",
    "Tangente",
    "Variazione locale",
  ];
  // The reply is looked up by the first property of the map's schema.
  const mapReplies = {
    concepts: {
      concepts: [],
      nodes: labels.map((label, i) => ({
        id: `n${i}`,
        label,
        parent: i ? "n0" : null,
        sources: "{{allPassages}}",
      })),
      edges: labels
        .slice(1)
        .map((_, i) => `n0 -> n${i + 1}: comprende`),
    },
    ops: {
      ops: [
        {
          op: "add_node",
          id: "chain",
          label: "Regola della catena",
          parent: "n0",
        },
        { op: "rename", id: "n1", label: "Tasso istantaneo" },
      ],
    },
  };
  // Esporta > Solo quello che vedi saves through the same dialog as the other exports, which the seam answers with this path.
  const output = join(userData, "map-export.png");
  const env = {
    PYXIS_E2E_SAVE: output,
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
    const current = { ...input, mapId: maps[0]!.id };
    const graph = () =>
      page.evaluate(
        (input) => window.pyxis.invoke("maps.open", input),
        current,
      ) as Promise<ConceptGraph>;
    const initial = await graph();
    expect(initial.nodes.length).toBeGreaterThanOrEqual(8);
    await expect(page.locator(".react-flow__node")).toHaveCount(
      initial.nodes.length,
    );
    const nodeId = initial.nodes.find((n) => n.parent)!.id;
    const actual = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
    // React Flow measures nodes and fits the view after they mount; drag only once the box stops moving.
    let seen = "";
    await expect
      .poll(async () => {
        const next = JSON.stringify(await actual.boundingBox());
        const settled = next !== "null" && next === seen;
        seen = next;
        return settled;
      })
      .toBe(true);
    const box = await actual.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box!.x + box!.width / 2 + 55,
      box!.y + box!.height / 2 + 35,
      { steps: 8 },
    );
    await page.mouse.up();
    await expect
      .poll(
        async () => (await graph()).nodes.find((n) => n.id === nodeId)?.pinned,
      )
      .toBe(true);
    const pinned = (await graph()).nodes.find((n) => n.id === nodeId)!;
    // The layout sits in the tools on the canvas, a choice of two, and changing it keeps the focus on the choice.
    const canvasTools = page.getByRole("toolbar", { name: "Strumenti della mappa" });
    await expect(canvasTools.getByRole("radio", { name: "Albero" })).toHaveAttribute("aria-checked", "true");
    await canvasTools.getByRole("radio", { name: "Radiale" }).click();
    await expect(canvasTools.getByRole("radio", { name: "Radiale" })).toHaveAttribute("aria-checked", "true");
    await expect(canvasTools.getByRole("radio", { name: "Radiale" })).toBeFocused();
    await expect.poll(async () => (await graph()).layout).toBe("radial");
    // The drag belongs to the tree: the radial layout places the concept itself, and the tree has it back at its place.
    const dragged = async () => (await graph()).nodes.find((n) => n.id === nodeId);
    expect(await dragged()).toMatchObject({ pinned: false });
    await canvasTools.getByRole("radio", { name: "Albero" }).click();
    await expect.poll(async () => (await graph()).layout).toBe("tree");
    expect(await dragged()).toMatchObject({ x: pinned.x, y: pinned.y, pinned: true });
    await canvasTools.getByRole("radio", { name: "Radiale" }).click();
    await expect.poll(async () => (await graph()).layout).toBe("radial");
    await page.reload();
    await expect(page.locator(".react-flow__node")).toHaveCount(
      initial.nodes.length,
    );
    // The map opens inside the shell, under Mappe, with no close button of its own.
    await expect(page.getByRole("complementary", { name: "Barra laterale" }).getByRole("link", { name: /^Mappe/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByRole("button", { name: "Chiudi" })).toHaveCount(0);
    // Under the map, nothing selected gives a hint; a concept gives its sources, Chiedi and the edit buttons.
    const foot = page.locator(".px-map-foot");
    await expect(foot).toContainText(
      "Clicca un concetto per vedere le sue fonti e modificarlo.",
    );
    await expect(foot.getByRole("toolbar")).toHaveCount(0);
    await page.locator('.react-flow__node[data-id="n4"]').click();
    await expect(foot.locator(".px-map-node-label")).toHaveText(
      "Regola del prodotto",
    );
    const tools = foot.getByRole("toolbar", { name: "Strumenti del concetto" });
    for (const tool of [
      "Aggiungi un ramo",
      "Rinomina nodo",
      "Collega nodi",
      "Colore del nodo",
      "Elimina ramo",
    ])
      await expect(tools.getByRole("button", { name: tool })).toBeEnabled();
    // Enter in the rename dialog's one field does what its confirming button does, and the name goes back the same way.
    for (const name of ["Regola del prodotto, riscritta", "Regola del prodotto"]) {
      await tools.getByRole("button", { name: "Rinomina nodo" }).click();
      const rename = page.getByRole("dialog", { name: "Rinomina nodo" });
      await rename.getByRole("textbox", { name: "Testo del nodo" }).fill(name);
      await page.keyboard.press("Enter");
      await expect(rename).toHaveCount(0);
      await expect(foot.locator(".px-map-node-label")).toHaveText(name);
    }
    await saveShot(page, "m10-map-selected.png");
    // The source opens beside the map on that passage, without leaving the map; Esc closes it and focus goes back.
    const mapUrl = page.url();
    const sourceButton = foot.getByRole("button", { name: "Analisi", exact: true });
    await sourceButton.click();
    const panel = page.getByRole("complementary", { name: /Analisi/ });
    await expect(panel.locator(".source-viewer-paragraph.is-current")).toBeVisible();
    await saveShot(page, "m10-map-source.png");
    await expect(sourceButton).toHaveAttribute("aria-expanded", "true");
    expect(page.url()).toBe(mapUrl);
    await expect(page.locator(".react-flow__node")).toHaveCount(initial.nodes.length);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(sourceButton).toBeFocused();
    await expect(sourceButton).toHaveAttribute("aria-expanded", "false");
    await foot.getByRole("button", { name: "Chiedi", exact: true }).click();
    await expect(page).toHaveURL(/#\/ask\/[^/?]+$/);
    await page.goBack();
    await expect(page.locator(".react-flow__node")).toHaveCount(
      initial.nodes.length,
    );
    // Flashcards from the map start from its outline, under the map's exam and topic.
    await page
      .getByRole("button", { name: "Crea flashcard da questa mappa" })
      .click();
    const cards = page.getByRole("dialog", { name: "Crea flashcard" });
    await expect(cards.getByText("Dalla mappa")).toBeVisible();
    await expect(cards.locator(".px-mc-source p")).toContainText(
      "Derivate - Tasso di variazione",
    );
    await cards.getByRole("button", { name: "Annulla" }).click();
    await expect(cards).toHaveCount(0);
    await page
      .locator(".px-map-composer input")
      .fill("aggiungi un ramo sulla regola della catena");
    const before = await graph();
    await page.locator(".px-map-composer button").click();
    await expect
      .poll(async () => (await graph()).nodes.length, { timeout: 90_000 })
      .toBeGreaterThan(before.nodes.length);
    // The last AI change stays under the map with its own Annulla until something else changes the map.
    const change = page.locator(".px-map-change");
    if (!process.env.PYXIS_LIVE_MAP)
      await expect(change).toContainText(
        "Ho modificato la mappa come hai chiesto.",
      );
    await saveShot(page, "m10-map-change.png");
    await change.getByRole("button", { name: "Annulla", exact: true }).click();
    await expect(change).toHaveCount(0);
    await expect.poll(async () => (await graph()).nodes).toEqual(before.nodes);
    await expect(page.locator(".px-map-composer input")).toBeEnabled();
    await expect(page.locator(".react-flow__node")).toHaveCount(
      before.nodes.length,
    );
    await expect
      .poll(async () => {
        await actual.focus();
        return actual.evaluate((el) => el === document.activeElement);
      })
      .toBe(true);
    await expect(actual).toHaveClass(/selected/);
    // Something else can take focus right after the node does (the composer re-enables after the undo),
    // and then the arrow goes to it; take focus back and press again until the node moves.
    await expect(async () => {
      await actual.focus();
      await expect(actual).toBeFocused({ timeout: 1000 });
      await page.keyboard.press("ArrowRight");
      await expect
        .poll(
          async () => (await graph()).nodes.find((n) => n.id === nodeId)?.x,
          { timeout: 2000 },
        )
        .not.toBe(before.nodes.find((n) => n.id === nodeId)?.x);
    }).toPass({ timeout: 20000 });
    // Opening a source above moved the view to show its concept, and on a short window that can leave
    // this one above the canvas, under the page header. The student brings the whole map back with the fit button.
    await page.getByRole("button", { name: "Adatta la mappa" }).click();
    await actual.click();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await clickSettled(page, page.getByRole("dialog").getByRole("button", { name: "Annulla" }));
    for (const [language, theme, width] of [
      ["it", "dark", 1280],
      ["it", "light", 960],
      ["en", "dark", 1280],
      ["en", "light", 960],
    ] as const) {
      await page.evaluate(
        async ({ language, theme }) => {
          localStorage.setItem("pyxis.lang", language);
          await window.pyxis.setAppearance(theme);
        },
        { language, theme },
      );
      // The window itself takes the size, not an emulated viewport: the export takes the window's pixels, and a viewport
      // wider or taller than the window (a Windows runner's screen is 1024 pixels wide) lays out a canvas it cannot show.
      await app.evaluate(({ BrowserWindow }, [width, height]) => {
        BrowserWindow.getAllWindows()[0]!.setContentSize(width, height);
      }, [width, width === 960 ? 640 : 800] as const);
      await page.reload();
      await expect(page.locator(".react-flow__node")).toHaveCount(
        initial.nodes.length,
      );
      await atRest(page.locator(".px-map-canvas"));
      await saveShot(page, `m10-map-${language}-${theme}-${width}.png`);
      await expectNoAxeViolations(page);
      rmSync(output, { force: true });
      await page.getByRole("button", { name: /^(Altro|More)$/ }).click();
      await clickSettled(page, page.getByRole("menuitem", { name: /^(Esporta|Export)$/ }));
      await clickSettled(page, page.getByRole("menuitem", { name: /^(Solo quello che vedi|Just what you see)/ }));
      await expect
        .poll(() => existsSync(output), { timeout: 20000 })
        .toBe(true);
      // Windows shows the file before the write has finished, so wait until it decodes.
      const readPng = () => {
        try {
          return PNG.sync.read(readFileSync(output));
        } catch {
          return null;
        }
      };
      await expect.poll(readPng, { timeout: 20000 }).not.toBeNull();
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        copyFileSync(output, join(SHOTS, `m10-export-${language}-${theme}-${width}.png`));
      }
      const png = readPng()!;
      // The size of the canvas's part inside the window, which is what the student sees and the picture holds, times the
      // window's pixel ratio; a canvas on a half pixel is saved with its outer pixels.
      const bounds = await page.locator(".px-map-canvas").evaluate((canvas) => {
        const box = canvas.getBoundingClientRect();
        return {
          width: Math.min(visualViewport!.width, box.right) - Math.max(0, box.left),
          height: Math.min(visualViewport!.height, box.bottom) - Math.max(0, box.top),
        };
      });
      const ratio = await page.evaluate(() => devicePixelRatio);
      expect(Math.abs(png.width - bounds.width * ratio)).toBeLessThan(2 * ratio);
      expect(Math.abs(png.height - bounds.height * ratio)).toBeLessThan(2 * ratio);
      const color = await page
        .locator(".px-map-canvas")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      const rgb = color.match(/\d+/g)!.slice(0, 3).map(Number);
      // Match a blank canvas pixel: catches old dark-only repaint exports. The pixel is the first one, going in from 20 CSS
      // pixels under the top edge and from the left edge, that has no node, line or tool over it or within 28 px of it. Not
      // a fixed corner: the map is fitted to its canvas, and on the Apple silicon and Intel Mac runners the canvas began
      // about 30 px lower, which put the top right node under the old top right pixel (white, in four macOS jobs). Not
      // the right either: the menu the export was chosen from hangs there, and on a window that draws late the picture
      // still held it (and the canvas tools) once in 40 runs with the renderer slowed.
      const blank = await page.locator(".px-map-canvas").evaluate((canvas) => {
        const box = canvas.getBoundingClientRect();
        const left = Math.max(0, box.left);
        const top = Math.max(0, box.top);
        const busy = ".react-flow__node, .react-flow__edge, .react-flow__edgelabel-renderer *, .react-flow__panel, .react-flow__controls, .react-flow__minimap";
        for (let dy = 20; dy <= 120; dy += 10)
          for (let dx = 20; dx <= 200; dx += 10) {
            const x = left + dx;
            const y = top + dy;
            // Clear all round, as a node's shadow and a line's soft edge reach past what a point over them hits.
            const clear = [-28, 0, 28].every((ox) =>
              [-28, 0, 28].every((oy) => !document.elementsFromPoint(x + ox, y + oy).some((el) => el.closest(busy))),
            );
            if (clear) return { x: x - left, y: y - top };
          }
        return null;
      });
      expect(blank, "a point of the canvas with nothing on it").not.toBeNull();
      const at = { x: Math.round(blank!.x * ratio), y: Math.round(blank!.y * ratio) };
      const offset = (at.y * png.width + at.x) * 4;
      expect([...png.data.slice(offset, offset + 3)], `the pixel at ${at.x}, ${at.y} of ${png.width}x${png.height}`).toEqual(rgb);
    }
    expect(errors).toEqual([]);
    if (process.env.PYXIS_LIVE_MAP)
      console.log("Live map model", maps[0]!.model);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
