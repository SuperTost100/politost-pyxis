import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { rehypeBareSubscripts } from "./bareSubscripts";
import { rehypePlugins, remarkPlugins } from "./plugins";

type Node = { type: string; tagName?: string; value?: string; children?: Node[] };

const pipeline = unified().use(remarkParse).use(remarkPlugins).use(remarkRehype).use(rehypePlugins).use(rehypeBareSubscripts);

/** What the tree says, with each `sub` element between `<` and `>`. */
async function drawn(markdown: string): Promise<string> {
  const text = (node: Node): string => {
    const inner = node.value ?? (node.children ?? []).map(text).join("");
    return node.tagName === "sub" ? `<${inner}>` : inner;
  };
  return text((await pipeline.run(pipeline.parse(markdown))) as Node);
}

describe("rehypeBareSubscripts", () => {
  it("draws the subscript of a formula left in plain text", async () => {
    expect(await drawn("Scrivi **ΔU = nC_VΔT**.")).toBe("Scrivi ΔU = nC<V>ΔT.");
  });

  it("leaves code, links and words with underscores", async () => {
    const out = await drawn("`C_V` e [x_1](https://example.com/x_1) e file_name\n\n```\nT_1\n```");
    expect(out).toBe("C_V e x_1 e file_name\nT_1\n");
  });

  it("does not touch a formula between dollar signs, drawn or not", async () => {
    expect(await drawn("$C_V$ e $\\nope{C_V}$")).not.toContain("<V>");
  });
});
