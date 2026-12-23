// Turns a lesson.md written by src/core/study/lessonEval.live.test.ts into reader.md: the lesson as a student meets it,
// in plain Markdown, for readers that cannot click. Blocks keep their place, and what the app hides until the student
// acts (a check's answer, a hint, a card's back) follows with a note saying when it shows. Citation marks are removed.
// Usage: npx tsx scripts/lesson-eval/reader-view.ts <lesson.md> [reader.md] [--lang it|en]
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseSmartText, stripPassageRefs, type CheckData, type SmartBlock } from "../../src/shared/smart-text";

type Labels = {
  check: string;
  answer: string;
  try: string;
  hint: string;
  steps: string;
  tryAnswer: string;
  term: string;
  why: string;
  back: string;
  example: string;
  figure: string;
  kinds: Record<string, string>;
  recap: string;
  takeaway: string;
};

const LABELS: Record<"it" | "en", Labels> = {
  en: {
    check: "Quick check",
    answer: "Answer and feedback (shown after the student picks)",
    try: "Try it",
    hint: "Hint (revealed on request)",
    steps: "Solution steps (revealed on request)",
    tryAnswer: "Answer (revealed on request)",
    term: "Card, term",
    why: "Card, why",
    back: "Back of the card (revealed on click)",
    example: "Worked example",
    figure: "Figure",
    kinds: { plot: "a plot", circuit: "a circuit diagram", graph: "a graph diagram" },
    recap: "Recap questions",
    takeaway: "End of the part, takeaway",
  },
  it: {
    check: "Verifica rapida",
    answer: "Risposta e spiegazione (mostrate dopo che lo studente sceglie)",
    try: "Prova tu",
    hint: "Suggerimento (mostrato su richiesta)",
    steps: "Passaggi della soluzione (mostrati su richiesta)",
    tryAnswer: "Risultato (mostrato su richiesta)",
    term: "Scheda, termine",
    why: "Scheda, perché",
    back: "Retro della scheda (mostrato al clic)",
    example: "Esempio svolto",
    figure: "Figura",
    kinds: { plot: "un grafico", circuit: "uno schema di circuito", graph: "un diagramma a grafo" },
    recap: "Domande di ripasso",
    takeaway: "Fine della parte, in sintesi",
  },
};

/** Removes citation marks and the space a removed mark leaves before punctuation. */
function clean(text: string): string {
  return stripPassageRefs(text)
    .replace(/[ \t]+([.,;:!?)])/g, "$1")
    .replace(/[ \t]{2,}/g, " ");
}

const quote = (text: string) => clean(text).trim().replace(/\n/g, "\n> ");
const letter = (index: number) => String.fromCharCode(65 + index);

/** A question with its options in the order the student sees them, then its answer as a quote. */
function question(data: CheckData, heading: string, labels: Labels): string {
  const answer = `${letter(data.answer)}. ${clean(data.options[data.answer]!)}`;
  return [
    `${heading} ${clean(data.question)}`,
    data.options.map((option, index) => `${letter(index)}. ${clean(option)}`).join("\n"),
    `> *${labels.answer}:* ${answer}${data.explanation ? `\n>\n> ${quote(data.explanation)}` : ""}`,
  ].join("\n\n");
}

function block(item: SmartBlock, labels: Labels): string {
  switch (item.kind) {
    case "check":
      return question(item, `**${labels.check}.**`, labels);
    case "try":
      return [
        `**${labels.try}.** ${clean(item.prompt)}`,
        item.hint ? `> *${labels.hint}:* ${quote(item.hint)}` : "",
        `> *${labels.steps}:*\n>\n${item.steps.map((step, index) => `> ${index + 1}. ${quote(step).replace(/\n> /g, "\n>    ")}`).join("\n")}`,
        item.answer ? `> *${labels.tryAnswer}:* ${quote(item.answer)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    case "reveal":
      return `**${item.style === "why" ? labels.why : labels.term}:** ${clean(item.front)}\n\n> *${labels.back}:* ${quote(item.back)}`;
    case "example":
      return `**${labels.example}${item.title ? `: ${clean(item.title)}` : ""}**\n\n${clean(item.body).trim()}`;
    case "figure":
      return `[${labels.figure}: ${clean(item.caption)}] (${labels.kinds[item.figureKind] ?? item.figureKind})`;
    case "recap":
      return [
        `**${labels.recap}**`,
        ...item.questions.map((entry, index) => question(entry, `**${index + 1}.**`, labels)),
      ].join("\n\n");
  }
}

/** The takeaway block is the harness's, not a smart block: it becomes a quote box before the rest is parsed. */
function takeawayBoxes(markdown: string, labels: Labels): string {
  return markdown.replace(/^```pyxis-takeaway\n([\s\S]*?)\n```$/gm, (_all, body: string) => {
    let text = body.trim();
    try {
      const parsed = JSON.parse(body) as { text?: unknown } | string;
      text = typeof parsed === "string" ? parsed : String(parsed.text ?? "");
    } catch {
      // Not JSON: the body is shown as written.
    }
    return `> **${labels.takeaway}:** ${quote(text)}`;
  });
}

function readerView(markdown: string, language: "it" | "en"): string {
  const labels = LABELS[language];
  return parseSmartText(takeawayBoxes(markdown, labels))
    .map((segment) => (segment.type === "markdown" ? clean(segment.text) : segment.type === "block" ? block(segment.block, labels) : ""))
    .filter((text) => text.trim())
    .join("\n\n")
    .concat("\n");
}

/** Words as Pyxis counts them: runs between spaces that hold a letter or a digit. */
const words = (text: string) => text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** Italian when its common function words outnumber the English ones. */
function guessLanguage(text: string): "it" | "en" {
  const count = (pattern: RegExp) => (text.match(pattern) ?? []).length;
  return count(/\b(?:il|che|della|delle|per|una|sono|non)\b/gi) > count(/\b(?:the|that|of|for|and|is|are|not)\b/gi) ? "it" : "en";
}

function main() {
  const args = process.argv.slice(2);
  const langAt = args.indexOf("--lang");
  const lang = langAt >= 0 ? args.splice(langAt, 2)[1] : undefined;
  const [input, output] = args;
  if (!input || (lang && lang !== "it" && lang !== "en")) {
    console.error("Usage: npx tsx scripts/lesson-eval/reader-view.ts <lesson.md> [reader.md] [--lang it|en]");
    process.exit(2);
  }
  const markdown = readFileSync(input, "utf8");
  const language = (lang as "it" | "en" | undefined) ?? guessLanguage(markdown);
  const reader = readerView(markdown, language);
  const target = output ?? join(dirname(input), "reader.md");
  writeFileSync(target, reader);
  // Per part: the text before each ## title of the reader view.
  const parts = reader.split(/^(?=## )/m).filter((text) => /^## /.test(text));
  console.log(`${target}: ${words(reader)} words in the reader view (${language}), ${parts.length} parts`);
  for (const part of parts) console.log(`  ${words(part)}\t${part.split("\n")[0]!.slice(3)}`);
}

main();
