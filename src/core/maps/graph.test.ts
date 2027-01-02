import { describe, expect, it } from "vitest";
import {
  HISTORY_CHANGES,
  applyOps,
  edited,
  layoutGraph,
  undoGraph,
  redoGraph,
  turnTo,
  type ConceptGraph,
} from "./graph";

function sample(): ConceptGraph {
  return layoutGraph({
    layout: "tree",
    undo: null,
    nodes: [
      { id: "root", label: "Moti", parent: null, x: 0, y: 0, pinned: false },
      { id: "a", label: "Vettore", parent: "root", x: 0, y: 0, pinned: false },
      { id: "b", label: "Velocita", parent: "root", x: 0, y: 0, pinned: false },
    ],
    edges: [
      { from: "root", to: "a" },
      { from: "root", to: "b" },
    ],
  });
}

describe("concept map", () => {
  it("spreads a tree and keeps a dragged node", () => {
    const tree = sample();
    const child = tree.nodes.find((node) => node.id === "a");
    expect(child?.y).toBe(160);
    expect(child?.x).not.toBe(tree.nodes.find((node) => node.id === "b")?.x);
    const pinned = layoutGraph({
      ...tree,
      nodes: tree.nodes.map((node) =>
        node.id === "a" ? { ...node, x: 40, y: 70, pinned: true } : node,
      ),
    });
    expect(pinned.nodes.find((node) => node.id === "a")).toMatchObject({
      x: 40,
      y: 70,
    });
  });

  it("leaves the positions of a radial map as they are, since the page and the export plan them", () => {
    const stored = sample().nodes.map((node) => ({ ...node, x: node.x + 7, y: node.y + 3 }));
    const radial = layoutGraph({ ...sample(), layout: "radial", nodes: stored });
    expect(radial.nodes).toEqual(stored);
  });

  it("applies one patch and undoes it", () => {
    const next = applyOps(sample(), [
      { op: "add_node", id: "c", label: "Catena", parent: "a" },
      { op: "rename", id: "b", label: "Velocità" },
    ]);
    expect(next.nodes.map((node) => node.id).sort()).toEqual([
      "a",
      "b",
      "c",
      "root",
    ]);
    expect(next.nodes.find((node) => node.id === "b")?.label).toBe("Velocità");
    const back = undoGraph(next);
    expect(back.nodes.map((node) => node.id).sort()).toEqual([
      "a",
      "b",
      "root",
    ]);
    expect(back.undo).toBeNull();
    const old = sample();
    old.layout = "radial";
    old.undo = {
      nodes: old.nodes.map((node) => ({ ...node })),
      edges: old.edges.map((edge) => ({ ...edge })),
    };
    expect(undoGraph(old).layout).toBe("radial");
    expect(() =>
      applyOps(sample(), [{ op: "rename", id: "missing", label: "x" }]),
    ).toThrow(/map-missing/);
  });
});

it("redos an undone patch and discards redo when a new edit branches", () => {
  const graph: ConceptGraph = {
    layout: "tree",
    nodes: [
      { id: "root", parent: null, label: "Before", x: 14, y: 9, pinned: true },
    ],
    edges: [],
    undo: null,
  };
  const edited = applyOps(graph, [
    { op: "rename", id: "root", label: "After" },
  ]);
  const undone = undoGraph(edited);
  expect(undone.nodes[0]?.label).toBe("Before");
  const redone = redoGraph(undone);
  expect(redone.nodes).toEqual(edited.nodes);
  expect(redone.redo).toBeNull();
  const branch = applyOps(undone, [
    { op: "rename", id: "root", label: "Branch" },
  ]);
  expect(branch.redo).toBeNull();
  expect(redoGraph(branch).nodes[0]?.label).toBe("Branch");
});

describe("a drag and the two layouts", () => {
  const drag = (graph: ConceptGraph, id: string, x: number, y: number) =>
    edited(graph, { nodes: graph.nodes.map((node) => (node.id === id ? { ...node, x, y, pinned: true } : node)) });
  const at = (graph: ConceptGraph, id: string) => {
    const { x, y, pinned } = graph.nodes.find((node) => node.id === id)!;
    return pinned ? { x, y } : null;
  };

  it("keeps a place for the layout it was made in, and gives it back with that layout", () => {
    const tree = drag(sample(), "a", 40, 70);
    const radial = turnTo(tree, "radial");
    expect(at(radial, "a")).toBeNull();
    const both = drag(radial, "a", -300, 5);
    expect(at(turnTo(both, "tree"), "a")).toEqual({ x: 40, y: 70 });
    expect(at(turnTo(turnTo(both, "tree"), "radial"), "a")).toEqual({ x: -300, y: 5 });
    expect(turnTo(tree, "tree")).toEqual(tree);
  });

  it("reads the one place of a map saved by an earlier build as the saved layout's", () => {
    const saved: ConceptGraph = { ...sample(), layout: "radial" };
    saved.nodes = saved.nodes.map((node) => (node.id === "a" ? { ...node, x: 500, y: 20, pinned: true } : node));
    expect(at(turnTo(saved, "tree"), "a")).toBeNull();
    expect(at(turnTo(turnTo(saved, "tree"), "radial"), "a")).toEqual({ x: 500, y: 20 });
  });

  it("goes back through every drag and edit, and forward again", () => {
    const states = [sample()];
    const then = (next: ConceptGraph) => states.push(layoutGraph(next));
    then(drag(states.at(-1)!, "a", 40, 70));
    then(drag(states.at(-1)!, "b", 900, 10));
    then(applyOps(states.at(-1)!, [{ op: "add_node", id: "c", label: "Catena", parent: "a" }, { op: "connect", from: "c", to: "b" }]));
    then(edited(states.at(-1)!, turnTo(states.at(-1)!, "radial")));
    then(drag(states.at(-1)!, "c", -80, -90));
    then(applyOps(states.at(-1)!, [{ op: "delete", id: "a" }, { op: "rename", id: "b", label: "Velocità" }]));
    then(drag(states.at(-1)!, "b", 1, 2));
    const shape = ({ layout, nodes, edges }: ConceptGraph) => ({
      layout,
      edges,
      // The page and the export work out where an undragged concept stands.
      nodes: nodes.map(({ x, y, ...node }) => (node.pinned ? { ...node, x, y } : node)),
    });
    let now = states.at(-1)!;
    for (const state of states.slice(0, -1).reverse()) {
      expect(now.undo).not.toBeNull();
      now = undoGraph(now);
      expect(shape(now)).toEqual(shape(state));
    }
    expect(now.undo).toBeNull();
    expect(undoGraph(now)).toEqual(now);
    for (const state of states.slice(1)) {
      now = redoGraph(now);
      expect(shape(now)).toEqual(shape(state));
    }
    expect(now.redo).toBeNull();
    // A new edit after going back drops what was ahead, all of it.
    const branch = drag(undoGraph(undoGraph(now)), "b", 3, 4);
    expect(branch.redo).toBeNull();
    expect(redoGraph(branch)).toBe(branch);
    expect(shape(undoGraph(undoGraph(branch)))).toEqual(shape(states.at(-4)!));
  });

  it("drops the oldest steps when the history holds as many changes as it may", () => {
    let graph = sample();
    for (let i = 0; i < HISTORY_CHANGES + 50; i++) graph = drag(graph, "a", i, i);
    expect(graph.past!.length).toBe(HISTORY_CHANGES);
    expect(at(undoGraph(undoGraph(graph)), "a")).toEqual({ x: HISTORY_CHANGES + 47, y: HISTORY_CHANGES + 47 });
  });
});
