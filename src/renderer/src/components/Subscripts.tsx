import { bareSubscripts } from "@shared/bare-subscripts";

/** A model's plain sentence, such as an open gap: a formula it left without dollar signs ("C_V") gets its subscripts. */
export function Subscripts({ children }: { children: string }) {
  return bareSubscripts(children).map((part, index) => (typeof part === "string" ? part : <sub key={index}>{part.sub}</sub>));
}
