import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedSubjects } from "./seed";
import { animationsSettled } from "./settled";
import { saveShot } from "./shots";
import { filmHistory, storedGraph } from "../fixtures/maps";

type Graph = {
  layout: "tree" | "radial";
  nodes: Array<{ id: string; x: number; y: number; pinned: boolean }>;
};

const boxes = (page: Page) =>
  page.locator(".react-flow__node").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { id: (node as HTMLElement).dataset.id!, x: box.x, y: box.y, w: box.width, h: box.height };
    }),
  );

async function covered(page: Page) {
  const all = await boxes(page);
  return all.flatMap((a, i) =>
    all.slice(i + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).map((b) => `${a.id}×${b.id}`),
  );
}

const view = (page: Page) =>
  page.locator(".react-flow__viewport").evaluate((element) => {
    const { a, e, f } = new DOMMatrix(getComputedStyle(element).transform);
    return { zoom: a, x: e, y: f };
  });

/** Waits until the map and its view hold still. */
async function atRest(page: Page) {
  await expect(page.locator(".px-map-canvas[data-moving]")).toHaveCount(0);
  let seen = "";
  await expect
    .poll(async () => {
      const next = JSON.stringify([await view(page), await boxes(page)]);
      const still = next === seen;
      seen = next;
      return still;
    })
    .toBe(true);
}

/** Launches the app on a map of the film history fixture, whose branch b2 is named with bold words and a formula. */
async function onMap(check: (page: Page, graph: () => Promise<Graph>) => Promise<void>) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-map-hands-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const stored = storedGraph(filmHistory);
    const graph = {
      ...stored,
      nodes: stored.nodes.map((node) => (node.id === "b2" ? { ...node, label: "Hollywood **classica** e $\\oint_S E$" } : node)),
    };
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "cinema", name: "Cinema" }]);
    db.prepare("INSERT INTO maps(id,subject_id,graph_json,grounding,created_at) VALUES('row-cinema','cinema',?,'general',1)").run(
      JSON.stringify({ version: 1, maps: [{ id: "film", title: filmHistory.title, passageIds: [], grounding: "general", graph }] }),
    );
    db.close();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => {
      location.hash = "/maps/cinema?from=maps&map=film";
    });
    await page.reload();
    await expect(page.locator(".react-flow__node").first()).toBeVisible({ timeout: 30_000 });
    await atRest(page);
    await check(
      page,
      () => page.evaluate(() => window.pyxis.invoke("maps.open", { subjectId: "cinema", mapId: "film" })) as Promise<Graph>,
    );
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
}

test("a concept dragged in one layout keeps its place there alone, covers no other, and Annulla goes back through every drag", async () => {
  test.setTimeout(240_000);
  await onMap(async (page, graph) => {
    const layout = (name: string) => page.getByRole("radio", { name, exact: true });
    const pinned = async () => (await graph()).nodes.filter((node) => node.pinned).map((node) => node.id).sort();
    /** Drops `id` right on top of `target`. */
    const dropOn = async (id: string, target: string) => {
      const all = await boxes(page);
      const from = all.find((box) => box.id === id)!;
      const to = all.find((box) => box.id === target)!;
      await page.mouse.move(from.x + from.w / 2, from.y + from.h / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.w / 2 + 6, to.y + to.h / 2 + 4, { steps: 10 });
      await page.mouse.up();
      await expect.poll(pinned).toContain(id);
      await atRest(page);
      expect(await covered(page), `${id} on ${target}`).toEqual([]);
    };
    // A concept nobody dragged has no place of its own: its x and y are the layout's.
    const withoutPlaces = async () => (await graph()).nodes.map(({ x: _x, y: _y, ...node }) => node);
    const untouched = await withoutPlaces();

    await dropOn("b1", "b4");
    await dropOn("b6", "b3");
    const inTree = (await graph()).nodes;
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((theme) => window.pyxis.setAppearance(theme), theme);
      await animationsSettled(page);
      await saveShot(page, `maps-drag-tree-${theme}.png`);
    }

    // The radial layout knows nothing of the two drags, and has one of its own.
    await layout("Radiale").click();
    await expect.poll(async () => (await graph()).layout).toBe("radial");
    await atRest(page);
    expect(await pinned()).toEqual([]);
    expect(await covered(page)).toEqual([]);
    await dropOn("b5", "b2");
    await saveShot(page, "maps-drag-radial-light.png");

    // The tree has its two places back and nothing from the radial layout.
    await layout("Albero").click();
    await expect.poll(async () => (await graph()).layout).toBe("tree");
    await atRest(page);
    expect(await covered(page)).toEqual([]);
    expect(await pinned()).toEqual(["b1", "b6"]);
    for (const id of ["b1", "b6"]) expect((await graph()).nodes.find((node) => node.id === id)).toMatchObject({ ...inTree.find((node) => node.id === id)! });

    // Two switches and three drags, each one step back.
    const undo = page.getByRole("button", { name: "Annulla", exact: true });
    for (const [kind, left] of [["radial", ["b5"]], ["radial", []], ["tree", ["b1", "b6"]], ["tree", ["b1"]], ["tree", []]] as const) {
      await undo.click();
      await expect.poll(async () => [(await graph()).layout, await pinned()]).toEqual([kind, left]);
      await atRest(page);
      expect(await covered(page)).toEqual([]);
    }
    expect(await withoutPlaces()).toEqual(untouched);
    await expect(undo).toBeDisabled();
  });
});

test("the wheel moves the map and Ctrl or Cmd with it zooms, while the page behind stays where it is", async () => {
  test.setTimeout(240_000);
  await onMap(async (page) => {
    // Short enough for the page itself to scroll.
    await page.setViewportSize({ width: 1280, height: 420 });
    await atRest(page);
    const canvas = (await page.locator(".px-map-canvas").boundingBox())!;
    /** How far each part of the page is scrolled. */
    const scrolled = () =>
      page.evaluate(() => [document.scrollingElement!, ...document.querySelectorAll("*")].reduce((sum, element) => sum + element.scrollTop, 0));
    const top = await scrolled();
    const middle = { x: canvas.x + canvas.width / 2, y: canvas.y + Math.min(canvas.height, 420 - canvas.y) / 2 };
    /** Turns the wheel, with `key` held, and says how the view changed. */
    const turn = async (dx: number, dy: number, key?: "Shift" | "Control" | "Meta") => {
      await page.mouse.move(middle.x, middle.y);
      const before = await view(page);
      if (key) await page.keyboard.down(key);
      await page.mouse.wheel(dx, dy);
      if (key) await page.keyboard.up(key);
      await expect.poll(() => view(page)).not.toEqual(before);
      await atRest(page);
      const after = await view(page);
      expect(await scrolled()).toBe(top);
      return { zoom: after.zoom / before.zoom, x: Math.round(after.x - before.x), y: Math.round(after.y - before.y) };
    };

    expect(await turn(0, 60)).toEqual({ zoom: 1, x: 0, y: -60 });
    expect(await turn(40, -60)).toEqual({ zoom: 1, x: -40, y: 60 });
    // macOS turns the wheel sideways by itself while Shift is held, so there the page gets a sideways wheel.
    expect(await (process.platform === "darwin" ? turn(50, 0, "Shift") : turn(0, 50, "Shift"))).toEqual({ zoom: 1, x: -50, y: 0 });
    // A pinch on a trackpad reaches the page as a wheel with Ctrl.
    expect((await turn(0, -40, "Control")).zoom).toBeGreaterThan(1);
    expect((await turn(0, 40, "Control")).zoom).toBeLessThan(1);
    expect((await turn(0, -100, "Meta")).zoom).toBeGreaterThan(1);
    expect((await turn(0, 100, "Meta")).zoom).toBeLessThan(1);

    // Over the tools at the canvas's bottom the page stays still too.
    const tools = page.locator(".px-map-strip");
    await tools.scrollIntoViewIfNeeded();
    const from = await scrolled();
    await tools.hover();
    for (const delta of [300, -300]) {
      await page.mouse.wheel(0, delta);
      await page.waitForTimeout(300);
      expect(await scrolled()).toBe(from);
    }
  });
});

test("a concept's bold words and formula show without their code in the bar under the map, in both themes", async () => {
  test.setTimeout(240_000);
  await onMap(async (page) => {
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((theme) => window.pyxis.setAppearance(theme), theme);
      await page.reload();
      await expect(page.locator(".react-flow__node").first()).toBeVisible({ timeout: 30_000 });
      await atRest(page);
      await page.locator('.react-flow__node[data-id="b2"]').click();
      const name = page.locator(".px-map-foot .px-map-node-label");
      await expect(name).toContainText("Hollywood classica e");
      await expect(name).not.toContainText("**");
      await expect(name.locator(".katex")).toHaveCount(1);
      await animationsSettled(page);
      await saveShot(page, `maps-bar-${theme}.png`);
    }
  });
});
