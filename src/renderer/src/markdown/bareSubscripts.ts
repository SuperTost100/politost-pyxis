import { bareSubscripts } from "../../../shared/bare-subscripts";

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
};

// Code, links and what is already drawn or shown as source keep their underscores.
const KEEPS = new Set(["katex", "katex-display", "px-formula-source"]);

function lower(node: HastNode): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child): HastNode[] => {
    if (child.type === "text" && child.value?.includes("_"))
      return bareSubscripts(child.value).map((part) =>
        typeof part === "string"
          ? { type: "text", value: part }
          : { type: "element", tagName: "sub", properties: {}, children: [{ type: "text", value: part.sub }] },
      );
    const classes = child.properties?.["className"];
    const kept = ["code", "pre", "a"].includes(child.tagName ?? "") || (Array.isArray(classes) && classes.some((name) => KEEPS.has(String(name))));
    if (!kept) lower(child);
    return [child];
  });
}

/** After KaTeX: a formula left in plain text, without dollar signs, gets its subscripts drawn (`bareSubscripts`). */
export function rehypeBareSubscripts() {
  return (tree: HastNode) => lower(tree);
}
