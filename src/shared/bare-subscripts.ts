/** A run of text, or a subscript in it. */
export type SubscriptPart = string | { sub: string };

// A run of letters, digits and underscores, with the braces of a subscript.
const WORD = /(?:_\{[\p{L}\p{N},]{1,8}\}|[\p{L}\p{N}_])+/gu;
// `_V`, `_max`, `_θ` or `_{in}`. Three letters or digits at most without braces: "user_name" is no formula.
const SUB = /_(?:\{([\p{L}\p{N},]{1,8})\}|([A-Za-z0-9]{1,3})(?![A-Za-z0-9])|(\p{Script=Greek})(?!\p{Script=Latin}))/gu;

/**
 * Whether the letters around the subscripts are symbols and not a word: one Latin letter at a time ("C_V"), a factor
 * before a capital ("nC_V"), or two letters when Greek ones say it is mathematics ("mc_pΔT").
 */
function symbols(bases: string[]): boolean {
  const greek = bases.some((base) => /\p{Script=Greek}/u.test(base));
  return bases.every((base) =>
    (base.match(/\p{Script=Latin}+/gu) ?? []).every((run) => run.length === 1 || (run.length === 2 && (greek || /\p{Lu}$/u.test(run)))),
  );
}

/** The parts of one word with a formula's subscripts, or `null` for any other word. */
function formula(word: string): SubscriptPart[] | null {
  const parts: SubscriptPart[] = [];
  const bases: string[] = [];
  let at = 0;
  for (const match of word.matchAll(SUB)) {
    const base = word.slice(at, match.index);
    // Each subscript follows a symbol of its own: "a_b_c" and "__init__" are names.
    if (!/\p{L}/u.test(base) || base.includes("_")) return null;
    bases.push(base);
    parts.push(base, { sub: match[1] ?? match[2] ?? match[3]! });
    at = match.index + match[0].length;
  }
  const rest = word.slice(at);
  if (!bases.length || rest.includes("_") || !symbols([...bases, rest])) return null;
  return rest ? [...parts, rest] : parts;
}

// An address, a Windows path, a handle, a path from a root, or a dot before a letter as in a file name.
const ADDRESS = /:\/\/|[\\@#]|^\p{P}*?(?:~|\.?\/)|[\p{L}\p{N}_]\.\p{L}/u;
// A word of a folder or a hyphenated name ("dati/x_1", "Lezione3/x_1", "x_1-test"), which no symbol of "C_p/C_v" or "T_1-T_2"
// is. A short one with a capital can be a symbol: "Vmax/K_m".
const NAME = /(?:^|[/-])(?:\p{Ll}{3,}|\p{Lu}\p{Ll}{4,})\d*(?=[/-]|\p{P}*$)/u;

/**
 * `text` cut at the subscripts of the formulas a model wrote in it without dollar signs, such as "ΔU = nC_VΔT". Words with
 * underscores, file names, paths and addresses stay whole.
 */
export function bareSubscripts(text: string): SubscriptPart[] {
  const out: SubscriptPart[] = [""];
  const add = (part: SubscriptPart) => {
    const last = out.at(-1);
    if (typeof part === "string" && typeof last === "string") out[out.length - 1] = last + part;
    else out.push(part);
  };
  let at = 0;
  // The runs between spaces, each read once.
  for (const { 0: chunk, index: from } of text.matchAll(/\S+/g)) {
    if (!chunk.includes("_") || ADDRESS.test(chunk) || NAME.test(chunk)) continue;
    for (const { 0: word, index } of chunk.matchAll(WORD)) {
      const parts = formula(word);
      if (!parts) continue;
      add(text.slice(at, from + index));
      parts.forEach(add);
      at = from + index + word.length;
    }
  }
  add(text.slice(at));
  return out;
}
