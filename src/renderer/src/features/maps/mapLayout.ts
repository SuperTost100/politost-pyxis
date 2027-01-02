import {
  childrenOf,
  COLUMN_INDENT,
  layoutColumn,
  layoutTree,
  NODE_MIN_HEIGHT,
  NODE_WIDTH,
  TIGHT_COLUMN_GAP,
  movesClear,
  radialDirection,
  radialPlan,
  type Item,
  type RadialPlan,
  type Size,
} from "../../../../shared/map-layout";

export {
  COLUMN_GAP,
  COLUMN_INDENT,
  NODE_MIN_HEIGHT,
  NODE_WIDTH,
  SIBLING_GAP,
  TIGHT_COLUMN_GAP,
  RADIAL_SQUASH,
  layoutColumn,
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
/** The smallest zoom the canvas allows, by a pinch, ⌘ or Ctrl with a scroll, or the fit button. */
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
type View = Point & { zoom: number };
type Box = Point & Size;
type DrawnBox = Box & { link?: true };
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

/**
 * How a map is drawn in the window it has. The roomy layout and the `tight` one differ in their free space. A tight tree
 * whose first level does not fit gives its first-level concepts up to `first` px, so that their names take fewer lines,
 * or, with no room for that, turns into a column `column` px wide.
 */
export type MapForm = { tight: boolean; first?: number; column?: number };
/** A link outside the hierarchy. */
export type MapLink = { from: string; to: string };

/** The narrowest a concept of a column gets, however deep it is: the width concepts have in a narrow window. */
const COLUMN_LEAST = 176;

/** How many concepts hang under each one, at any depth. */
function countsOf(nodes: Item[]): Map<string, number> {
  const children = childrenOf(nodes);
  const counts = new Map<string, number>();
  const count = (id: string): number => {
    const total = (children.get(id) ?? []).reduce((sum, child) => sum + 1 + count(child.id), 0);
    counts.set(id, total);
    return total;
  };
  for (const node of nodes) if (node.parent === null) count(node.id);
  return counts;
}

/**
 * How wide each concept may get in `form`, for those that do not keep the stylesheet's own limit. In a column a concept
 * and its fold button reach the column's right edge, and room is kept for the button's count, so folding a branch does
 * not change a width.
 */
export function limitsOf(nodes: Item[], form: MapForm): Map<string, number> {
  const limits = new Map<string, number>();
  const root = nodes.find((node) => node.parent === null);
  if (!root) return limits;
  if (form.first) for (const node of nodes) if (node.parent === root.id) limits.set(node.id, form.first);
  if (form.column) {
    const counts = countsOf(nodes);
    for (const [id, depth] of depthsOf(nodes)) {
      const count = counts.get(id) ?? 0;
      const button = count ? FOLD_GAP + foldSize(count).width : 0;
      limits.set(id, Math.max(COLUMN_LEAST, Math.floor(form.column - depth * COLUMN_INDENT - button)));
    }
  }
  return limits;
}

export type MapPlacing<T> = {
  shown: T[];
  hidden: Map<string, number>;
  /** The radial layout's rings and bands; nothing in the tree. */
  plan: RadialPlan | null;
  /** Each node that shows with the corner it is drawn at. */
  spots: Array<{ node: T; at: Point }>;
  /** The concepts that show, as they are drawn. */
  concepts: Box[];
  /** Everything drawn: the nodes and their fold buttons, all of them or those of some nodes. All of them come with the
   * links that swing out past the side of the concepts they join, marked `link`. */
  boxes: DrawnBox[];
  boxesOf: (ids: ReadonlySet<string>) => Box[];
  /** In a column, how far right a link between these two concepts has to pass to clear the rows between them. */
  clearOf: (from: string, to: string) => number | undefined;
  /** How many dragged concepts are drawn beside their place, because another concept stands there. */
  moved: number;
  /** The place to store for a node dropped at `at`, which is always one of the roomy layout, and whether it was `moved`
   * off a concept it was dropped on. */
  stored: (id: string, at: Point) => Point & { moved: boolean };
};

/**
 * Lays out the nodes that show with `collapsed` folded, by their measured `sizes`. A node the student dragged (`pinned`)
 * keeps the place it was dropped on, or the nearest one clear of the other concepts (`movesClear`). `tight` draws the same map with less free space, and `column` draws the tree as a
 * column. The places stored in the map are those of the roomy layout, so there a pinned node keeps its distance from the
 * place the layout would give it, and a drop is stored the same way back: the window's size never changes where a student
 * put a concept. That roomy layout is the one of the `plain` sizes, those of concepts no form made wider. `links` are the
 * links outside the hierarchy.
 */
export function placeMap<T extends Placed>(
  nodes: T[],
  collapsed: Set<string>,
  sizes: ReadonlyMap<string, Size>,
  {
    radial,
    tight,
    column,
    links = [],
    plain = sizes,
  }: MapForm & { radial: boolean; links?: readonly MapLink[]; plain?: ReadonlyMap<string, Size> },
): MapPlacing<T> {
  const { shown, hidden } = visibleNodes(nodes, collapsed);
  const size = (id: string) => sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_MIN_HEIGHT };
  const heights = new Map(shown.map((node) => [node.id, size(node.id).height]));
  const plan = radial ? radialPlan(shown, sizes, tight) : null;
  const turned = !radial && Boolean(column);
  const places =
    plan?.places ??
    (turned
      ? layoutColumn(shown, heights)
      : layoutTree(shown, heights, tight ? new Map(shown.map((node) => [node.id, size(node.id).width])) : undefined));
  let roomyPlaces: ReadonlyMap<string, Point> | undefined;
  /** How far a node's place in this layout is from its place in the roomy one. */
  const shift = (id: string): Point => {
    if (!tight) return { x: 0, y: 0 };
    roomyPlaces ??= radial
      ? radialPlan(shown, plain).places
      : layoutTree(shown, new Map(shown.map((node) => [node.id, (plain.get(node.id) ?? size(node.id)).height])));
    const [here, there] = [places.get(id), roomyPlaces.get(id)];
    return here && there ? { x: here.x - there.x, y: here.y - there.y } : { x: 0, y: 0 };
  };
  const placed = shown.map((node) => {
    const place = places.get(node.id);
    if (!node.pinned && place) return { node, at: place };
    const by = shift(node.id);
    return { node, at: { x: node.x + by.x, y: node.y + by.y } };
  });
  const parents = parentIds(nodes);
  const drawn = ({ node, at }: (typeof placed)[number]): Box[] => {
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
  const clear = (list: typeof placed): ReadonlyMap<string, Point> =>
    !list.some(({ node }) => node.pinned) ? new Map() : movesClear(list.map((spot) => ({ id: spot.node.id, pinned: spot.node.pinned, boxes: drawn(spot) })));
  const moves = clear(placed);
  const by = ({ x, y }: Point, move?: Point) => (move ? { x: x + move.x, y: y + move.y } : { x, y });
  const spots = moves.size ? placed.map(({ node, at }) => ({ node, at: by(at, moves.get(node.id)) })) : placed;
  const boxes = spots.flatMap(drawn);
  const own = new Map(spots.map(({ node, at }) => [node.id, { ...at, ...size(node.id) }]));
  const rightOf = (box: Box) => ({ x: box.x + box.width, y: box.y + box.height / 2 });
  const clearOf = (from: string, to: string) => {
    const [a, b] = [own.get(from), own.get(to)];
    if (!turned || !a || !b) return undefined;
    const [top, bottom] = [Math.min(a.y, b.y), Math.max(a.y + a.height, b.y + b.height)];
    return Math.max(...boxes.filter((box) => box.y < bottom && box.y + box.height > top).map((box) => box.x + box.width));
  };
  // A radial map shows such a link only while one of its ends is selected, so it does not count there.
  const swung = (radial ? [] : links).flatMap(({ from, to }): DrawnBox[] => {
    const [a, b] = [own.get(from), own.get(to)];
    if (!a || !b || !(turned || besideEachOther(a.x, b.x))) return [];
    const [start, end] = [rightOf(a), rightOf(b)];
    const x = Math.min(start.x, end.x);
    const y = Math.min(start.y, end.y);
    return [{ x, y, width: sideReach(start, end, clearOf(from, to)) - x, height: Math.abs(end.y - start.y), link: true }];
  });
  return {
    shown,
    hidden,
    plan,
    spots,
    concepts: [...own.values()],
    boxes: [...boxes, ...swung],
    clearOf,
    boxesOf: (ids) => spots.filter(({ node }) => ids.has(node.id)).flatMap(drawn),
    moved: moves.size,
    stored: (id, at) => {
      // The one that was dropped gives way, also to the others the student dragged.
      const move = clear(spots.map((spot) => ({ node: { ...spot.node, pinned: spot.node.id === id }, at: spot.node.id === id ? at : spot.at }))).get(id);
      const from = shift(id);
      const to = by(at, move);
      return { x: to.x - from.x, y: to.y - from.y, moved: Boolean(move) };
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
/** How far a link that swings out may go into the free margin at the canvas's side. */
const LINK_ROOM = 12;
/** The box round the concepts and their fold buttons, and how far right the links go on past it. */
function extent(boxes: DrawnBox[]): { map: Box; reach: number } {
  const map = around(boxes.filter((box) => !box.link));
  return { map, reach: Math.max(0, ...boxes.map((box) => box.x + box.width - map.x - map.width)) };
}
/**
 * The largest zoom, up to 1, at which all of the boxes fit in the room. A link that swings out past the last column has
 * as much room left free on the other side, so that the concepts stay centred, down to MIN_READ_ZOOM.
 */
function fitZoom(boxes: DrawnBox[], room: Box): number {
  const { map, reach } = extent(boxes);
  const fit = Math.min(1, room.width / map.width, room.height / map.height, (room.width + LINK_ROOM) / (map.width + reach));
  const even = Math.min(fit, (room.width + 2 * LINK_ROOM) / (map.width + 2 * reach));
  return Math.min(fit, Math.max(even, MIN_READ_ZOOM));
}
/** The concepts in the middle of the room, or as near it as leaves a link that swings out in the canvas. */
function centredIn(boxes: DrawnBox[], room: Box, zoom: number): View {
  const { map, reach } = extent(boxes);
  const middle = room.x + (room.width - map.width * zoom) / 2;
  const farthest = room.x + room.width + LINK_ROOM - (map.width + reach) * zoom;
  return {
    zoom,
    x: (map.width * zoom > room.width ? middle : Math.max(room.x, Math.min(middle, farthest))) - map.x * zoom,
    y: room.y + (room.height - map.height * zoom) / 2 - map.y * zoom,
  };
}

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
    if (fitZoom(boxes, roomIn(size, level + 1 < total)) < MIN_READ_ZOOM) break;
    level++;
  }
  return level;
}

type MapOptions = { radial: boolean; links?: readonly MapLink[] };
/** The size of every concept when the map is drawn in a form. */
export type Measure = (form: MapForm) => ReadonlyMap<string, Size>;
export type Arrangement<T> = { form: MapForm; sizes: ReadonlyMap<string, Size>; placing: MapPlacing<T>; fit: number };

/** The map in `form`, and the zoom at which all of it shows. */
export function layForm<T extends Placed>(
  nodes: T[],
  collapsed: Set<string>,
  measure: Measure,
  size: Size,
  form: MapForm,
  { radial, links }: MapOptions,
): Arrangement<T> {
  const sizes = measure(form);
  const placing = placeMap(nodes, collapsed, sizes, { ...form, radial, links, plain: measure({ tight: false }) });
  return { form, sizes, placing, fit: fitZoom(placing.boxes, roomIn(size, placing.hidden.size > 0)) };
}

/** How much wider the first level gets at each step. */
const FIRST_STEP = 40;

/**
 * The form in which the concepts that show with `collapsed` folded are drawn in a canvas of `size`. The roomy layout,
 * when nothing is folded and it reads whole; otherwise the tight one, if it fits at its own size. A tree that does not
 * gets a wider first level: the least width at which all of it shows at its own size, or else the one that shows it
 * largest. Where the window has no room for a wider level, the tree turns into a column instead, once its first level
 * does not fit at its own size or, with deeper concepts on show, once it no longer reads whole.
 *
 * A concept the student dragged keeps its distance from its place in the layout, so in another form it could land on a
 * concept it was clear of and be moved off it. Such a form is not taken.
 */
export function arrange<T extends Placed>(
  nodes: T[],
  collapsed: Set<string>,
  measure: Measure,
  size: Size,
  options: MapOptions,
): Arrangement<T> {
  const lay = (form: MapForm) => layForm(nodes, collapsed, measure, size, form, options);
  if (!visibleNodes(nodes, collapsed).hidden.size) {
    const roomy = lay({ tight: false });
    if (roomy.fit >= MIN_READ_ZOOM) return roomy;
  }
  let best = lay({ tight: true });
  const root = best.placing.shown[0];
  if (options.radial || !root || best.fit >= 1) return best;
  const least = best.placing.moved;
  const consider = (form: MapForm) => {
    const next = lay(form);
    if (next.fit > best.fit + 1e-6 && next.placing.moved <= least) best = next;
  };
  const counts = countsOf(nodes);
  const count = Math.max(0, ...nodes.filter((node) => node.parent === root.id).map((node) => counts.get(node.id) ?? 0));
  const { width } = roomIn(size, false);
  const most = Math.floor(
    width - (best.sizes.get(root.id)?.width ?? NODE_WIDTH) - TIGHT_COLUMN_GAP - (count ? FOLD_GAP + foldSize(count).width : 0),
  );
  if (most < NODE_WIDTH + FIRST_STEP) {
    const deeper = best.placing.shown.some((node) => node.parent !== null && node.parent !== root.id);
    if (!deeper || best.fit < MIN_READ_ZOOM) consider({ tight: true, column: width });
    return best;
  }
  for (let first = NODE_WIDTH + FIRST_STEP; best.fit < 1 && first < most + FIRST_STEP; first += FIRST_STEP)
    consider({ tight: true, first: Math.min(first, most) });
  return best;
}

/**
 * How a map opens: whole when it reads at MIN_READ_ZOOM or more in one of its forms (see `arrange`). Otherwise its
 * deepest levels close, one at a time, until the rest does. The first level always shows, in the form that shows most of
 * it, also when it does not fit (`startViewport` then starts the map at its first concept). A level with a concept not
 * measured yet is not considered.
 */
export function openingOf(
  nodes: Placed[],
  sizes: ReadonlyMap<string, Size>,
  size: Size,
  radial: boolean,
  { links, measure = () => sizes }: { links?: readonly MapLink[]; measure?: Measure } = {},
): MapForm & { collapsed: Set<string> } {
  const options = { radial, links };
  if (!nodes.length) return { collapsed: new Set(), tight: false };
  for (let level = Math.max(1, levelsOf(nodes, new Set()).total); ; level--) {
    const collapsed = foldBelow(nodes, level);
    if (level > 1 && visibleNodes(nodes, collapsed).shown.some((node) => !sizes.has(node.id))) continue;
    const { form, fit } = arrange(nodes, collapsed, measure, size, options);
    if (level === 1 || fit >= MIN_READ_ZOOM) return { collapsed, ...form };
  }
}

/**
 * The opening view: everything that shows, centred, never zoomed in past 1 or out past MIN_READ_ZOOM. When even the
 * first level does not fit, the map stays at MIN_READ_ZOOM and the student scrolls: a side that fits is centred, and one
 * that does not is placed round the root's middle, as near as it gets without leaving empty canvas past the map's edge,
 * so a tree that grows to the right starts at its root. `line` says that the levels line is on the canvas. With `top`, as
 * for a tree, a map too tall starts at its top edge instead, so its first concepts show, as long as its root shows too.
 */
export function startViewport(
  boxes: DrawnBox[],
  root: Box,
  size: Size,
  line = false,
  top = false,
): View {
  const map = around(boxes);
  const room = roomIn(size, line);
  const fit = fitZoom(boxes, room);
  if (fit >= MIN_READ_ZOOM) return centredIn(boxes, room, fit);
  const zoom = MIN_READ_ZOOM;
  const centred = centredIn(boxes, room, zoom);
  const along = (low: number, span: number, middle: number, start: number, length: number, whole: number) => {
    if (span * zoom <= length) return whole;
    return Math.min(start - low * zoom, Math.max(start + length - (low + span) * zoom, start + length / 2 - middle * zoom));
  };
  const fromTop = top && map.height * zoom > room.height && (root.y + root.height - map.y) * zoom <= room.height;
  return {
    zoom,
    x: along(map.x, map.width, root.x + root.width / 2, room.x, room.width, centred.x),
    y: fromTop ? room.y - map.y * zoom : along(map.y, map.height, root.y + root.height / 2, room.y, room.height, centred.y),
  };
}

/**
 * The view of the "Adatta la mappa" button and of "Apri tutto": the whole map, centred, never zoomed in past 1. Unlike
 * the opening view (`startViewport`) it has no readable minimum, since the student asked to see everything and zooms in
 * where they want to read. It goes down to the canvas's own smallest zoom, and a map too big even for that is centred at
 * that zoom, so the button always changes the view while part of the map is outside it.
 */
export function fitViewport(boxes: DrawnBox[], size: Size, line = false): View {
  const room = roomIn(size, line);
  return centredIn(boxes, room, Math.max(CANVAS_MIN_ZOOM, fitZoom(boxes, room)));
}

/** What `box` covers on screen in `view`. */
const onScreen = (box: Box, view: View) => ({
  left: box.x * view.zoom + view.x,
  top: box.y * view.zoom + view.y,
  right: (box.x + box.width) * view.zoom + view.x,
  bottom: (box.y + box.height) * view.zoom + view.y,
});
type Edges = ReturnType<typeof onScreen>;

/**
 * The view after a branch opens: null when all of the map is in view already, and otherwise the whole map, centred, no
 * larger than it is drawn now. Only for a map that reads whole (`fit` of `layForm`).
 */
export function wholeViewport(boxes: DrawnBox[], view: View, size: Size, line: boolean): View | null {
  const { map, reach } = extent(boxes);
  const room = roomIn(size, line);
  const now = onScreen(map, view);
  const NEAR = 1;
  if (
    now.left >= room.x - NEAR &&
    now.top >= room.y - NEAR &&
    now.right <= room.x + room.width + NEAR &&
    now.right + reach * view.zoom <= room.x + room.width + LINK_ROOM + NEAR &&
    now.bottom <= room.y + room.height + NEAR
  )
    return null;
  return centredIn(boxes, room, Math.min(view.zoom, fitZoom(boxes, room)));
}

export type Side = "up" | "down" | "left" | "right";
export type Cut = Edges & { side: Side };

/**
 * The concepts that are not whole on the canvas, each with the side it leaves by most. One that lies in the margin a fitted
 * map keeps is whole; one under the levels line or the band of the tools is not.
 */
export function outOfView(concepts: Box[], view: View, size: Size, line: boolean): Cut[] {
  const top = line ? LEVELS_LINE : 0;
  const room = { x: 0, y: top, width: size.width, height: size.height - top - TOOLS_STRIP };
  return concepts.flatMap((box) => {
    const at = onScreen(box, view);
    const over: Array<[Side, number]> = [
      ["up", room.y - at.top],
      ["down", at.bottom - room.y - room.height],
      ["left", room.x - at.left],
      ["right", at.right - room.x - room.width],
    ];
    const [side, by] = over.reduce((most, next) => (next[1] > most[1] ? next : most));
    // A pixel of slack for the rounding of a map fitted to the room.
    return by > 1 ? [{ side, ...at }] : [];
  });
}

/**
 * The view a step toward the concepts that are out of it on `side`: until the nearest of them is the first thing in the
 * canvas, by a canvas at most, so none is skipped. It stops at the map's edge.
 */
export function stepToward(side: Side, cuts: Cut[], boxes: Box[], view: View, size: Size, line: boolean): View {
  const there = cuts.filter((cut) => cut.side === side);
  if (!there.length) return view;
  const room = roomIn(size, line);
  const map = onScreen(around(boxes), view);
  const [right, bottom] = [room.x + room.width, room.y + room.height];
  // `away` is how far each cut concept is from being the first in view. One larger than the canvas is there already, and
  // the step then goes on along it.
  const step = (span: number, away: number[], edge: number) =>
    Math.max(0, Math.min(span, edge, ...away.filter((far) => far > 1)));
  if (side === "down")
    return { ...view, y: view.y - step(room.height, there.map((cut) => cut.top - room.y), map.bottom - bottom) };
  if (side === "up")
    return { ...view, y: view.y + step(room.height, there.map((cut) => bottom - cut.bottom), room.y - map.top) };
  if (side === "right")
    return { ...view, x: view.x - step(room.width, there.map((cut) => cut.left - room.x), map.right - right) };
  return { ...view, x: view.x + step(room.width, there.map((cut) => right - cut.right), room.x - map.left) };
}

/** Half the height a chip at the canvas's side takes, with a little space round it, and the width it may take. */
const CHIP_HALF = 19;
const CHIP_WIDTH = 130;

/** Where a chip at the canvas's left or right side stands: as near its middle as the concepts drawn there leave free. */
export function chipHeight(side: "left" | "right", boxes: DrawnBox[], view: View, size: Size, line: boolean): number {
  const room = roomIn(size, line);
  const middle = room.y + room.height / 2;
  const [from, to] = side === "left" ? [0, CHIP_WIDTH] : [size.width - CHIP_WIDTH, size.width];
  const near = boxes.filter((box) => !box.link).map((box) => onScreen(box, view)).filter((box) => box.right > from && box.left < to);
  let best = { cost: Infinity, y: middle };
  for (let y = room.y + CHIP_HALF; y <= room.y + room.height - CHIP_HALF; y += 2) {
    const over = near.reduce(
      (sum, box) => sum + Math.max(0, Math.min(box.bottom, y + CHIP_HALF) - Math.max(box.top, y - CHIP_HALF)),
      0,
    );
    // Covering a concept counts for far more than standing off the middle.
    const cost = over * 20 + Math.abs(y - middle);
    if (cost < best.cost) best = { cost, y };
  }
  return best.y;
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

/** Whether two concepts whose left edges are at `a` and `b` stand in one column, with no free side between them. */
export const besideEachOther = (a: number, b: number) => Math.abs(a - b) < NODE_MIN_HEIGHT;

/** How far past the rows it goes round a link in a column of rows passes, and the radius of its corners. */
const CLEAR = 12;
const CORNER = 9;

/**
 * A link between two concepts of one column, from the right side of one to the right side of the other: a curve that
 * swings out past both, a little further the more it goes round. In a tree turned into a column the rows between the two
 * can be wider than both, so there it runs down past `clear`, their right edge, and turns square. Returned as React Flow
 * does: the path and its middle.
 */
export function sideLink(from: Point, to: Point, clear?: number): [string, number, number] {
  if (clear !== undefined) {
    const out = Math.max(from.x, to.x, clear) + CLEAR;
    const down = Math.sign(to.y - from.y);
    const corner = Math.min(CORNER, Math.abs(to.y - from.y) / 2);
    return [
      `M${from.x},${from.y} H${out - corner} Q${out},${from.y} ${out},${from.y + down * corner} V${to.y - down * corner} Q${out},${to.y} ${out - corner},${to.y} H${to.x}`,
      out,
      (from.y + to.y) / 2,
    ];
  }
  const out = Math.max(from.x, to.x) + Math.min(56, 24 + Math.abs(to.y - from.y) * 0.1);
  return [
    `M${from.x},${from.y} C${out},${from.y} ${out},${to.y} ${to.x},${to.y}`,
    (from.x + 6 * out + to.x) / 8,
    (from.y + to.y) / 2,
  ];
}
/** The furthest right `sideLink` gets. */
function sideReach(from: Point, to: Point, clear?: number): number {
  const edge = Math.max(from.x, to.x);
  if (clear !== undefined) return Math.max(edge, clear) + CLEAR;
  // Its curve gets at most three quarters of the way to the points that pull it out.
  return edge + 0.75 * Math.min(56, 24 + Math.abs(to.y - from.y) * 0.1);
}

type Row = Point & Size;
/**
 * The link from a concept to one under it in a column: down from the parent's lower left, then a short turn into the
 * child. Boxes are where they are drawn now, so the link follows them while they move.
 */
export function columnLink(parent: Row, child: Row): string {
  const x = parent.x + CORNER;
  const from = parent.y + parent.height - 1;
  const to = child.y + child.height / 2;
  const corner = Math.max(0, Math.min(CORNER, to - from, child.x - x));
  return `M${x},${from} V${to - corner} Q${x},${to} ${x + corner},${to} H${child.x}`;
}
