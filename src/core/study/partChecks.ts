import { parseSmartText, type SmartBlock } from "../../shared/smart-text";

// What code can tell for certain about a part's text, beyond its shape: the lesson talks about where it comes from, a
// check refers to an option by its place (the app shuffles the options), or a check has two options that read the same.
// `partShape` turns each finding into a problem for the second ask.

/** One finding: the text it was found in, and the line the second ask gets. */
export type TextFlaw = { quote: string; problem: string };

/**
 * Words that name what a lesson was written from. Each is a subject that only makes sense as "the thing I was given"
 * when it is followed by a verb of saying, or a phrase that never has another sense. Ordinary uses stay out: "the source
 * of energy", "the source emits", "the material is elastic", "materiale genetico", "le fonti del diritto", "il testo
 * della Costituzione".
 */
const EN_SUBJECT =
  "(?:source|sources|material|materials|text|textbook|book|chapter|passage|passages|excerpt|notes|slides|handout)";
const EN_SAYS =
  "(?:says|said|states|stated|writes|wrote|notes|noted|claims|claimed|gives|gave|lists|listed|calls|called|mentions|mentioned|reports|reported|omits|omitted|does not|doesn't|did not|didn't|is wrong|is incorrect|is mistaken|seems to|appears to|contains an? (?:error|typo|mistake|slip)|has an? (?:error|typo|mistake|slip))";
const IT_SUBJECT =
  "(?:il materiale|i materiali|la fonte|le fonti|il testo|i testi|il libro|il manuale|il capitolo|il brano|i brani|il passaggio|i passaggi|l'estratto|gli estratti|le dispense|la dispensa|gli appunti|le slide)";
const IT_SAYS =
  "(?:dice|dicono|afferma|affermano|scrive|scrivono|riporta|riportano|cita|citano|menziona|menzionano|elenca|elencano|chiama|chiamano|omette|omettono|sbaglia|sbagliano|sembra|sembrano|contiene un (?:errore|refuso)|ha un (?:errore|refuso)|è errat[oa]|non (?:dice|dicono|afferma|riporta|specifica|menziona|cita|chiarisce|precisa|indica))";
const SOURCE_TALK: RegExp[] = [
  new RegExp(`\\b(?:the|this) ${EN_SUBJECT} ${EN_SAYS}\\b`, "iu"),
  new RegExp(`\\baccording to the ${EN_SUBJECT}\\b(?!\\s+of\\b)`, "iu"),
  /\b(?:supplied|provided|course|source) (?:material|materials|text|texts|passage|passages|excerpt|excerpts|notes)\b/iu,
  /\bin the (?:source|passages|excerpt|textbook)\b(?!\s+(?:of|code)\b)/iu,
  /\b(?:an?|one|an important|a small) correction\s*(?::|is needed|is in order|must be made)/iu,
  /\b(?:typo|misprint|erratum|errata)\b/iu,
  new RegExp(`(?<![\\p{L}])${IT_SUBJECT} ${IT_SAYS}(?![\\p{L}])`, "iu"),
  new RegExp(
    `(?<![\\p{L}])secondo (?:il |la |i |le |l')(?:materiale|fonte|testo|libro|manuale|capitolo|brano|brani|dispense|appunti|slide)(?![\\p{L}])(?!\\s+(?:di|del|della|dello|dell'|dei|delle|degli)\\b)`,
    "iu",
  ),
  /(?<![\p{L}])(?:materiale|testo|brano|brani|passaggi|estratto|estratti) (?:fornit[oaie]|di partenza|di riferimento|del corso)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:nelle dispense|negli appunti|nelle slide|nel manuale)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:una|un'importante|una piccola) correzione\s*(?::|è necessaria|va fatta|importante\s*:)/iu,
  /(?<![\p{L}])(?:va|vanno) (?:però )?corrett[oaie](?![\p{L}])/iu,
  /(?<![\p{L}])(?:refuso|errore di stampa|errata corrige)(?![\p{L}])/iu,
  // A book's numbered equation or figure, which the student does not have in front of them.
  /(?<![\p{L}])(?:equations?|eqs?\.|examples?|figures?|tables?|sections?|equazion[ei]|esemp(?:io|i)|figur[ae]|tabell[ae]|paragraf[oi]) \(?\d+\.\d+/iu,
];

/** The writer speaking about its own reply: a note on what it changed, or a problem dropped halfway for another. */
const SELF_TALK: RegExp[] = [
  /\b(?:I've|I have|I) (?:rewritten|rewrote|fixed|corrected|revised|replaced|changed|removed)\b/iu,
  /\bprevious (?:reply|version|draft)\b/iu,
  /(?<![\p{L}])ho (?:riscritto|corretto|sostituito|modificato|rimosso|rivisto)(?![\p{L}])/iu,
  /(?:\.\.\.|…)\s*(?:più semplicemente|anzi|meglio|wait|actually|more simply|better)(?![\p{L}])/iu,
];

/** Whether a paragraph is a note of the writer's about its own reply. */
export const isSelfTalk = (paragraph: string): boolean => SELF_TALK.some((pattern) => pattern.test(paragraph));

/** An option named by its place, which the app's shuffle makes wrong. */
const POSITION: RegExp[] = [
  /\b(?:first|second|third|fourth|last|final|previous|next|top|bottom|middle) (?:option|choice|alternative)s?\b/iu,
  // "The final answer is 38 ATP" names a result, so with "answer" only a counted place is a position.
  /\b(?:first|second|third|fourth|last) answers?\b/iu,
  /\b(?:(?:[Oo]ption|[Cc]hoice|[Aa]lternative)s? \(?[A-D1-4]|[Aa]nswers? \(?[A-D])\)?(?=[\s.,;:)]|$)/u,
  /\b(?:all|none|both) of the above\b/iu,
  /(?<![\p{L}])(?:prima|seconda|terza|quarta|ultima|penultima|precedente|successiva) (?:opzione|risposta|alternativa|scelta)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:(?:[Oo]pzion[ei]|[Aa]lternativ[ae]|[Ss]celt[ae]) \(?[A-D1-4]|[Rr]ispost[ae] \(?[A-D])\)?(?=[\s.,;:)]|$)/u,
  /(?<![\p{L}])(?:tutte|nessuna) (?:le|delle) (?:precedenti|risposte precedenti|opzioni precedenti)(?![\p{L}])/iu,
];

/** The words around a match, as the problem quotes them. */
function around(text: string, index: number, length: number): string {
  const from = Math.max(0, text.lastIndexOf(" ", Math.max(0, index - 30)) + 1);
  const to = text.indexOf(" ", Math.min(text.length, index + length + 30));
  return text
    .slice(from, to < 0 ? text.length : to)
    .replace(/\s+/g, " ")
    .trim();
}

function firstMatch(patterns: readonly RegExp[], text: string): string | null {
  for (const pattern of patterns) {
    const found = pattern.exec(text);
    if (found) return around(text, found.index, found[0].length);
  }
  return null;
}

/** Every string a block shows, at any depth, except figure code. */
function blockTexts(block: SmartBlock): string[] {
  const texts: string[] = [];
  const walk = (value: unknown, key: string) => {
    if (key === "code" || key === "id") return;
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) value.forEach((entry) => walk(entry, ""));
    else if (value && typeof value === "object")
      for (const [name, entry] of Object.entries(value)) walk(entry, name);
  };
  walk(block, "");
  return texts;
}

/** Capitals count in formulas and units, where they can tell two answers apart: $x$ and $X$, mW and MW. */
const foldOption = (text: string) =>
  text
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\$[^$]*\$|(?<![\p{L}\\])\p{L}\p{Ll}{2,}(?!\p{L})/gu, (found) => (found.startsWith("$") ? found : found.toLocaleLowerCase()));

/**
 * The flaws of a part's text and its takeaway, at most one of each kind per block or paragraph so the list stays short.
 * `markdown` is the part as `partShape` keeps it, without the takeaway.
 */
export function textFlaws(
  markdown: string,
  takeaway: string | null,
): TextFlaw[] {
  const flaws: TextFlaw[] = [];
  const sourceTalk = (text: string) => {
    const quote = firstMatch(SOURCE_TALK, text);
    if (quote)
      flaws.push({
        quote,
        problem: `"${quote}" talks about what the lesson was written from. The student has only the lesson: state the point directly, and where the supplied passages are wrong, teach the right fact with no note about it.`,
      });
    const aside = firstMatch(SELF_TALK, text);
    if (aside)
      flaws.push({
        quote: aside,
        problem: `"${aside}" is a note on the writing itself. Leave only the finished text, with each problem stated once.`,
      });
  };
  for (const segment of parseSmartText(markdown)) {
    if (segment.type === "markdown") {
      for (const paragraph of segment.text.split(/\n\s*\n/))
        sourceTalk(paragraph);
      continue;
    }
    if (segment.type !== "block") continue;
    const { block } = segment;
    sourceTalk(blockTexts(block).join("\n"));
    const questions =
      block.kind === "check"
        ? [block]
        : block.kind === "recap"
          ? block.questions
          : [];
    for (const question of questions) {
      const quote = firstMatch(
        POSITION,
        [
          question.question,
          ...question.options,
          question.explanation ?? "",
        ].join("\n"),
      );
      if (quote)
        flaws.push({
          quote,
          problem: `The check "${question.question.slice(0, 80)}" refers to an option by its place ("${quote}"). The app shuffles the options: name the option by its content.`,
        });
      const seen = new Set<string>();
      const twice = question.options.find((option) => {
        const key = foldOption(option);
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      });
      if (twice !== undefined)
        flaws.push({
          quote: twice,
          problem: `The check "${question.question.slice(0, 80)}" has the option "${twice.slice(0, 80)}" twice. Make every option different.`,
        });
    }
  }
  if (takeaway) sourceTalk(takeaway);
  return flaws;
}
