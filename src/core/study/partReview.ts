import { z } from "zod";
import { systemPrompt } from "../engine/prompts";
import type { TextFlaw } from "./partChecks";

// A second look at a part written ahead. The first part is written while the student waits, so it gets only the checks
// of `partShape`. Every later part, and the recap, is written while the student reads the part before it, so a reviewer
// call has time to solve its checks and tries, recompute its numbers and list what would cost the student marks or
// leave them stuck, each with the exact text to replace and the corrected text. Code applies those replacements one by
// one and keeps each only while `partShape` still accepts the part, so no second writing call is made. `writePart` keeps
// the part as written when the review fails or times out.

/** Turns the pass off for every part. */
export const PART_REVIEW = true;
/** The review gives up after this long, and the part is kept as written. */
export const REVIEW_MS = 240_000;
/** Entries applied: the reviewer is asked for at most three defects, the worst first, and two skills to add. */
export const REVIEW_DEFECTS = 5;
/** The shortest quote that can be told apart in the part. */
const QUOTE_MIN = 6;

export const DEFECT_KINDS = [
  "wrong",
  "copied-error",
  "check-flaw",
  "missing-step",
  "undefined-term",
  "dropped-condition",
  "untaught-skill",
] as const;
export type DefectKind = (typeof DEFECT_KINDS)[number];

/** The reviewer's reply. A longer list than asked is read and cut, rather than refused. */
export const reviewReply = z.object({
  defects: z
    .array(
      z.object({
        kind: z.enum(DEFECT_KINDS),
        quote: z.string().min(1).max(2_000),
        replacement: z.string().max(4_000),
      }),
    )
    .max(20),
});
export type ReviewReply = z.infer<typeof reviewReply>;

/** A defect as the reviewer listed it: the text to replace and what goes in its place. */
export type Defect = ReviewReply["defects"][number];

/**
 * What became of a defect: `applied` to the saved part; `refused` because the patched part failed `partShape`;
 * `not-found` because its quote is not in the part exactly once.
 */
export type PatchStatus = "applied" | "refused" | "not-found";

/** What the pass did to one part, for the live harness and the tests. */
export type PartReview = {
  /** False when the pass did not run: the first part, the pass turned off, or a rewrite the student waits for. */
  ran: boolean;
  /** Every defect read from the reply, at most `REVIEW_DEFECTS`, with what became of it. */
  listed: Array<Defect & { status: PatchStatus }>;
  reviewMs: number | null;
  reviewError: string | null;
};

export const notReviewed = (): PartReview => ({ ran: false, listed: [], reviewMs: null, reviewError: null });

/** The reviewer's system prompt. */
export function reviewSystem(language: string): string {
  return systemPrompt("lesson.review", { contentLanguage: language });
}

/** A part with its takeaway as a closing block, as the reviewer reads it and as the patches apply to it. */
export function withTakeaway(markdown: string, takeaway: string | null): string {
  return takeaway ? `${markdown}\n\n\`\`\`pyxis-takeaway\n${JSON.stringify({ text: takeaway })}\n\`\`\`` : markdown;
}

/** Where `quote` is in `text`, when it is there exactly once. */
function onlyAt(text: string, quote: string): number | null {
  if (quote.length < QUOTE_MIN) return null;
  const at = text.indexOf(quote);
  return at >= 0 && text.indexOf(quote, at + 1) < 0 ? at : null;
}

/** Whether a place in the part is inside a fenced block. */
const insideBlock = (text: string, at: number) => text.slice(0, at).split("```").length % 2 === 0;

/** The quote with new text after it. A reviewer sometimes repeats the quote before the new text, so it is written once. */
const after = (quote: string, added: string) =>
  `${quote.trimEnd()} ${(added.startsWith(quote) ? added.slice(quote.length) : added).trim()}`;

/**
 * The ways a copied text can stand in the part: as given; as it is written inside a JSON string, with backslashes
 * doubled and quote marks and line breaks escaped; and as whole JSON, quote marks included, with only the backslashes
 * doubled.
 */
const WRITINGS: ReadonlyArray<(text: string) => string> = [
  (text) => text,
  (text) => JSON.stringify(text).slice(1, -1),
  (text) => text.replace(/\\/g, "\\\\"),
];

/**
 * Applies the reviewer's defects to `text`, in order, at most `REVIEW_DEFECTS`. A quote is looked for as given and,
 * when that fails, as it reads inside a block's JSON (a reviewer often unescapes what it copies from a block, and the
 * reply's own LaTeX repair does too), with its replacement written the same way. Each replacement is kept only when `accept` still takes the patched text, so one
 * bad patch does not cost the others. A skill to add goes in after its quote, which stays.
 */
export function applyDefects(
  text: string,
  reply: ReviewReply,
  accept: (patched: string) => boolean,
): { text: string; listed: Array<Defect & { status: PatchStatus }> } {
  let current = text;
  const listed = reply.defects.slice(0, REVIEW_DEFECTS).map((defect) => {
    const adds = defect.kind === "untaught-skill";
    const written = WRITINGS.find((write) => onlyAt(current, write(defect.quote)) !== null);
    if (!written) return { ...defect, status: "not-found" as const };
    const quote = written(defect.quote);
    const at = onlyAt(current, quote)!;
    // A skill to add belongs in the text, never inside a block's JSON.
    if (adds && insideBlock(current, at)) return { ...defect, status: "not-found" as const };
    const replacement = written(adds ? after(defect.quote, defect.replacement) : defect.replacement);
    const patched = `${current.slice(0, at)}${replacement}${current.slice(at + quote.length)}`;
    if (!accept(patched)) return { ...defect, status: "refused" as const };
    current = patched;
    return { ...defect, status: "applied" as const };
  });
  return { text: current, listed };
}

/**
 * The reviewer's request: the part's place, what the earlier parts taught, the part as written with its takeaway, the
 * flaws code found in it, and the material it was written from (empty for the recap).
 */
export function reviewRequest(input: {
  topic: string;
  place: string;
  earlier: readonly string[];
  part: string;
  takeaway: string | null;
  flaws?: readonly TextFlaw[];
  material: string;
}): string {
  const flaws = input.flaws ?? [];
  return [
    `Topic: ${input.topic}`,
    input.place,
    input.earlier.length ? `What the earlier parts taught:\n\n${input.earlier.join("\n\n")}` : "No earlier part.",
    `The part as written:\n\n<part>\n${withTakeaway(input.part, input.takeaway)}\n</part>`,
    flaws.length
      ? `Problems code found in the part, each to fix with a defect of its own:\n${flaws.map((flaw) => `- ${flaw.problem}`).join("\n")}`
      : undefined,
    input.material ? `Material of this part:\n\n<material>\n${input.material}\n</material>` : "This part has no material of its own.",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n\n");
}
