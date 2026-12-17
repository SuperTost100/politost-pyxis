import { z } from "zod";
import { systemPrompt } from "../engine/prompts";
import type { TextFlaw } from "./partChecks";

// A second look at a part written ahead. The first part is written while the student waits, so it gets only the checks
// of `partShape`. Every later part, and the recap, is written while the student reads the part before it, so a reviewer
// call has time to solve its checks and tries, recompute its numbers and list what would cost the student marks or
// leave them stuck; when it lists anything, the writer gets the list and changes only those places. `writePart` runs
// both calls and keeps the part as written when either fails, times out or the change breaks the part's shape.

/** Turns the pass off for every part. */
export const PART_REVIEW = true;
/** Each of the two calls gives up after this long, and the part is kept as written. */
export const REVIEW_MS = 240_000;
/** Defects the writer is asked to fix; the reviewer is asked for at most this many, the worst first. */
export const REVIEW_DEFECTS = 6;
/** Longest quote kept from a defect, and the shortest that can be told apart in the part. */
const QUOTE_CHARS = 300;
const QUOTE_MIN = 6;

export const DEFECT_KINDS = [
  "wrong",
  "copied-error",
  "check-flaw",
  "missing-step",
  "undefined-term",
  "dropped-condition",
] as const;
export type DefectKind = (typeof DEFECT_KINDS)[number];

/** The reviewer's reply. A longer list than asked is read and cut, rather than refused. */
export const reviewReply = z.object({
  defects: z
    .array(
      z.object({
        kind: z.enum(DEFECT_KINDS),
        quote: z.string().trim().min(1).max(2_000),
        fix: z.string().trim().min(1).max(2_000),
      }),
    )
    .max(20),
});
export type ReviewReply = z.infer<typeof reviewReply>;

/** A defect the writer is asked to fix: one the reviewer listed, or a flaw `partShape` let through on a second reply. */
export type Defect = { kind: DefectKind | "text"; quote: string; fix: string };

/** What the pass did to one part, for the live harness and the tests. */
export type PartReview = {
  /** False when the pass did not run: the first part, the pass turned off, or a rewrite the student waits for. */
  ran: boolean;
  /** Every defect listed, with whether its quote was found in the part. Only found ones go to the writer. */
  listed: Array<Defect & { found: boolean }>;
  reviewMs: number | null;
  reviewError: string | null;
  /** `none`: nothing to fix. `kept`: the changed part is saved. `rejected`: it broke the part's shape. `failed`: the call failed. */
  repair: "none" | "kept" | "rejected" | "failed";
  repairMs: number | null;
  repairProblems: string[];
};

export const notReviewed = (): PartReview => ({
  ran: false,
  listed: [],
  reviewMs: null,
  reviewError: null,
  repair: "none",
  repairMs: null,
  repairProblems: [],
});

/** The reviewer's system prompt. */
export function reviewSystem(language: string): string {
  return systemPrompt("lesson.review", { contentLanguage: language });
}

/** Text as a quote is looked for: no backslashes or quote marks (JSON escapes), spaces as one, any case. */
const looseText = (text: string) =>
  text
    .replace(/[\\"“”]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();

/** The defects whose quote is in the part, at most `REVIEW_DEFECTS`, each marked found or not. */
export function matchDefects(
  reply: ReviewReply,
  part: string,
): Array<Defect & { found: boolean }> {
  const text = looseText(part);
  return reply.defects.slice(0, REVIEW_DEFECTS).map((defect) => {
    const quote = defect.quote.slice(0, QUOTE_CHARS);
    const key = looseText(quote).replace(/…$|\.\.\.$/, "");
    return {
      kind: defect.kind,
      quote,
      fix: defect.fix,
      found: key.length >= QUOTE_MIN && text.includes(key),
    };
  });
}

/** The flaws code found in a part it accepted on a second reply, as defects for the writer. */
export function flawDefects(flaws: readonly TextFlaw[]): Defect[] {
  return flaws.map((flaw) => ({
    kind: "text",
    quote: flaw.quote,
    fix: flaw.problem,
  }));
}

/**
 * The reviewer's request: the part's place, what the earlier parts taught, the part as written with its takeaway, and
 * the material it was written from (empty for the recap).
 */
export function reviewRequest(input: {
  topic: string;
  place: string;
  earlier: readonly string[];
  part: string;
  takeaway: string | null;
  material: string;
}): string {
  const takeaway = input.takeaway
    ? `\n\n\`\`\`pyxis-takeaway\n${JSON.stringify({ text: input.takeaway })}\n\`\`\``
    : "";
  return [
    `Topic: ${input.topic}`,
    input.place,
    input.earlier.length
      ? `What the earlier parts taught:\n\n${input.earlier.join("\n\n")}`
      : "No earlier part.",
    `The part as written:\n\n<part>\n${input.part}${takeaway}\n</part>`,
    input.material
      ? `Material of this part:\n\n<material>\n${input.material}\n</material>`
      : "This part has no material of its own.",
  ].join("\n\n");
}

/** The message that asks the writer to change only the listed places, with the instruction of `lesson.repair`. */
export function repairMessage(
  language: string,
  defects: readonly Defect[],
): string {
  const list = defects
    .map(
      (defect, index) =>
        `${index + 1}. (${defect.kind}) "${defect.quote}"\n   Fix: ${defect.fix}`,
    )
    .join("\n");
  return `${systemPrompt("lesson.repair", { contentLanguage: language })}\n\nDefects:\n${list}`;
}
