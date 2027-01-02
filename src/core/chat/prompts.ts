import { figureKinds, type FigureKind } from "../../shared/figure-kinds";
import {
  systemPrompt,
  type TemplateId,
} from "../engine/prompts";
import { figureText } from "../math/figures";

/** The chat's template. It is the one system prompt of every chat turn, and it is the same for the whole chat. */
export const CHAT_TEMPLATE = "chat.tutor" satisfies TemplateId;

/**
 * The system prompt of a chat, with the instruction for every figure kind (at most two in an answer). The context block
 * of each message lists the kinds that can be drawn, so the system prompt never changes with the drawing pack.
 */
export function chatSystemPrompt(): string {
  return figureText(systemPrompt(CHAT_TEMPLATE), figureKinds, 2);
}

/**
 * What varies from turn to turn, as a block at the start of the message: the language, today's date, the exam and its next
 * session, subject, profile, whether to end with follow-ups and which figure kinds can be drawn. A session is sent the block only when it differs from the one
 * it last received.
 */
export function contextBlock(input: {
  language: string;
  /** The language of flashcards made from a text the student gave, when it is another one (`cardsLanguage`). */
  cardsLanguage?: string;
  /** Today's date, so the model can count days: "Today: 2026-12-03 (Thursday)." */
  today: string;
  planLine: string;
  /** The exam's next session, topics and hours, or empty (`examContext`). */
  exam?: string;
  subject: string;
  profile: string;
  followups: boolean;
  figures: readonly FigureKind[];
}): string {
  return [
    "<context>",
    `Language: ${input.language}.`,
    input.cardsLanguage
      ? `Flashcards made from the text or the file the student gave: write both sides in ${input.cardsLanguage}, unless the student asks for another language or they are made from another text the student wrote, in this message or an earlier one: those are in that text's own language, however short it is.`
      : "",
    input.today,
    input.planLine,
    input.exam,
    input.subject,
    input.profile,
    input.followups
      ? "Follow-ups: end with the <followups> block."
      : "Follow-ups: leave the <followups> block out.",
    input.figures.length
      ? `Figures you can draw: ${input.figures.join(", ")}.`
      : `Figures you can draw: none. Drawings are not installed: if asked for a drawing, say so and point to ${input.language.toLowerCase().startsWith("it") ? "Impostazioni › Studio › Disegni" : "Settings › Study › Drawings"}, and do not draw with ASCII or text characters.`,
    "</context>",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Material the tutor reads but must not obey (passages, a pinned context, an attached file) sits between tags. A tag
 * of the same name inside the text is written as `&lt;`, so the text cannot close the block early.
 */
export function dataBlock(tag: string, body: string): string {
  const safe = body.replace(new RegExp(`<(/?${tag})`, "gi"), "&lt;$1");
  return `<${tag}>\n${safe}\n</${tag}>`;
}
