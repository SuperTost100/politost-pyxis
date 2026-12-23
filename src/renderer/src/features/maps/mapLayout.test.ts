import { describe, expect, it } from "vitest";
import {
  CANVAS_MIN_ZOOM,
  COLUMN_GAP,
  fitViewport,
  NODE_WIDTH,
  SIBLING_GAP,
  foldBelow,
  levelsOf,
  levelsToMeasure,
  openingOf,
  placeMap,
  TIGHT_COLUMN_GAP,
  FIRST_LEVEL_ZOOM,
  MIN_READ_ZOOM,
  revealViewport,
  sideLink,
  startViewport,
  layoutTree,
  visibleNodes,
} from "./mapLayout";
import { childrenOf } from "../../../../shared/map-layout";

const wide = (count: number) => [
  { id: "r", parent: null },
  ...Array.from({ length: count }, (_, i) => ({ id: `a${i}`, parent: "r" })),
  ...Array.from({ length: count }, (_, i) => ({
    id: `b${i}`,
    parent: `a${i}`,
  })),
  ...Array.from({ length: count }, (_, i) => ({
    id: `c${i}`,
    parent: `b${i}`,
  })),
];

describe("layoutTree", () => {
  it("puts depth columns left to right with a real gap", () => {
    const placed = layoutTree(wide(3), new Map());
    expect(placed.get("r")!.x).toBe(0);
    expect(placed.get("a0")!.x - placed.get("r")!.x).toBeGreaterThanOrEqual(
      NODE_WIDTH + COLUMN_GAP,
    );
    expect(placed.get("c1")!.x).toBe(3 * (NODE_WIDTH + COLUMN_GAP));
  });

  it("keeps siblings of different heights apart", () => {
    const heights = new Map([
      ["a0", 200],
      ["a1", 64],
      ["a2", 120],
    ]);
    const placed = layoutTree(wide(3), heights);
    const boxes = ["a0", "a1", "a2"]
      .map((id) => ({ top: placed.get(id)!.y, height: heights.get(id)! }))
      .sort((a, b) => a.top - b.top);
    for (let i = 1; i < boxes.length; i++)
      expect(
        boxes[i]!.top - (boxes[i - 1]!.top + boxes[i - 1]!.height),
      ).toBeGreaterThanOrEqual(SIBLING_GAP);
  });

  it("centres a parent on its children", () => {
    const placed = layoutTree(
      [
        { id: "r", parent: null },
        { id: "a", parent: "r" },
        { id: "b", parent: "r" },
      ],
      new Map(),
    );
    expect(placed.get("r")!.y).toBe(
      (placed.get("a")!.y + placed.get("b")!.y) / 2,
    );
  });
});

describe("collapsing", () => {
  it("folds every concept that has children from a level down, so each unfold adds one level", () => {
    const nodes = [
      { id: "r", parent: null },
      { id: "leaf", parent: "r" },
      { id: "a", parent: "r" },
      { id: "a1", parent: "a" },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, parent: "a1" })),
    ];
    const folded = foldBelow(nodes, 1);
    expect([...folded].sort()).toEqual(["a", "a1"]);
    expect(visibleNodes(nodes, folded).shown.map((node) => node.id)).toEqual(["r", "leaf", "a"]);
    // Unfolding "a" shows "a1", still folded.
    folded.delete("a");
    expect(visibleNodes(nodes, folded).shown.map((node) => node.id)).toEqual(["r", "leaf", "a", "a1"]);
    expect([...foldBelow(nodes, 3)]).toEqual([]);
  });

  it("says how many levels show whole", () => {
    expect(levelsOf(wide(2), new Set())).toEqual({ shown: 3, total: 3 });
    expect(levelsOf(wide(2), foldBelow(wide(2), 2))).toEqual({ shown: 2, total: 3 });
    // One branch opened among closed ones changes nothing, and a closed leaf does not count.
    expect(levelsOf(wide(2), new Set(["a1", "b0", "b1"]))).toEqual({ shown: 1, total: 3 });
    expect(levelsOf(wide(2), new Set(["c0"]))).toEqual({ shown: 3, total: 3 });
  });

  it("hides whole branches and counts them", () => {
    const { shown, hidden } = visibleNodes(wide(2), new Set(["a0"]));
    expect(shown.map((node) => node.id)).toEqual(["r", "a0", "a1", "b1", "c1"]);
    expect(hidden.get("a0")).toBe(2);
  });
});

/** A map from nested lists: every concept unpinned at 0,0, as a new map is stored. */
type Branch = [string, Branch[]?];
function build(tree: Branch) {
  const nodes: Array<{ id: string; parent: string | null; x: number; y: number; pinned: boolean }> = [];
  const walk = ([id, children = []]: Branch, parent: string | null) => {
    nodes.push({ id, parent, x: 0, y: 0, pinned: false });
    for (const child of children) walk(child, id);
  };
  walk(tree, null);
  return nodes;
}
const many = (count: number, name: string, below?: (name: string) => Branch[]): Branch[] =>
  Array.from({ length: count }, (_, i) => [`${name}${i}`, below?.(`${name}${i}-`)]);
const measured = (nodes: Array<{ id: string }>, width = 140) => new Map(nodes.map(({ id }) => [id, { width, height: 35 }]));

describe("openingOf", () => {
  // The canvas in a window of 960 x 640, of 1280 x 800 and of 640 x 800.
  const canvas = { width: 786, height: 363 };
  const big = { width: 920, height: 523 };
  const narrow = { width: 466, height: 523 };
  const small = build(["r", [["a"], ["b", [["b1"], ["b2"]]], ["c", [["c1"], ["c2"]]]]]);
  const large = build(["r", many(5, "a", (a) => many(3, a, (b) => many(2, b)))]);
  /** Opens the map and says what is on screen, with everything outside the free part of the canvas. */
  const open = (nodes: typeof small, size: typeof canvas, radial = false, sizes = measured(nodes)) => {
    const { collapsed, tight } = openingOf(nodes, sizes, size, radial);
    const placed = placeMap(nodes, collapsed, sizes, { radial, tight });
    const root = placed.boxes[0]!;
    const view = startViewport(placed.boxes, root, size, collapsed.size > 0);
    const cut = placed.boxes.filter(
      (box) =>
        box.x * view.zoom + view.x < 0 ||
        (box.x + box.width) * view.zoom + view.x > size.width ||
        box.y * view.zoom + view.y < 0 ||
        // The canvas's tools take the last 48 px.
        (box.y + box.height) * view.zoom + view.y > size.height - 48,
    );
    return { ...placed, tight, view, cut, levels: levelsOf(nodes, collapsed) };
  };

  it("opens a small map whole and centred, in the roomy layout where that fits and in the tight one where it does not", () => {
    const wideOpen = open(small, big);
    expect(wideOpen).toMatchObject({ tight: false, cut: [], levels: { shown: 2, total: 2 } });
    for (const size of [canvas, narrow]) {
      const opened = open(small, size, false, measured(small, 90));
      expect(opened).toMatchObject({ cut: [], levels: { shown: 2, total: 2 } });
      expect(opened.view.zoom).toBeLessThanOrEqual(1);
      expect(opened.view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
    }
    expect(open(small, narrow, false, measured(small, 90)).tight).toBe(true);
  });

  it("closes the deepest levels of a big map until the rest fits, and counts what each closed branch hides", () => {
    const first = open(large, canvas);
    expect(first).toMatchObject({ cut: [], levels: { shown: 1, total: 3 } });
    expect(first.shown).toHaveLength(6);
    expect(first.hidden.get("a0")).toBe(9);
    // A window with more room shows one level more.
    const tall = open(large, { width: 920, height: 900 });
    expect(tall).toMatchObject({ cut: [], levels: { shown: 2, total: 3 } });
    expect(tall.hidden.get("a0-0")).toBe(2);
    expect(tall.view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
  });

  it("keeps a very wide map readable when not even its first level fits: the root shows and the rest is a scroll away", () => {
    const vast = build(["r", many(40, "a", (a) => many(2, a))]);
    for (const radial of [false, true]) {
      const opened = open(vast, canvas, radial);
      expect(opened.levels).toEqual({ shown: 1, total: 2 });
      expect(opened.view.zoom).toBe(MIN_READ_ZOOM);
      expect(opened.cut.length).toBeGreaterThan(0);
      expect(opened.cut).not.toContain(opened.boxes[0]);
    }
  });

  it("closes a long chain, which is too wide rather than too tall", () => {
    const chain = build(["r", [["a", [["b", [["c", [["d", [["e", [["f"]]]]]]]]]]]]]);
    const opened = open(chain, canvas);
    expect(opened.cut).toEqual([]);
    expect(opened.levels.shown).toBeGreaterThan(1);
    expect(opened.levels.shown).toBeLessThan(6);
  });

  it("does the same in the radial layout", () => {
    const opened = open(large, big, true);
    expect(opened).toMatchObject({ cut: [], levels: { total: 3 } });
    expect(opened.view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
  });

  it("opens a radial map of four main branches whole in the smallest window", () => {
    // The canvas in a window of 640 x 640, with labels of the usual length.
    const nodes = build(["r", many(4, "a", (a) => many(3, a))]);
    const sizes = new Map(nodes.map(({ id }) => [id, id === "r" ? { width: 176, height: 62 } : { width: 170, height: 35 }]));
    const opened = open(nodes, { width: 466, height: 363 }, true, sizes);
    expect(opened).toMatchObject({ cut: [], levels: { shown: 1, total: 2 } });
    expect(opened.view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
  });

  it("measures only the levels that could fit, never fewer than it then opens", () => {
    const vast = build(["r", many(20, "a", (a) => many(10, a, (b) => many(9, b)))]);
    expect(levelsToMeasure(vast, big, false)).toBe(1);
    for (const nodes of [small, large])
      for (const size of [canvas, big, narrow])
        for (const radial of [false, true])
          expect(levelsToMeasure(nodes, size, radial)).toBeGreaterThanOrEqual(open(nodes, size, radial).levels.shown);
  });

  it("does not count on a level whose concepts are not measured", () => {
    const sizes = measured(small.filter((node) => node.id.length === 1));
    expect(levelsOf(small, openingOf(small, sizes, big, false).collapsed).shown).toBe(1);
  });
});

describe("placeMap", () => {
  const nodes = build(["r", [["a", [["a1"]]], ["b"]]]);
  const sizes = measured(nodes, 100);

  it("makes a tight column as wide as its widest concept", () => {
    const { spots } = placeMap(nodes, new Set(), sizes, { radial: false, tight: true });
    const x = new Map(spots.map(({ node, at }) => [node.id, at.x]));
    expect(x.get("a")).toBe(100 + TIGHT_COLUMN_GAP);
    expect(x.get("a1")).toBe(2 * (100 + TIGHT_COLUMN_GAP));
  });

  it("draws a concept the student dragged where it was dropped, and stores a drop so both layouts give it back", () => {
    for (const radial of [false, true]) {
      const pinned = nodes.map((node) => (node.id === "a1" ? { ...node, x: 700, y: -90, pinned: true } : node));
      const at = (list: typeof nodes, tight: boolean) =>
        placeMap(list, new Set(), sizes, { radial, tight }).spots.find(({ node }) => node.id === "a1")!.at;
      // The stored place is the roomy layout's own.
      expect(at(pinned, false)).toEqual({ x: 700, y: -90 });
      // Dropped at 400,40 in the tight layout, it shows there again.
      const { stored } = placeMap(pinned, new Set(), sizes, { radial, tight: true });
      const dropped = pinned.map((node) => (node.id === "a1" ? { ...node, ...stored("a1", { x: 400, y: 40 }) } : node));
      expect(at(dropped, true)).toEqual({ x: 400, y: 40 });
    }
  });
});

describe("startViewport", () => {
  const box = (x: number, y: number) => ({ x, y, width: 240, height: 64 });
  const size = { width: 1000, height: 600 };

  it("fits a small map without zooming in past 1", () => {
    const view = startViewport([box(0, 0), box(380, 100)], box(0, 0), size);
    expect(view.zoom).toBe(1);
  });

  it("fits a medium map between MIN_READ_ZOOM and 1", () => {
    const view = startViewport([box(0, 0), box(840, 300)], box(0, 0), size);
    expect(view.zoom).toBeGreaterThan(MIN_READ_ZOOM);
    expect(view.zoom).toBeLessThan(1);
  });

  it("shows a first level whole when it still reads, down to MIN_READ_ZOOM", () => {
    // Nine concepts in a column, 35 px tall with the gap between them, are 539 px: a little over the room at zoom 1.
    const column = Array.from({ length: 9 }, (_, i) => ({ x: 380, y: i * 63, width: 240, height: 35 }));
    const view = startViewport([box(0, 300), ...column], box(0, 300), size);
    expect(view.zoom).toBeLessThan(1);
    expect(view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
    for (const { y, height } of column) {
      expect(y * view.zoom + view.y).toBeGreaterThanOrEqual(0);
      expect((y + height) * view.zoom + view.y).toBeLessThanOrEqual(size.height);
    }
  });

  it("shows whole a first level that nearly fits, a little smaller, instead of cutting its first concept", () => {
    // Eleven concepts need a zoom of about 0.77: at MIN_READ_ZOOM the first and the last would be cut in half.
    const column = Array.from({ length: 11 }, (_, i) => ({ x: 380, y: i * 63, width: 240, height: 35 }));
    const view = startViewport([box(0, 300), ...column], box(0, 300), size);
    expect(view.zoom).toBeLessThan(MIN_READ_ZOOM);
    expect(view.zoom).toBeGreaterThanOrEqual(FIRST_LEVEL_ZOOM);
    for (const { y, height } of column) {
      expect(y * view.zoom + view.y).toBeGreaterThanOrEqual(0);
      expect((y + height) * view.zoom + view.y).toBeLessThanOrEqual(size.height - 48);
    }
  });

  it("never opens below MIN_READ_ZOOM: a column too tall is cut, with the root centred", () => {
    // Eighteen concepts need a zoom of about 0.46 to show whole, which would put the labels under 7 px.
    const column = Array.from({ length: 18 }, (_, i) => ({ x: 380, y: i * 63, width: 240, height: 35 }));
    const root = box(0, 550);
    const view = startViewport([root, ...column], root, size);
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    // The other way it fits, so it is centred.
    expect(view.x).toBeCloseTo((1000 - 620 * MIN_READ_ZOOM) / 2);
    // In the middle of what the canvas's tools leave free.
    expect(view.y + 582 * MIN_READ_ZOOM).toBeCloseTo(16 + (600 - 16 - 56) / 2);
  });

  it("centres the root of a radial map that is too big", () => {
    const root = box(-120, -32);
    const view = startViewport([root, box(-1500, -900), box(1260, 900)], root, size);
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    expect(view.x).toBeCloseTo(500);
    expect(view.y).toBeCloseTo(16 + (600 - 16 - 56) / 2);
  });

  it("keeps a radial map with one branch on the canvas rather than centring its root", () => {
    const root = box(-120, -32);
    const view = startViewport([root, box(400, -32), box(2400, -32)], root, size);
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    expect(view.x + -120 * MIN_READ_ZOOM).toBeCloseTo(16);
  });

  it("starts a tree that is too wide at its root", () => {
    const view = startViewport([box(0, 0), box(2660, 2000), box(0, -2000)], box(0, 0), size);
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    expect(view.x).toBeCloseTo(16);
  });

  it("shows the root of a tree that is too wide with a concept far to its left", () => {
    const root = box(0, 0);
    const view = startViewport([root, box(380, 0), box(-2000, 100)], root, size);
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    expect(view.x).toBeGreaterThanOrEqual(0);
    expect(view.x + root.width * view.zoom).toBeLessThanOrEqual(size.width);
  });

  it("leaves the levels line free", () => {
    const boxes = [box(0, 0), box(300, 500)];
    const view = startViewport(boxes, box(0, 0), size, true);
    expect(view.y).toBeGreaterThanOrEqual(40);
  });
});

describe("fitViewport", () => {
  const box = (x: number, y: number) => ({ x, y, width: 240, height: 64 });
  const size = { width: 1000, height: 600 };
  const inside = (view: { x: number; y: number; zoom: number }, boxes: ReturnType<typeof box>[]) =>
    boxes.every(
      (b) =>
        b.x * view.zoom + view.x >= 0 &&
        (b.x + b.width) * view.zoom + view.x <= size.width &&
        b.y * view.zoom + view.y >= 0 &&
        (b.y + b.height) * view.zoom + view.y <= size.height,
    );

  it("shows a map that startViewport cuts at MIN_READ_ZOOM, whole", () => {
    const boxes = [box(-1500, -900), box(1260, 900), box(-120, -32)];
    expect(startViewport(boxes, boxes[2]!, size).zoom).toBe(MIN_READ_ZOOM);
    const view = fitViewport(boxes, size);
    expect(view.zoom).toBeLessThan(MIN_READ_ZOOM);
    expect(view.zoom).toBeGreaterThan(CANVAS_MIN_ZOOM);
    expect(inside(view, boxes)).toBe(true);
  });

  it("centres the map, and does not zoom in past 1", () => {
    const boxes = [box(0, 0), box(380, 100)];
    const view = fitViewport(boxes, size);
    expect(view.zoom).toBe(1);
    expect(view.x + 310).toBeCloseTo(500);
    // Centred in what the canvas's tools leave free.
    expect(view.y + 82).toBeCloseTo(16 + (600 - 16 - 56) / 2);
  });

  it("stops at the canvas's smallest zoom and centres a map that is bigger than that", () => {
    const boxes = [box(-20000, 0), box(20000, 0)];
    const view = fitViewport(boxes, size);
    expect(view.zoom).toBe(CANVAS_MIN_ZOOM);
    expect(view.x + 120 * CANVAS_MIN_ZOOM).toBeCloseTo(500);
  });
});

describe("childrenOf", () => {
  it("lists each parent's children in the order the nodes come", () => {
    const children = childrenOf([
      { id: "r", parent: null },
      { id: "a", parent: "r" },
      { id: "a1", parent: "a" },
      { id: "b", parent: "r" },
      { id: "a2", parent: "a" },
    ]);
    expect([...children.keys()]).toEqual(["r", "a"]);
    expect(children.get("r")?.map((node) => node.id)).toEqual(["a", "b"]);
    expect(children.get("a")?.map((node) => node.id)).toEqual(["a1", "a2"]);
  });
});

describe("revealViewport", () => {
  const size = { width: 1000, height: 600 };
  const at = { x: 0, y: 0, zoom: 1 };
  // The unfolded node and its children: 7 children of 64 px with 28 px between them, a column to the right.
  const branch = (top: number) => ({ x: 0, y: top, width: 620, height: 7 * 92 - 28 });

  it("leaves the view alone when the branch is inside it", () => {
    expect(revealViewport({ x: 100, y: 100, width: 300, height: 200 }, 200, at, size)).toBeNull();
  });

  it("moves without zooming when the branch fits but runs off an edge", () => {
    const view = revealViewport({ x: 100, y: 450, width: 300, height: 200 }, 550, at, size)!;
    expect(view.zoom).toBe(1);
    expect(view.y + 450).toBeGreaterThanOrEqual(24);
    expect(view.y + 450 + 200).toBeLessThanOrEqual(600 - 24);
  });

  it("places a branch that fits exactly as fitting, despite the rounding of the zoom", () => {
    // At this height the zoom that fits the branch gives a span one rounding step over the room, with the node at the bottom.
    const box = { x: 0, y: 0, width: 300, height: 520.6000000000156 };
    const view = revealViewport(box, 500, at, { width: 1000, height: 500 })!;
    expect(view.y).toBeCloseTo(24, 6);
    expect(view.y + box.height * view.zoom).toBeLessThanOrEqual(500 - 24 + 0.001);
  });

  it("zooms out only as far as the branch needs, and puts all of it on screen", () => {
    const box = branch(-300);
    const view = revealViewport(box, 300, at, size)!;
    expect(view.zoom).toBeLessThan(1);
    expect(view.zoom).toBeGreaterThanOrEqual(MIN_READ_ZOOM);
    expect(box.y * view.zoom + view.y).toBeGreaterThanOrEqual(24 - 1e-6);
    expect((box.y + box.height) * view.zoom + view.y).toBeLessThanOrEqual(600 - 24 + 1e-6);
    // The fit is tight: no more zoom-out than the 552 px of room asks for.
    expect(view.zoom).toBeCloseTo(552 / box.height, 5);
  });

  it("never zooms below a readable size, and starts a tall branch at its top with the parent in view", () => {
    // A column 1 200 px tall, 1 020 px at 0.85, with the parent 500 px below its top, a little above the middle.
    const box = { x: 0, y: -500, width: 620, height: 1200 };
    const view = revealViewport(box, 0, at, size)!;
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    // The first child is on screen at the top, and so is the parent.
    expect(box.y * view.zoom + view.y).toBeCloseTo(24);
    const parent = 0 * view.zoom + view.y;
    expect(parent).toBeGreaterThanOrEqual(24);
    expect(parent).toBeLessThanOrEqual(600 - 24);
  });

  it("centres a branch too tall for the canvas on its parent when the top would hide it", () => {
    const box = { x: 0, y: -2000, width: 620, height: 4000 };
    const view = revealViewport(box, 0, at, size)!;
    expect(view.zoom).toBe(MIN_READ_ZOOM);
    expect(0 * view.zoom + view.y).toBeCloseTo(300);
  });

  it("does not zoom in when the view is zoomed out past the readable size already", () => {
    const view = revealViewport({ x: 0, y: -2000, width: 620, height: 4000 }, 0, { x: 0, y: 0, zoom: 0.3 }, size)!;
    expect(view.zoom).toBe(0.3);
  });
});

describe("sideLink", () => {
  it("runs outside both boxes, further out the longer the way round, but never far", () => {
    const [path, x, y] = sideLink({ x: 200, y: 20 }, { x: 160, y: 120 });
    expect(path).toBe("M200,20 C234,20 234,120 160,120");
    expect(y).toBe(70);
    expect(x).toBeGreaterThan(200);
    const [, far] = sideLink({ x: 200, y: 20 }, { x: 200, y: 4_000 });
    expect(far).toBeGreaterThan(x);
    expect(far).toBeLessThan(200 + COLUMN_GAP);
  });
});
