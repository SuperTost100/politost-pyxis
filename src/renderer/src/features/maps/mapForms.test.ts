import { describe, expect, it } from "vitest";
import {
  MIN_READ_ZOOM,
  NODE_WIDTH,
  TIGHT_COLUMN_GAP,
  TOOLS_STRIP,
  LEVELS_LINE,
  arrange,
  around,
  chipHeight,
  columnLink,
  fitViewport,
  foldBelow,
  layForm,
  levelsOf,
  limitsOf,
  openingOf,
  outOfView,
  placeMap,
  sideLink,
  startViewport,
  stepToward,
  wholeViewport,
  type MapForm,
} from "./mapLayout";

type Node = { id: string; parent: string | null; label: string; x: number; y: number; pinned: boolean };
type Size = { width: number; height: number };
type Box = Size & { x: number; y: number };

/** The canvas in a window of 1280, 960 and 640 px by 800, measured in the app. */
const canvases = { 1280: { width: 920, height: 523 }, 960: { width: 786, height: 523 }, 640: { width: 466, height: 523 } };

/**
 * A stand-in for the page's own measuring: a label wrapped word by word at `limit` px, 6.1 px a character (9 for the
 * root), with a word longer than a line cut, inside the concept's padding.
 */
function sizeOf(label: string, limit: number, root: boolean): Size {
  const [advance, row, padX, padY] = root ? [9, 20.4, 28, 24] : [6.1, 18.9, 24, 16];
  const room = Math.max(1, Math.floor((limit - padX) / advance));
  let [lines, line, widest] = [1, 0, 0];
  for (let word of label.split(" ").map((word) => word.length)) {
    if (line && line + 1 + word > room) [lines, line] = [lines + 1, 0];
    while (word > room) [lines, word, widest] = [lines + 1, word - room, room];
    line += (line ? 1 : 0) + word;
    widest = Math.max(widest, line);
  }
  return { width: Math.min(limit, Math.ceil(widest * advance + padX)), height: Math.round(lines * row + padY) };
}
const measurer = (nodes: Node[], width: number) => (form: MapForm) => {
  const limits = limitsOf(nodes, form);
  // The stylesheet's own limit: 240 px, or 176 in a window of 760 px and less.
  const plain = width < 600 ? 176 : 240;
  return new Map(nodes.map((n) => [n.id, sizeOf(n.label, limits.get(n.id) ?? plain, n.parent === null)]));
};

const LONG = "Lavoro, energia cinetica, forze conservative e conservazione dell'energia";
const names = {
  short: () => "Moto",
  long: () => LONG,
  huge: () => `${LONG}. ${LONG}, ${LONG}`.slice(0, 200),
  word: () => "Precipitevolissimevolmente".repeat(4),
  mixed: (i: number) => ["Moto", LONG, "Urti elastici", "Precipitevolissimevolmente".repeat(3), "Attrito statico e dinamico"][i % 5]!,
};
/** Seven main branches with names as long as a real map's. */
const mechanics = [
  "Grandezze fisiche, unità di misura, cifre e propagazione delle incertezze",
  "Cinematica del punto materiale: moto rettilineo, parabolico e circolare",
  "Le tre leggi di Newton, i sistemi di riferimento e le forze apparenti",
  "Forze di attrito, tensione dei fili e piano inclinato",
  "Lavoro, energia cinetica, forze conservative e conservazione dell'energia",
  "Quantità di moto, impulso, urti elastici e anelastici in una dimensione",
  "Momento angolare, momento d'inerzia e dinamica dei corpi rigidi",
];
/** A map of `branches` main branches, with three concepts under each at every further level. */
function build(branches: number, levels: number, name: (i: number) => string): Node[] {
  const nodes: Node[] = [];
  const add = (id: string, parent: string | null) =>
    nodes.push({ id, parent, label: name(nodes.length), x: 0, y: 0, pinned: false });
  const grow = (parent: string, level: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const id = `${parent}.${i}`;
      add(id, parent);
      if (level < levels) grow(id, level + 1, 3);
    }
  };
  add("r", null);
  grow("r", 1, branches);
  return nodes;
}
const overlaps = (boxes: Box[]) => {
  const found: string[] = [];
  boxes.forEach((a, i) =>
    boxes.slice(i + 1).forEach((b, j) => {
      if (a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01 && a.y < b.y + b.height - 0.01 && b.y < a.y + a.height - 0.01)
        found.push(`${i}×${i + 1 + j}`);
    }),
  );
  return found;
};
const inside = (outer: Box, box: Box) =>
  box.x >= outer.x - 0.01 && box.y >= outer.y - 0.01 && box.x + box.width <= outer.x + outer.width + 0.01 && box.y + box.height <= outer.y + outer.height + 0.01;

describe("a map in the window it opens in", () => {
  const cases = Object.entries(names).flatMap(([kind, name]) =>
    [1, 2, 3].flatMap((levels) => [1280, 960, 640].map((width) => ({ kind, name, levels, width: width as 1280 | 960 | 640 }))),
  );

  it.each(cases)("$kind names, $levels levels, $width px: nothing overlaps and nothing is lost", ({ name, levels, width }) => {
    const size = canvases[width];
    for (let branches = 1; branches <= 12; branches++) {
      const nodes = build(branches, levels, name);
      const measure = measurer(nodes, width);
      const links = [{ from: "r.0", to: `r.${branches - 1}` }].filter(({ from, to }) => from !== to);
      for (const radial of [false, true]) {
        const plain = measure({ tight: false });
        const { collapsed } = openingOf(nodes, plain, size, radial, { links, measure });
        // A level closes only when no form shows it at a readable size.
        const open = levelsOf(nodes, collapsed).shown;
        if (open < levels)
          expect(arrange(nodes, foldBelow(nodes, open + 1), measure, size, { radial, links }).fit, `${branches} branches`).toBeLessThan(MIN_READ_ZOOM);
        // As it opens, and with its first branch opened too.
        for (const folded of [collapsed, new Set([...collapsed].filter((id) => id !== "r.0"))]) {
          const at = `${branches} branches${radial ? ", radial" : ""}`;
          const { placing, fit, form, sizes } = arrange(nodes, folded, measure, size, { radial, links });
          const drawn = placing.boxesOf(new Set(placing.shown.map((node) => node.id)));
          // Round the root a fold button stands so close to its own concept that it can touch its corner, so there only the
          // concepts count.
          expect(overlaps(radial ? placing.concepts : drawn), at).toEqual([]);
          const map = around(placing.boxes);
          expect(drawn.filter((box) => !inside(map, box)), at).toEqual([]);
          // It never does worse than the tight layout every map had before.
          expect(fit, at).toBeGreaterThanOrEqual(layForm(nodes, folded, measure, size, { tight: true }, { radial, links }).fit - 1e-6 - (form.tight ? 0 : 1));
          // A form that gives concepts more width keeps the map as wide as the canvas at most, links apart.
          if (form.column && levels < 3) expect(around(drawn).width, at).toBeLessThanOrEqual(size.width - 32);
          const line = placing.hidden.size > 0;
          const root = { ...placing.spots[0]!.at, ...sizes.get("r")! };
          const view = startViewport(placing.boxes, root, size, line, !radial);
          const cuts = outOfView(placing.concepts, view, size, line);
          expect(view.zoom, at).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
          if (fit >= MIN_READ_ZOOM) expect(cuts, at).toEqual([]);
          // The fit button shows all of it.
          expect(outOfView(placing.concepts, fitViewport(placing.boxes, size, line), size, line), at).toEqual([]);
        }
      }
    }
  });
});

describe("arrange", () => {
  const seven = build(7, 2, names.short).map((node) => {
    const label = node.parent === null ? "Meccanica classica: dal punto materiale al corpo rigido" : node.parent === "r" ? mechanics[Number(node.id.slice(2))]! : "Moto";
    return { ...node, label };
  });
  const folded = foldBelow(seven, 1);
  const at = (width: 1280 | 960 | 640, nodes = seven, collapsed = folded) =>
    arrange(nodes, collapsed, measurer(nodes, width), canvases[width], { radial: false });

  it("gives seven long branches only the width they need to show whole at their own size", () => {
    for (const width of [1280, 960] as const) {
      const { form, fit } = at(width);
      expect(fit, `${width}`).toBe(1);
      expect(form.first).toBeGreaterThan(NODE_WIDTH);
      const narrower = layForm(seven, folded, measurer(seven, width), canvases[width], { tight: true, first: form.first! - 40 }, { radial: false });
      expect(narrower.fit).toBeLessThan(1);
    }
  });

  it("turns the tree into a column where the window has no width to give", () => {
    const { form, fit, placing } = at(640);
    expect(form).toEqual({ tight: true, column: 434 });
    expect(fit).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
    const [root, ...rest] = placing.spots;
    expect(root!.at).toEqual({ x: 0, y: 0 });
    expect(new Set(rest.map((spot) => spot.at.x))).toEqual(new Set([20]));
    expect(rest.map((spot) => spot.at.y)).toEqual(rest.map((spot) => spot.at.y).sort((a, b) => a - b));
  });

  it("leaves a map whose first level fits as it was", () => {
    const few = build(4, 2, names.short);
    for (const width of [1280, 960, 640] as const) expect(at(width, few, foldBelow(few, 1)).form).toEqual({ tight: true });
  });

  it("starts at the first concept when even that does not fit, and counts the ones below", () => {
    const twelve = build(12, 2, names.long);
    const { placing, sizes, fit } = at(960, twelve, foldBelow(twelve, 1));
    expect(fit).toBeLessThan(MIN_READ_ZOOM);
    const root = { ...placing.spots[0]!.at, ...sizes.get("r")! };
    const view = startViewport(placing.boxes, root, canvases[960], true, true);
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    const cuts = outOfView(placing.concepts, view, canvases[960], true);
    expect(cuts.length).toBeGreaterThan(0);
    expect(new Set(cuts.map((cut) => cut.side))).toEqual(new Set(["down"]));
    // A tree so tall that its root would be out of view keeps the root in the middle instead.
    const tall = { x: 0, y: 2000, width: 200, height: 60 };
    const far = startViewport([tall, { x: 260, y: 0, width: 240, height: 4000 }], tall, canvases[960], true, true);
    expect(2030 * far.zoom + far.y).toBeCloseTo(LEVELS_LINE + (523 - LEVELS_LINE - TOOLS_STRIP) / 2);
  });

  it("keeps a dragged concept where the student put it, and takes no form in which it would cover another", () => {
    for (const width of [1280, 640] as const) {
      const measure = measurer(seven, width);
      const plain = measure({ tight: false });
      const roomy = placeMap(seven, folded, plain, { radial: false, tight: false });
      const home = roomy.spots.find(({ node }) => node.id === "r.3")!.at;
      const dragged = (dx: number, dy: number) =>
        seven.map((node) => (node.id === "r.3" ? { ...node, x: home.x + dx, y: home.y + dy, pinned: true } : node));
      // A little to the right: the form is the same, and the concept is as far from its place there as in the roomy layout.
      const near = at(width, dragged(12, 0));
      const without = at(width);
      expect(near.form).toEqual(without.form);
      const placeOf = (placing: typeof near.placing) => placing.spots.find(({ node }) => node.id === "r.3")!.at;
      expect(placeOf(near.placing).x - placeOf(without.placing).x).toBe(12);
      expect(placeOf(near.placing).y).toBe(placeOf(without.placing).y);
      // A drop in this form, on a free place, is stored so that it shows there again.
      const stored = near.placing.stored("r.3", { x: 300, y: 900 });
      const again = placeMap(seven.map((node) => (node.id === "r.3" ? { ...node, ...stored, pinned: true } : node)), folded, near.sizes, {
        ...near.form,
        radial: false,
        plain,
      });
      expect(placeOf(again)).toEqual({ x: 300, y: 900 });
    }
    // Beside the root, where only the tree has room for it: turned into a column it would lie on the first rows.
    const measure = measurer(seven, 640);
    const roomy = placeMap(seven, folded, measure({ tight: false }), { radial: false, tight: false });
    const home = roomy.spots.find(({ node }) => node.id === "r.3")!.at;
    const beside = seven.map((node) => (node.id === "r.3" ? { ...node, x: home.x - 236, y: home.y - 150, pinned: true } : node));
    expect(at(640, beside).form).toEqual({ tight: true });
  });

  describe("a dragged concept", () => {
    /** Repeatable numbers between 0 and 1. */
    const numbers = (seed: number) => () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };

    it("never covers another one, in any form, with any branch open or closed, in both layouts", () => {
      const next = numbers(7);
      for (let round = 0; round < 60; round++) {
        const radial = round % 2 === 1;
        const nodes = build(3 + Math.floor(next() * 8), 2, names.mixed).map((node) =>
          next() < 0.25 ? { ...node, x: Math.round(next() * 1400 - 400), y: Math.round(next() * 1600 - 800), pinned: true } : node,
        );
        const measure = measurer(nodes, 1280);
        const plain = measure({ tight: false });
        const closed = new Set(nodes.filter((node) => node.parent === "r" && next() < 0.5).map((node) => node.id));
        for (const form of [{ tight: false }, { tight: true }, ...(radial ? [] : [{ tight: true, first: 320 }, { tight: true, column: 430 }])]) {
          const { concepts } = placeMap(nodes, closed, measure(form), { ...form, radial, plain });
          expect(overlaps(concepts), `round ${round}, ${JSON.stringify(form)}`).toEqual([]);
        }
      }
    });

    it("keeps its place where it is free, and gives way by as little as it takes where it is not", () => {
      const plain = measurer(seven, 1280)({ tight: false });
      const options = { radial: false, tight: false };
      const free = placeMap(seven, folded, plain, options);
      const taken = free.spots.find(({ node }) => node.id === "r.6")!.at;
      const drag = (x: number, y: number) => seven.map((node) => (node.id === "r.2" ? { ...node, x, y, pinned: true } : node));
      const spot = (nodes: Node[]) => placeMap(nodes, folded, plain, options).spots.find(({ node }) => node.id === "r.2")!.at;
      expect(spot(drag(900, 40))).toEqual({ x: 900, y: 40 });
      // Dropped low on the last one, it goes just under it.
      const height = plain.get("r.6")!.height;
      expect(spot(drag(taken.x + 8, taken.y + height - 4))).toEqual({ x: taken.x + 8, y: taken.y + height + 10 });
      // What is stored for that drop is the place it is then drawn at, and it did move.
      const stored = free.stored("r.2", { x: taken.x + 8, y: taken.y + height - 4 });
      expect(stored).toEqual({ x: taken.x + 8, y: taken.y + height + 10, moved: true });
      expect(free.stored("r.2", { x: 900, y: 40 })).toEqual({ x: 900, y: 40, moved: false });
    });

    it("gives way to another dragged one when it is the one just dropped", () => {
      const plain = measurer(seven, 1280)({ tight: false });
      const first = seven.map((node) => (node.id === "r.6" ? { ...node, x: 900, y: 0, pinned: true } : node));
      const { x, y, moved } = placeMap(first, folded, plain, { radial: false, tight: false }).stored("r.1", { x: 905, y: 3 });
      expect(moved).toBe(true);
      const both = first.map((node) => (node.id === "r.1" ? { ...node, x, y, pinned: true } : node));
      const { spots, moved: after } = placeMap(both, folded, plain, { radial: false, tight: false });
      expect(spots.find(({ node }) => node.id === "r.6")!.at).toEqual({ x: 900, y: 0 });
      expect(after).toBe(0);
    });
  });
});

describe("links between concepts of one column", () => {
  it("count in the map's size, so the fit button leaves none past the edge", () => {
    // Wider than tall: three columns of one concept, then three concepts, the first and last of them linked.
    const nodes = ["r", "r.0", "r.0.0", "r.0.0.0", "r.0.0.1", "r.0.0.2"].map((id) => ({
      id,
      parent: id === "r" ? null : id.slice(0, -2),
      label: LONG,
      x: 0,
      y: 0,
      pinned: false,
    }));
    const size = canvases[960];
    const measure = measurer(nodes, 960);
    const link = { from: "r.0.0.0", to: "r.0.0.2" };
    const placed = placeMap(nodes, new Set(), measure({ tight: true }), { radial: false, tight: true, links: [link] });
    const box = (id: string) => ({ ...placed.spots.find(({ node }) => node.id === id)!.at, ...measure({ tight: true }).get(id)! });
    const right = (b: Box) => ({ x: b.x + b.width, y: b.y + b.height / 2 });
    const [path] = sideLink(right(box(link.from)), right(box(link.to)));
    const [x1, , c1, , , , x2] = path.match(/-?[\d.]+/g)!.map(Number) as number[];
    // The furthest point of the drawn curve, looked for along it.
    const reach = Math.max(...Array.from({ length: 101 }, (_, i) => i / 100).map((t) => x1! * (1 - t) ** 3 + 3 * c1! * t * (1 - t) + x2! * t ** 3));
    const view = fitViewport(placed.boxes, size);
    expect(reach * view.zoom + view.x).toBeLessThanOrEqual(size.width - 4 + 0.01);
    // Without the link in the count it went past.
    const before = fitViewport(placed.boxesOf(new Set(nodes.map((n) => n.id))), size);
    expect(reach * before.zoom + before.x).toBeGreaterThan(size.width - 4);
  });

  it("pass beside every row between their ends in a column", () => {
    const nodes = build(5, 1, names.mixed);
    const measure = measurer(nodes, 640);
    const form = { tight: true, column: 434 };
    const placed = placeMap(nodes, new Set(), measure(form), { ...form, radial: false, links: [{ from: "r.0", to: "r.4" }] });
    const clear = placed.clearOf("r.0", "r.4")!;
    const rows = placed.boxesOf(new Set(["r.0", "r.1", "r.2", "r.3", "r.4"]));
    expect(clear).toBe(Math.max(...rows.map((box) => box.x + box.width)));
    const [path, middle] = sideLink({ x: 60, y: 80 }, { x: 120, y: 280 }, clear);
    expect(middle).toBeGreaterThan(clear);
    expect(path).toMatch(/^M60,80 H.* H120$/);
    expect(around(placed.boxes).width).toBeGreaterThanOrEqual(middle);
  });
});

describe("limitsOf", () => {
  it("widens the first level only, and in a column leaves each fold button its room", () => {
    const nodes = build(2, 3, names.short);
    expect([...limitsOf(nodes, { tight: true, first: 320 })]).toEqual([["r.0", 320], ["r.1", 320]]);
    expect(limitsOf(nodes, { tight: true }).size).toBe(0);
    const column = limitsOf(nodes, { tight: true, column: 434 });
    // The branch hides 12 concepts, so its button has two digits; its last concepts have none.
    expect(column.get("r.0")).toBe(Math.floor(434 - 20 - 6 - 27 - 14.6));
    expect(column.get("r.0.0.0")).toBe(434 - 60);
    // However deep a concept is, it stays wide enough to read.
    const chain = Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, parent: i ? `${i - 1}` : null }));
    expect(limitsOf(chain, { tight: true, column: 434 }).get("29")).toBe(176);
  });
});

describe("what is out of view", () => {
  const size = { width: 500, height: 500 };
  const box = (x: number, y: number) => ({ x, y, width: 100, height: 40 });
  const view = { x: 0, y: 0, zoom: 1 };
  // The free part of this canvas goes from 16 to 484 across and, under the levels line, from 40 to 444.
  it("counts each concept that is cut or gone, by the side it leaves by most", () => {
    const sides = (boxes: Box[]) => outOfView(boxes, view, size, true).map((cut) => cut.side);
    expect(sides([box(16, 40), box(384, 404), box(384.5, 404.5)])).toEqual([]);
    expect(sides([box(100, 20), box(100, 430), box(-60, 100), box(460, 100)])).toEqual(["up", "down", "left", "right"]);
    expect(sides([box(700, 460)])).toEqual(["right"]);
  });

  it("does not count a concept that is whole inside the frame, also in the margin a fitted map keeps", () => {
    const sides = (boxes: Box[], line: boolean) => outOfView(boxes, view, size, line).map((cut) => cut.side);
    expect(sides([box(0, 100), box(400, 100)], true)).toEqual([]);
    expect(sides([box(-2, 100), box(402, 100)], true)).toEqual(["left", "right"]);
    // With no levels line nothing lies over the top of the canvas.
    expect(sides([box(100, 0)], false)).toEqual([]);
    expect(sides([box(100, -2)], false)).toEqual(["up"]);
    expect(sides([box(100, 0)], true)).toEqual(["up"]);
  });

  it("steps to the nearest concept out of view, skips none and stops at the map's edge", () => {
    const rows = Array.from({ length: 30 }, (_, i) => box(100, 40 + i * 50));
    const root = rows[0]!;
    let now = { ...view };
    const seen = new Set<number>();
    const look = () => rows.forEach((row, i) => outOfView([row], now, size, true).length || seen.add(i));
    look();
    for (let press = 0; press < 5; press++) {
      now = stepToward("down", outOfView(rows, now, size, true), rows, now, size, true);
      look();
    }
    expect(seen.size).toBe(rows.length);
    expect((rows.at(-1)!.y + 40) * now.zoom + now.y).toBeCloseTo(444);
    // Pressed with nothing left there, the view stays.
    expect(stepToward("down", outOfView(rows, now, size, true), rows, now, size, true)).toEqual(now);
    for (let press = 0; press < 5; press++) now = stepToward("up", outOfView(rows, now, size, true), rows, now, size, true);
    expect(root.y + now.y).toBeCloseTo(40);
    // A concept larger than the canvas still scrolls.
    const big = { x: 0, y: 40, width: 400, height: 1000 };
    expect(stepToward("down", outOfView([big], view, size, true), [big], view, size, true).y).toBeCloseTo(-404);
  });

  it("keeps the chip at a side off the concepts drawn there, near the middle", () => {
    expect(chipHeight("left", [], view, size, true)).toBeCloseTo(242, -1);
    const y = chipHeight("left", [{ x: 0, y: 200, width: 120, height: 80 }], view, size, true);
    expect(Math.abs(y - 240)).toBeGreaterThanOrEqual(40 + 19);
    expect(Math.abs(y - 240)).toBeLessThan(40 + 19 + 6);
    // Concepts on the other side do not matter.
    expect(chipHeight("right", [{ x: 0, y: 200, width: 120, height: 80 }], view, size, true)).toBeCloseTo(242, -1);
  });

  it("moves the view after a branch opens only when a part of the map is out of it, and never zooms in", () => {
    const boxes = [box(16, 40), box(300, 300)];
    expect(wholeViewport(boxes, view, size, true)).toBeNull();
    const moved = wholeViewport(boxes, { x: 0, y: -100, zoom: 0.9 }, size, true)!;
    expect(moved.zoom).toBe(0.9);
    expect(outOfView(boxes, moved, size, true)).toEqual([]);
  });
});

describe("a link that swings out", () => {
  const size = canvases[1280];
  const concept = { x: 0, y: 0, width: 240, height: 300 };

  const link = (width: number) => ({ x: 240, y: 0, width, height: 300, link: true as const });

  it("leaves the concepts centred while it fits, and moves them only as far as it needs", () => {
    expect(startViewport([concept, link(40)], concept, size)).toEqual(startViewport([concept], concept, size));
    for (const view of [startViewport([concept, link(640)], concept, size), fitViewport([concept, link(640)], size)]) {
      expect(view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
      expect(view.x).toBeGreaterThanOrEqual(16);
      expect(880 * view.zoom + view.x).toBeCloseTo(size.width - 4, 6);
    }
  });

  it("makes a map that only just fits a little smaller instead of moving it off centre", () => {
    const full = { ...concept, width: 888 };
    const view = startViewport([full, { ...link(30), x: 888 }], full, size);
    expect(view.zoom).toBeLessThan(1);
    expect(view.zoom).toBeGreaterThan(0.95);
    expect(view.x + 444 * view.zoom).toBeCloseTo(size.width / 2, 6);
    expect(view.x + 918 * view.zoom).toBeLessThanOrEqual(size.width - 4 + 1e-6);
  });

  it("is not in the way of a chip", () => {
    const view = { x: 0, y: 0, zoom: 1 };
    const link = { x: 0, y: 0, width: 600, height: 500, link: true as const };
    expect(chipHeight("left", [link], view, size, false)).toBe(chipHeight("left", [], view, size, false));
  });
});

describe("columnLink", () => {
  it("goes down from under the parent's left corner and turns into the child", () => {
    expect(columnLink({ x: 0, y: 0, width: 300, height: 50 }, { x: 20, y: 60, width: 200, height: 40 })).toBe(
      "M9,49 V71 Q9,80 18,80 H20",
    );
    // A child still inside its parent, as when the branch starts to open, draws no loop.
    expect(columnLink({ x: 0, y: 0, width: 300, height: 50 }, { x: 0, y: 5, width: 200, height: 40 })).toBe("M9,49 V25 Q9,25 9,25 H0");
  });
});

it("a wide first level leaves the tight gap to the next column", () => {
  const nodes = build(3, 2, names.long);
  const form = { tight: true, first: 400 };
  const sizes = measurer(nodes, 1280)(form);
  const { spots } = placeMap(nodes, new Set(), sizes, { ...form, radial: false });
  const x = (id: string) => spots.find(({ node }) => node.id === id)!.at.x;
  expect(x("r.0.0") - x("r.0")).toBe(sizes.get("r.0")!.width + TIGHT_COLUMN_GAP);
});
