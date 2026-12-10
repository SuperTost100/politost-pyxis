/**
 * The pure parts of the lesson evaluation: seeded randomness, option shuffling, the reading budget, the pretest-fail
 * filter, the bootstrap and the judges' order rule. No file or network access here, so `lib.test.ts` covers it all.
 */

/** A 32-bit hash of a string (FNV-1a), used to turn a seed and a label into a generator's start. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A seeded generator (mulberry32) returning floats in [0, 1). The same seed and label give the same sequence. */
export function rng(seed: number | string, label = ""): () => number {
  let a = hash32(`${seed}|${label}`);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates on a copy. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Puts the options in a random order; the returned answer is wherever the right option landed. */
export function shuffleOptions(
  options: readonly string[],
  answer: number,
  random: () => number,
): { options: string[]; answer: number } {
  if (answer < 0 || answer >= options.length)
    throw new Error(`answer ${answer} is outside ${options.length} options`);
  const order = shuffled(
    options.map((_, i) => i),
    random,
  );
  return {
    options: order.map((i) => options[i]!),
    answer: order.indexOf(answer),
  };
}

export const LETTERS = ["A", "B", "C", "D"] as const;

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Paragraphs split at blank lines, keeping a fenced block (``` or ~~~) whole even when it holds blank lines. */
export function paragraphs(text: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (fence === null || mark.startsWith(fence)))
      fence = fence === null ? mark : null;
    if (fence === null && line.trim() === "" && !mark) {
      if (current.length) out.push(current.join("\n"));
      current = [];
    } else current.push(line);
  }
  if (current.length) out.push(current.join("\n"));
  return out;
}

/**
 * The text a student reads in the budget: whole paragraphs from the top while the total stays within `limit` words.
 * A first paragraph longer than the budget is cut at the limit, so the result is never empty.
 */
export function cutAtBudget(
  text: string,
  limit: number,
): { text: string; words: number; cut: boolean } {
  const parts = paragraphs(text);
  const kept: string[] = [];
  let words = 0;
  for (const part of parts) {
    const n = countWords(part);
    if (words + n > limit) {
      if (kept.length === 0) {
        const head = part
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, limit)
          .join(" ");
        return { text: head, words: limit, cut: true };
      }
      return { text: kept.join("\n\n"), words, cut: true };
    }
    kept.push(part);
    words += n;
  }
  return { text: kept.join("\n\n"), words, cut: false };
}

/** A sentence's last mark, with any closing quote, bracket or Markdown emphasis after it. */
const SENTENCE_END = /[.!?…]["'”’»)\]*_]*(?=\s|$)/g;
/** A line that so far holds only a list marker, as in "2." or "b.": its period ends no sentence. */
const LIST_MARKER = /(?:^|\n)[ \t]*(?:\d+|\p{L})\.$/u;
/** Words of a student's notes: tokens with a letter or a digit, so bullets and arrows do not use up the limit. */
const noteWordsIn = (text: string) => [
  ...text.matchAll(/\S*[\p{L}\p{N}]\S*/gu),
];

export type Notes = {
  text: string;
  words: number;
  /** Words the student wrote, before the cut. */
  writtenWords: number;
  cut: boolean;
};

/**
 * A student's exam notes held to `limit` words. A longer text is cut after the last sentence or line (bulleted notes often
 * have no periods) that ends within the limit. When that would leave less than half the limit, the cut falls on the
 * limit-th word instead.
 */
export function cutNotes(written: string, limit: number): Notes {
  const text = written.trim();
  const found = noteWordsIn(text);
  const whole = {
    text,
    words: found.length,
    writtenWords: found.length,
    cut: false,
  };
  if (found.length <= limit) return whole;
  const last = found[limit - 1]!;
  const hard = last.index + last[0].length;
  const head = text.slice(0, hard);
  const ends = [...head.matchAll(SENTENCE_END)]
    .map((m) => m.index + m[0].length)
    .filter((end) => !LIST_MARKER.test(head.slice(0, end)));
  for (const m of text.slice(0, hard + 1).matchAll(/\n/g)) ends.push(m.index);
  const end = Math.max(0, ...ends);
  const atEnd = text.slice(0, end).trimEnd();
  const kept = noteWordsIn(atEnd).length >= limit / 2 ? atEnd : head;
  return {
    text: kept,
    words: noteWordsIn(kept).length,
    writtenWords: found.length,
    cut: true,
  };
}

/** Right or wrong per question id, for one seed. */
export type Marks = Map<string, boolean>;

/**
 * The main learning number for one question: among the seeds whose pretest answer was wrong, the share now right.
 * Questions no seed failed are left out (undefined): they cannot show a gain.
 */
export function gainOnFailed(
  pre: ReadonlyMap<number, Marks>,
  post: ReadonlyMap<number, Marks>,
  questionIds: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of questionIds) {
    let failed = 0;
    let nowRight = 0;
    for (const [seed, marks] of pre) {
      if (marks.get(id) !== false) continue;
      const after = post.get(seed)?.get(id);
      if (after === undefined) continue;
      failed += 1;
      if (after) nowRight += 1;
    }
    if (failed > 0) out.set(id, nowRight / failed);
  }
  return out;
}

/** Share right per question, averaged over the seeds that answered it. */
export function scoreByQuestion(
  runs: ReadonlyMap<number, Marks>,
  questionIds: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of questionIds) {
    const marks = [...runs.values()]
      .map((m) => m.get(id))
      .filter((m): m is boolean => m !== undefined);
    if (marks.length) out.set(id, marks.filter(Boolean).length / marks.length);
  }
  return out;
}

export type Interval = { mean: number; lo: number; hi: number; n: number };

const mean = (xs: readonly number[]) =>
  xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Mean of per-question values with a percentile bootstrap 95% interval. `groups` holds one array per material; each draw
 * resamples questions within its material, so a pooled interval keeps every material's weight.
 */
export function bootstrap(
  groups: readonly (readonly number[])[],
  draws: number,
  random: () => number,
): Interval | null {
  const full = groups.filter((g) => g.length > 0);
  const all = full.flat();
  if (all.length === 0) return null;
  const means: number[] = [];
  for (let d = 0; d < draws; d += 1) {
    let sum = 0;
    for (const g of full)
      for (let i = 0; i < g.length; i += 1)
        sum += g[Math.floor(random() * g.length)]!;
    means.push(sum / all.length);
  }
  means.sort((a, b) => a - b);
  const at = (p: number) =>
    means[
      Math.min(means.length - 1, Math.max(0, Math.floor(p * means.length)))
    ]!;
  return { mean: mean(all), lo: at(0.025), hi: at(0.975), n: all.length };
}

/** Per-question differences a - b over the questions both have. */
export function pairedDiff(
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>,
): number[] {
  return [...a].filter(([id]) => b.has(id)).map(([id, v]) => v - b.get(id)!);
}

/** One judgment: which arm sat in "Text 1" and "Text 2", and which text won. */
export type Judgment = { order: readonly [string, string]; winner: 1 | 2 };

export const winnerArm = (j: Judgment) => j.order[j.winner - 1]!;

/**
 * A judge's verdict on a pair seen in both orders: the arm it chose both times, or a tie when the choice followed the
 * position instead of the text.
 */
export function consistentWinner(first: Judgment, second: Judgment): string {
  const a = winnerArm(first);
  return a === winnerArm(second) ? a : "tie";
}

/** Questions split into batches of `size`, in order, so no prompt hides questions behind a long list. */
export function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/**
 * The words of a quote that can tell two lines apart: formulas (`$...$`) and LaTeX commands removed, lower-cased, without
 * punctuation, three letters or more. Without this, two unrelated lines of a mathematical text share `pi`, `int`, `frac`.
 */
function quoteWords(text: string): string[] {
  return text
    .replace(/\$\$[\s\S]*?\$\$|\$[^$]*\$/g, " ")
    .replace(/\\[a-zA-Z]+/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

const flat = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Two quotes point at the same line when one holds the other verbatim (at least 12 characters), or when both keep at
 * least four words after `quoteWords` and 60% of the shorter one's words appear in the other.
 */
export function quotesOverlap(a: string, b: string): boolean {
  const [fs, fl] =
    flat(a).length <= flat(b).length ? [flat(a), flat(b)] : [flat(b), flat(a)];
  if (fs.length >= 12 && fl.includes(fs)) return true;
  const x = quoteWords(a);
  const y = quoteWords(b);
  const [short, long] =
    x.length <= y.length ? [x, new Set(y)] : [y, new Set(x)];
  if (short.length < 4) return false;
  return short.filter((w) => long.has(w)).length / short.length >= 0.6;
}
