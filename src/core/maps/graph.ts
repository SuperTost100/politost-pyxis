import { hierarchy, tree } from "d3-hierarchy";
import {
  conceptGraphSchema,
  mapOpSchema,
  type ConceptGraph,
  type MapOp,
  type MapStep,
} from "../../shared/concept-map";
export type { ConceptGraph, MapOp };
export type MapNode = ConceptGraph["nodes"][number];
export type MapEdge = ConceptGraph["edges"][number];

export function validateGraph(graph: ConceptGraph): void {
  conceptGraphSchema.parse(graph);
  const ids = new Set(graph.nodes.map((node) => node.id));
  if (ids.size !== graph.nodes.length) throw new Error("map-duplicate");
  if (graph.nodes.filter((node) => node.parent === null).length !== 1)
    throw new Error("map-root");
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const node of graph.nodes) {
    const seen = new Set([node.id]);
    let parent = node.parent;
    while (parent !== null) {
      if (!ids.has(parent)) throw new Error("map-missing");
      if (seen.has(parent)) throw new Error("map-cycle");
      seen.add(parent);
      parent = byId.get(parent)!.parent;
    }
  }
  const edges = new Set<string>();
  for (const edge of graph.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to))
      throw new Error("map-missing");
    const key = JSON.stringify([edge.from, edge.to]);
    if (edges.has(key)) throw new Error("map-duplicate-edge");
    edges.add(key);
  }
}

export function layoutGraph(graph: ConceptGraph): ConceptGraph {
  validateGraph(graph);
  const nodes = graph.nodes.map((node) => ({ ...node }));
  // A radial map stores no positions: the page and the export both plan it from the concepts' sizes, so a row of an
  // older version keeps the positions it has and nothing reads them.
  if (graph.layout !== "radial") placeTree(nodes);
  return { ...graph, nodes };
}

type Layout = ConceptGraph["layout"];
/** One state of a map, as `undo` and `redo` hold it. */
type State = Pick<ConceptGraph, "nodes" | "edges" | "layout">;

function stateOf(graph: ConceptGraph): State {
  return {
    nodes: graph.nodes.map((node) => ({ ...node })),
    edges: graph.edges.map((edge) => ({ ...edge })),
    layout: graph.layout,
  };
}

/**
 * The concepts and the layout of a map turned to `layout`. A dragged concept keeps the place it was dropped on for the
 * layout it was dropped in: that place waits in `other` while the map is in the other one. A map of an earlier build has
 * one place for each, which is that of the layout it was saved in.
 */
export function turnTo(graph: ConceptGraph, layout: Layout): ConceptGraph {
  if (graph.layout === layout) return graph;
  const nodes = graph.nodes.map(({ other, ...node }): MapNode => ({
    ...node,
    ...(other ? { ...other, pinned: true } : { pinned: false }),
    ...(node.pinned ? { other: { x: node.x, y: node.y } } : {}),
  }));
  return { ...graph, layout, nodes };
}

const nodeKey = (node: MapNode) => node.id;
const edgeKey = (edge: MapEdge) => JSON.stringify([edge.from, edge.to]);
/** A concept nobody dragged has no place of its own, so a new place is no change to it. */
const nodeText = (node: MapNode) => JSON.stringify(node.pinned ? node : { ...node, x: 0, y: 0 });

/** The step from one list to another. No edit changes the order of what it keeps. */
function listStep<T>(from: T[], to: T[], key: (item: T) => string, text: (item: T) => string) {
  const was = new Map(from.map((item) => [key(item), text(item)]));
  const kept = new Set(to.map(key));
  return {
    put: to.flatMap((item, at) => (was.get(key(item)) === text(item) ? [] : [{ at, item }])),
    drop: [...was.keys()].filter((id) => !kept.has(id)),
  };
}
function stepOn<T>(list: T[], { put, drop }: { put: Array<{ at: number; item: T }>; drop: string[] }, key: (item: T) => string): T[] {
  const out = new Set([...drop, ...put.map(({ item }) => key(item))]);
  const kept = list.filter((item) => !out.has(key(item)));
  const placed = new Map(put.map(({ at, item }) => [at, item]));
  return Array.from({ length: kept.length + put.length }, (_, at) => placed.get(at) ?? kept.shift()!);
}
const stepBetween = (from: State, to: State): MapStep => ({
  layout: to.layout,
  nodes: listStep(from.nodes, to.nodes, nodeKey, nodeText),
  edges: listStep(from.edges, to.edges, edgeKey, (edge) => JSON.stringify(edge)),
});
const takeStep = (from: State, step: MapStep): State => ({
  layout: step.layout,
  nodes: stepOn(from.nodes, step.nodes, nodeKey),
  edges: stepOn(from.edges, step.edges, edgeKey),
});

/**
 * How many changed concepts and links a map's history holds. A drag is one.
 * shortcut: the oldest steps go past this, raise it if a student runs out of steps to undo.
 */
export const HISTORY_CHANGES = 2000;
/** The newest steps that fit in HISTORY_CHANGES. */
function recent(steps: MapStep[]): MapStep[] {
  let room = HISTORY_CHANGES;
  let first = steps.length;
  while (first > 0) {
    const { nodes, edges } = steps[first - 1]!;
    room -= Math.max(1, nodes.put.length + nodes.drop.length + edges.put.length + edges.drop.length);
    if (room < 0) break;
    first--;
  }
  return steps.slice(first);
}

/** The map after an edit: Annulla goes back to what it was before, and there is nothing to redo. */
export function edited(graph: ConceptGraph, next: Partial<State>): ConceptGraph {
  const { layout = graph.layout, nodes = graph.nodes, edges = graph.edges } = next;
  const before = stateOf(graph);
  return {
    ...graph,
    layout,
    nodes,
    edges,
    undo: before,
    past: graph.undo ? recent([...(graph.past ?? []), stepBetween(before, { ...graph.undo, layout: graph.undo.layout ?? graph.layout })]) : [],
    redo: null,
    future: [],
  };
}

export function applyOps(graph: ConceptGraph, ops: MapOp[]): ConceptGraph {
  let { nodes, edges } = stateOf(graph);
  for (const candidate of ops) {
    const op = mapOpSchema.parse(candidate);
    const next = applyOne(nodes, edges, op);
    nodes = next.nodes;
    edges = next.edges;
  }
  return layoutGraph(edited(graph, { nodes, edges }));
}

/** The state next to the map's own on one side of its history, the step past it, and the step that leads back from it. */
function move(graph: ConceptGraph, to: ConceptGraph["undo"], ahead: MapStep[] = [], from?: ConceptGraph["undo"], behind: MapStep[] = []) {
  const now = stateOf(graph);
  const state: State = { ...to!, layout: to!.layout ?? graph.layout };
  const next = ahead.at(-1);
  return {
    state,
    next: next ? takeStep(state, next) : null,
    ahead: ahead.slice(0, -1),
    now,
    behind: from ? recent([...behind, stepBetween(now, { ...from, layout: from.layout ?? graph.layout })]) : [],
  };
}

export function undoGraph(graph: ConceptGraph): ConceptGraph {
  if (!graph.undo) return graph;
  const { state, next, ahead, now, behind } = move(graph, graph.undo, graph.past, graph.redo, graph.future);
  return layoutGraph({ ...graph, ...state, undo: next, past: ahead, redo: now, future: behind });
}

export function redoGraph(graph: ConceptGraph): ConceptGraph {
  if (!graph.redo) return graph;
  const { state, next, ahead, now, behind } = move(graph, graph.redo, graph.future, graph.undo, graph.past);
  return layoutGraph({ ...graph, ...state, redo: next, future: ahead, undo: now, past: behind });
}

/** The map without the steps beyond one back and one on, as an exam's file carries it. */
export function shortHistory({ past: _past, future: _future, ...graph }: ConceptGraph): ConceptGraph {
  return graph;
}

function applyOne(
  nodes: MapNode[],
  edges: MapEdge[],
  op: MapOp,
): { nodes: MapNode[]; edges: MapEdge[] } {
  const ids = new Set(nodes.map((node) => node.id));
  if (op.op === "add_node") {
    if (!ids.has(op.parent)) throw new Error("map-missing");
    if (ids.has(op.id)) throw new Error("map-duplicate");
    return {
      nodes: [
        ...nodes,
        {
          id: op.id,
          label: op.label,
          parent: op.parent,
          x: 0,
          y: 0,
          pinned: false,
        },
      ],
      edges: [...edges, { from: op.parent, to: op.id }],
    };
  }
  if (!("id" in op) && op.op !== "connect" && op.op !== "disconnect")
    return { nodes, edges };
  if (op.op === "rename" || op.op === "recolor" || op.op === "delete") {
    if (!ids.has(op.id)) throw new Error("map-missing");
  }
  if (op.op === "rename") {
    return {
      nodes: nodes.map((node) =>
        node.id === op.id ? { ...node, label: op.label } : node,
      ),
      edges,
    };
  }
  if (op.op === "recolor") {
    return {
      nodes: nodes.map((node) =>
        node.id === op.id ? { ...node, color: op.color } : node,
      ),
      edges,
    };
  }
  if (op.op === "delete") {
    const drop = new Set([op.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const node of nodes) {
        if (node.parent && drop.has(node.parent) && !drop.has(node.id)) {
          drop.add(node.id);
          grew = true;
        }
      }
    }
    return {
      nodes: nodes.filter((node) => !drop.has(node.id)),
      edges: edges.filter((edge) => !drop.has(edge.from) && !drop.has(edge.to)),
    };
  }
  if (op.op === "connect") {
    if (!ids.has(op.from) || !ids.has(op.to)) throw new Error("map-missing");
    if (edges.some((edge) => edge.from === op.from && edge.to === op.to))
      return { nodes, edges };
    return {
      nodes,
      edges: [
        ...edges,
        { from: op.from, to: op.to, ...(op.label ? { label: op.label } : {}) },
      ],
    };
  }
  if (!ids.has(op.from) || !ids.has(op.to)) throw new Error("map-missing");
  return {
    nodes,
    edges: edges.filter(
      (edge) => !(edge.from === op.from && edge.to === op.to),
    ),
  };
}

function rooted(nodes: MapNode[]) {
  return hierarchy(
    nodes.find((node) => node.parent === null)!,
    (node) => nodes.filter((child) => child.parent === node.id),
  );
}
function placeTree(nodes: MapNode[]): void {
  const placed = tree<MapNode>().nodeSize([240, 160])(rooted(nodes));
  placed.each((point) => {
    if (!point.data.pinned) {
      point.data.x = point.x;
      point.data.y = point.y;
    }
  });
}
