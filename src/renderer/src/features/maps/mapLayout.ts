import {
  childrenOf,
  layoutTree,
  NODE_MIN_HEIGHT,
  NODE_WIDTH,
  radialDirection,
  radialPlan,
  type Item,
  type RadialPlan,
  type Size,
} from "../../../../shared/map-layout";

export {
  COLUMN_GAP,
  NODE_MIN_HEIGHT,
  NODE_WIDTH,
  SIBLING_GAP,
  TIGHT_COLUMN_GAP,
  RADIAL_SQUASH,
  layoutRadial,
  layoutTree,
  radialDirection,
  radialLink,
  radialPlan,
  smoothPath,
} from "../../../../shared/map-layout";

/**
 * The smallest zoom the view moves to on its own, when a map opens and after an unfold. A concept's label is 14 px
 * times the text size setting (0.94 at the smallest, 1.12 at the largest), so 0.85 keeps it at 11 px or more on screen
 * at every text size (11.2 px at the smallest). Below that the labels are too small to read. The student can still zoom
 * out by hand as far as the canvas's own minimum.
 */
export const MIN_READ_ZOOM = 0.85;
/**
 * How far a map opens zoomed out when even its first level alone does not fit at MIN_READ_ZOOM but nearly does: its labels
 * are 10 px or a little more, which reads better than a concept cut in half at the canvas's edge.
 */
export const FIRST_LEVEL_ZOOM = 0.75;
/** The smallest zoom the canvas allows, by the mouse wheel, the pinch or the fit button. */
export const CANVAS_MIN_ZOOM = 0.15;

/** Ids of nodes that have at least one child. */
export function parentIds(nodes: Item[]): Set<string> {
  return new Set(childrenOf(nodes).keys());
}

/** How many steps each node is from the root. */
function depthsOf(nodes: Item[]): Map<string, number> {
  const children = childrenOf(nodes);
  const depths = new Map<string, number>();
  let row = nodes.filter((node) => node.parent === null).slice(0, 1);
  for (let depth = 0; row.length; depth++) {
    for (const node of row) depths.set(node.id, depth);
    row = row.flatMap((node) => children.get(node.id) ?? []);
  }
  return depths;
}

/** The nodes to fold so that `level` levels show under the root. */
export function foldBelow(nodes: Item[], level: number): Set<string> {
  const depths = depthsOf(nodes);
  return new Set([...parentIds(nodes)].filter((id) => (depths.get(id) ?? 0) >= level));
}

/** How many levels a map has under its root, and how many of them show whole with `collapsed` folded. */
export function levelsOf(nodes: Item[], collapsed: ReadonlySet<string>): { shown: number; total: number } {
  const depths = depthsOf(nodes);
  const total = Math.max(0, ...depths.values());
  const folded = [...parentIds(nodes)].filter((id) => collapsed.has(id)).map((id) => depths.get(id) ?? 0);
  return { shown: Math.min(total, ...folded), total };
}

/** Nodes not hidden inside a folded branch, plus how many each folded node hides. */
export function visibleNodes<T extends Item>(
  nodes: T[],
  collapsed: Set<string>,
) {
  const children = childrenOf(nodes);
  const root = nodes.find((node) => node.parent === null);
  const hidden = new Map<string, number>();
  const shown: T[] = [];
  const count = (id: string): number =>
    (children.get(id) ?? []).reduce(
      (sum, child) => sum + 1 + count(child.id),
      0,
    );
  const walk = (node: T) => {
    shown.push(node);
    if (collapsed.has(node.id)) {
      const total = count(node.id);
      if (total) hidden.set(node.id, total);
      return;
    }
    for (const child of children.get(node.id) ?? []) walk(child);
  };
  if (root) walk(root);
  return { shown, hidden };
}

type Point = { x: number; y: number };
type Box = Point & Size;
type Placed = Item & Point & { pinned?: boolean };

// How far the middle of a fold button stands out from the edge its links leave, and how far from its side in the tree.
export const FOLD_OUT = 18;
const FOLD_GAP = 6;
/** A fold button's size: a chevron, and on a closed branch the count beside it. */
const foldSize = (hidden: number): Size => ({
  width: hidden ? 27 + 7.3 * String(hidden).length : 24,
  height: 24,
});

/** Where a ray from the root at `angle` leaves a box of `size`, as shares of that size, and the ray's direction. */
export function outward(angle: number, size: Size): { x: number; y: number; dx: number; dy: number } {
  const way = radialDirection(angle);
  const t = Math.min(
    way.x ? size.width / 2 / Math.abs(way.x) : Infinity,
    way.y ? size.height / 2 / Math.abs(way.y) : Infinity,
  );
  return { x: 0.5 + (way.x * t) / size.width, y: 0.5 + (way.y * t) / size.height, dx: way.x, dy: way.y };
}

export type MapPlacing<T> = {
  shown: T[];
  hidden: Map<string, number>;
  /** The radial layout's rings and bands; nothing in the tree. */
  plan: RadialPlan | null;
  /** Each node that shows with the corner it is drawn at. */
  spots: Array<{ node: T; at: Point }>;
  /** Everything drawn: the nodes and their fold buttons, all of them or those of some nodes. */
  boxes: Box[];
  boxesOf: (ids: ReadonlySet<string>) => Box[];
  /** The place to store for a node dropped at `at`, which is always one of the roomy layout. */
  stored: (id: string, at: Point) => Point;
};

/**
 * Lays out the nodes that show with `collapsed` folded, by their measured `sizes`. A node the student dragged (`pinned`)
 * keeps the place it was dropped on. `tight` draws the same map with less free space. The places stored in the map are
 * those of the roomy layout, so there a pinned node keeps its distance from the place the layout would give it, and a
 * drop is stored the same way back: the window's size never changes where a student put a concept.
 */
export function placeMap<T extends Placed>(
  nodes: T[],
  collapsed: Set<string>,
  sizes: ReadonlyMap<string, Size>,
  { radial, tight }: { radial: boolean; tight: boolean },
): MapPlacing<T> {
  const { shown, hidden } = visibleNodes(nodes, collapsed);
  const size = (id: string) => sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_MIN_HEIGHT };
  const heights = new Map(shown.map((node) => [node.id, size(node.id).height]));
  const plan = radial ? radialPlan(shown, sizes, tight) : null;
  const places =
    plan?.places ?? layoutTree(shown, heights, tight ? new Map(shown.map((node) => [node.id, size(node.id).width])) : undefined);
  let roomyPlaces: ReadonlyMap<string, Point> | undefined;
  /** How far a node's place in this layout is from its place in the roomy one. */
  const shift = (id: string): Point => {
    if (!tight) return { x: 0, y: 0 };
    roomyPlaces ??= radial ? radialPlan(shown, sizes).places : layoutTree(shown, heights);
    const [here, there] = [places.get(id), roomyPlaces.get(id)];
    return here && there ? { x: here.x - there.x, y: here.y - there.y } : { x: 0, y: 0 };
  };
  const spots = shown.map((node) => {
    const place = places.get(node.id);
    if (!node.pinned && place) return { node, at: place };
    const by = shift(node.id);
    return { node, at: { x: node.x + by.x, y: node.y + by.y } };
  });
  const parents = parentIds(nodes);
  const drawn = ({ node, at }: (typeof spots)[number]): Box[] => {
    const own = { ...at, ...size(node.id) };
    if (!parents.has(node.id)) return [own];
    const button = foldSize(hidden.get(node.id) ?? 0);
    if (!plan || node.parent === null)
      return [own, { x: own.x + own.width + FOLD_GAP, y: own.y + (own.height - button.height) / 2, ...button }];
    const out = outward(plan.polar.get(node.id)?.angle ?? 0, own);
    return [
      own,
      {
        x: own.x + out.x * own.width + out.dx * FOLD_OUT - button.width / 2,
        y: own.y + out.y * own.height + out.dy * FOLD_OUT - button.height / 2,
        ...button,
      },
    ];
  };
  return {
    shown,
    hidden,
    plan,
    spots,
    boxes: spots.flatMap(drawn),
    boxesOf: (ids) => spots.filter(({ node }) => ids.has(node.id)).flatMap(drawn),
    stored: (id, at) => {
      const by = shift(id);
      return { x: at.x - by.x, y: at.y - by.y };
    },
  };
}

// What the view keeps free round the map: a margin at the sides, the canvas's tools along the bottom, and at the top a
// margin or, while branches are closed, the line that says how many levels show.
const SIDE = 16;
export const TOOLS_STRIP = 56;
export const LEVELS_LINE = 40;

/** The part of a canvas of `size` a map is fitted into. */
function roomIn(size: Size, line: boolean): Box {
  const top = line ? LEVELS_LINE : SIDE;
  return { x: SIDE, y: top, width: size.width - 2 * SIDE, height: size.height - top - TOOLS_STRIP };
}
/** The box round all of `boxes`. */
export function around(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
}
const fitZoom = (map: Box, room: Box) => Math.min(1, room.width / map.width, room.height / map.height);
const centredIn = (map: Box, room: Box, zoom: number) => ({
  zoom,
  x: room.x + (room.width - map.width * zoom) / 2 - map.x * zoom,
  y: room.y + (room.height - map.height * zoom) / 2 - map.y * zoom,
});

/** No concept is drawn smaller than this, whatever its label and the text size. */
const LEAST_SIZE: Size = { width: 36, height: 33 };

/**
 * The most levels worth drawing to find out how a map opens, before any concept is measured: those that would fit if
 * every label were as small as a label can be. A map of 2,000 concepts is then opened by measuring a few dozen.
 */
export function levelsToMeasure(nodes: Placed[], size: Size, radial: boolean): number {
  const { total } = levelsOf(nodes, new Set());
  const least = new Map(nodes.map((node) => [node.id, LEAST_SIZE]));
  const free = nodes.map((node) => ({ ...node, pinned: false }));
  let level = Math.min(1, total);
  while (level < total) {
    const { boxes } = placeMap(free, foldBelow(free, level + 1), least, { radial, tight: true });
    if (fitZoom(around(boxes), roomIn(size, level + 1 < total)) < MIN_READ_ZOOM) break;
    level++;
  }
  return level;
}

/**
 * How a map opens: whole when it fits at MIN_READ_ZOOM or more, in the roomy layout or else in the tight one. Otherwise
 * its deepest levels close, one at a time, until the rest fits. The first level always shows, also when it does not fit
 * (`startViewport` then keeps the root in view). A level with a concept not measured yet is not considered.
 */
export function openingOf(
  nodes: Placed[],
  sizes: ReadonlyMap<string, Size>,
  size: Size,
  radial: boolean,
): { collapsed: Set<string>; tight: boolean } {
  const { total } = levelsOf(nodes, new Set());
  const fits = (collapsed: Set<string>, tight: boolean) => {
    const { shown, boxes } = placeMap(nodes, collapsed, sizes, { radial, tight });
    return (
      shown.every((node) => sizes.has(node.id)) &&
      fitZoom(around(boxes), roomIn(size, collapsed.size > 0)) >= MIN_READ_ZOOM
    );
  };
  if (!nodes.length || fits(new Set(), false)) return { collapsed: new Set(), tight: false };
  for (let level = total; level > 1; level--) {
    const collapsed = foldBelow(nodes, level);
    if (fits(collapsed, true)) return { collapsed, tight: true };
  }
  return { collapsed: foldBelow(nodes, 1), tight: true };
}

/**
 * The opening view: everything that shows, centred, never zoomed in past 1 or out past MIN_READ_ZOOM, or
 * FIRST_LEVEL_ZOOM for a first level that nearly fits. When it does not fit even so, the map stays at MIN_READ_ZOOM and the
 * student scrolls: a side that fits is centred, and one
 * that does not is placed round the root's middle, as near as it gets without leaving empty canvas past the map's edge,
 * so a tree that grows to the right starts at its root. `line` says that the levels line is on the canvas.
 */
export function startViewport(
  boxes: Box[],
  root: Box,
  size: Size,
  line = false,
): { x: number; y: number; zoom: number } {
  const map = around(boxes);
  const room = roomIn(size, line);
  const fit = fitZoom(map, room);
  if (fit >= FIRST_LEVEL_ZOOM) return centredIn(map, room, fit);
  const zoom = MIN_READ_ZOOM;
  const along = (low: number, span: number, middle: number, start: number, length: number) => {
    if (span * zoom <= length) return start + (length - span * zoom) / 2 - low * zoom;
    return Math.min(start - low * zoom, Math.max(start + length - (low + span) * zoom, start + length / 2 - middle * zoom));
  };
  return {
    zoom,
    x: along(map.x, map.width, root.x + root.width / 2, room.x, room.width),
    y: along(map.y, map.height, root.y + root.height / 2, room.y, room.height),
  };
}

/**
 * The view of the "Adatta la mappa" button and of "Apri tutto": the whole map, centred, never zoomed in past 1. Unlike
 * the opening view (`startViewport`) it has no readable minimum, since the student asked to see everything and zooms in
 * where they want to read. It goes down to the canvas's own smallest zoom, and a map too big even for that is centred at
 * that zoom, so the button always changes the view while part of the map is outside it.
 */
export function fitViewport(boxes: Box[], size: Size, line = false): { x: number; y: number; zoom: number } {
  const map = around(boxes);
  const room = roomIn(size, line);
  return centredIn(map, room, Math.max(CANVAS_MIN_ZOOM, fitZoom(map, room)));
}

export const REVEAL_MARGIN = 24;
/** A tall branch starts at its top when its node then sits at least this far above the canvas's bottom edge. */
const NODE_ROOM = 72;

/**
 * The view that shows a branch that was just unfolded: `box` holds its node and every node it now shows, and `focus` is
 * the node's own vertical centre. Returns null when the box is inside `size` already, with a margin. Otherwise it keeps
 * the zoom if the box fits, zooms out only as far as it must, never below MIN_READ_ZOOM (or the current zoom, if that
 * is smaller already), and moves the box as little as it can. A box too tall for the canvas at that zoom starts at the
 * top, so the node and its first children show, unless that would push the node itself to the bottom edge, and
 * then it is centred on `focus`. Either way the student scrolls or pans for the rest.
 */
export function revealViewport(
  box: Box,
  focus: number,
  view: { x: number; y: number; zoom: number },
  size: { width: number; height: number },
): { x: number; y: number; zoom: number } | null {
  const m = REVEAL_MARGIN;
  const left = box.x * view.zoom + view.x;
  const top = box.y * view.zoom + view.y;
  if (
    left >= m &&
    top >= m &&
    left + box.width * view.zoom <= size.width - m &&
    top + box.height * view.zoom <= size.height - m
  )
    return null;
  const fit = Math.min((size.width - 2 * m) / box.width, (size.height - 2 * m) / box.height);
  const zoom = Math.min(view.zoom, Math.max(fit, Math.min(MIN_READ_ZOOM, view.zoom)));
  // Where a span starts on screen: as close to where its centre is now as the margins allow.
  const place = (start: number, span: number, centreNow: number, room: number, centre?: number) => {
    // Half a pixel of slack: a span fitted by the zoom above can land one rounding step over the room.
    if (span > room - 2 * m + 0.5) {
      if (centre === undefined) return m;
      // shortcut: NODE_ROOM stands for a node's height with a margin, not the measured size, upgrade if nodes get taller.
      return m + (centre - start) * zoom <= room - NODE_ROOM ? m : room / 2 - (centre - start) * zoom;
    }
    return Math.min(room - m - span, Math.max(m, centreNow - span / 2));
  };
  const x = place(box.x, box.width * zoom, left + (box.width * view.zoom) / 2, size.width);
  const y = place(box.y, box.height * zoom, top + (box.height * view.zoom) / 2, size.height, focus);
  return { zoom, x: x - box.x * zoom, y: y - box.y * zoom };
}

/**
 * A link between two concepts of one column, from the right side of one to the right side of the other: a curve that
 * swings out past both, a little further the more it goes round. Returned as React Flow does: the path and its middle.
 */
export function sideLink(from: { x: number; y: number }, to: { x: number; y: number }): [string, number, number] {
  const out = Math.max(from.x, to.x) + Math.min(56, 24 + Math.abs(to.y - from.y) * 0.1);
  return [
    `M${from.x},${from.y} C${out},${from.y} ${out},${to.y} ${to.x},${to.y}`,
    (from.x + 6 * out + to.x) / 8,
    (from.y + to.y) / 2,
  ];
}
