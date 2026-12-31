import type Database from "better-sqlite3";
import type { Grade } from "../study/grade";
import { readLesson } from "../study/openLesson";
import { partsMarkdown } from "../study/parts";
import { planLanguage } from "../engine/prompts";
import { smartLabels, smartTextToMarkdown, stripPassageRefsOutsideCode } from "../../shared/smart-text";
import { safeFileName } from "../../shared/file-name";
import { isPlaceholderSection } from "../../shared/section-name";

export type ExportLabels = {
  sources: string;
  source: string;
  answer: string;
  true: string;
  false: string;
};

export const exportLabels: Record<"it" | "en", ExportLabels> = {
  it: { sources: "Fonti", source: "Fonte", answer: "Risposta", true: "vero", false: "falso" },
  en: { sources: "Sources", source: "Source", answer: "Answer", true: "true", false: "false" },
};

/** Exports speak the plan's content language, like the material they carry. */
export function planExportLabels(db: Database.Database, planId: string): ExportLabels {
  return planLanguage(db, planId) === "Italian" ? exportLabels.it : exportLabels.en;
}

/** A lesson as a file: its text without citation marks, and the sources it was written from listed at the end. */
export function lessonMarkdown(
  title: string,
  body: string,
  sources: string[],
  labels: ExportLabels = exportLabels.en,
): string {
  const unique = [
    ...new Set(sources.map((source) => source.trim()).filter(Boolean)),
  ];
  const cites =
    unique.length === 0
      ? ""
      : `\n\n## ${labels.sources}\n\n${unique.map((source) => `- ${source}`).join("\n")}`;
  return `# ${title}\n\n${stripPassageRefsOutsideCode(body)}${cites}\n`;
}

export function cardsMarkdown(
  cards: Array<{ front: string; back: string; source?: string | null }>,
  labels: ExportLabels = exportLabels.en,
): string {
  if (cards.length === 0) return "";
  return (
    cards
      .map((card) => {
        const source = card.source?.trim()
          ? `\n\n${labels.source}: ${card.source.trim()}`
          : "";
        return `## ${card.front}\n\n${card.back}${source}`;
      })
      .join("\n\n") + "\n"
  );
}

export function quizMarkdown(
  questions: Array<{
    stem: string;
    source?: string | null;
    answer?: string;
    options?: string[];
    left?: string[];
    right?: string[];
  }>,
  withAnswers: boolean,
  labels: ExportLabels = exportLabels.en,
): string {
  if (questions.length === 0) return "";
  return (
    questions
      .map((question, index) => {
        const source = question.source?.trim()
          ? `\n\n${labels.source}: ${question.source.trim()}`
          : "";
        const answer =
          withAnswers && question.answer
            ? `\n\n${labels.answer}: ${question.answer}`
            : "";
        const choices = question.options?.length
          ? `\n\n${question.options.map((option, i) => `${i + 1}. ${option}`).join("\n")}`
          : "";
        const matching =
          question.left?.length && question.right?.length
            ? `\n\n${question.left.map((entry, i) => `${i + 1}. ${entry}`).join("\n")}\n\n${question.right.map((entry, i) => `${String.fromCharCode(65 + i)}. ${entry}`).join("\n\n")}`
            : "";
        return `## ${index + 1}. ${question.stem}${choices}${matching}${source}${answer}`;
      })
      .join("\n\n") + "\n"
  );
}

function fileName(title: string, ext = "md"): string {
  return `${safeFileName(title, "export")}.${ext}`;
}

function csvCell(value: string): string {
  if (value.startsWith("#") || /[",\n\r]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

function htmlField(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\n", "<br>")
    .replaceAll("[", "&#91;");
}

export function cardsCsv(
  cards: Array<{ front: string; back: string; source?: string | null }>,
  labels: ExportLabels = exportLabels.en,
): string {
  if (cards.length === 0) return "";
  const rows = cards.map((card) => {
    const back = card.source?.trim()
      ? `${card.back}\n\n${labels.source}: ${card.source.trim()}`
      : card.back;
    const note = /\{\{c\d+::/.test(card.front) ? "Cloze" : "Basic";
    return `${note},${csvCell(htmlField(card.front))},${csvCell(htmlField(back))}`;
  });
  return `#html:true\n#separator:comma\n#notetype column:1\n${rows.join("\n")}\n`;
}

function planCards(db: Database.Database, planId: string, topicId?: string) {
  const language = exportLanguage(db, planId);
  const rows = db
    .prepare(
      `SELECT c.front, c.back, p.section_path, p.locator_json
       FROM cards c
       LEFT JOIN passages p ON p.id = c.passage_id
       WHERE c.plan_id = ? AND c.removed = 0 AND (? IS NULL OR c.topic_id = ?)
         AND (c.topic_id IS NULL OR NOT EXISTS (SELECT 1 FROM topics t WHERE t.id = c.topic_id AND t.archived_at IS NOT NULL))
       ORDER BY c.created_at`,
    )
    .all(planId, topicId ?? null, topicId ?? null) as Array<{ front: string; back: string } & StoredPlace>;
  return rows.map((row) => ({ front: row.front, back: row.back, source: storedPlace(row, language) }));
}

function answerLine(
  answer: Grade | undefined,
  options: string[] | undefined,
  labels: ExportLabels,
): string {
  if (!answer) return "";
  if (answer.kind === "mcq") return options?.[answer.correct] ?? "";
  if (answer.kind === "tf") return answer.correct ? labels.true : labels.false;
  if (answer.kind === "matching")
    return answer.correct.map((pair) => pair.join(" = ")).join("; ");
  if (answer.kind === "open") return answer.reference;
  return answer.accepted[0]?.[0] ?? "";
}

/** Formats a passage's stored place for an export, localizing `picture N` to `immagine N` in Italian. */
export function exportPlace(
  sectionPath: string | null | undefined,
  locator: { slide?: number; picture?: number; heading?: string } | null | undefined,
  language: "it" | "en",
): string {
  const section = sectionPath?.trim() ?? "";
  if (locator?.slide == null && locator?.picture != null) {
    return language === "it" ? `immagine ${locator.picture}` : `picture ${locator.picture}`;
  }
  const picture = /^picture (\d+)$/i.exec(section);
  if (picture && locator?.heading?.trim() !== section) return language === "it" ? `immagine ${picture[1]}` : `picture ${picture[1]}`;
  if (isPlaceholderSection(section, locator?.heading)) return language === "it" ? "tutto il testo" : "whole text";
  return section;
}

type StoredPlace = { section_path: string | null; locator_json: string | null };

/** `exportPlace` for a passage's row as the database holds it. */
export function storedPlace(row: StoredPlace, language: "it" | "en"): string {
  const locator = row.locator_json
    ? (JSON.parse(row.locator_json) as { slide?: number; picture?: number; heading?: string })
    : null;
  return exportPlace(row.section_path, locator, language);
}

/** The language an exam's exports name places in. */
export function exportLanguage(db: Database.Database, planId: string): "it" | "en" {
  return planLanguage(db, planId) === "Italian" ? "it" : "en";
}

function lessonSources(db: Database.Database, ids: string[], language: "it" | "en"): string[] {
  if (ids.length === 0) return [];
  const marks = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT p.id, p.section_path, p.locator_json, s.title
       FROM passages p
       LEFT JOIN sources s ON s.id = p.source_id
       WHERE p.id IN (${marks})`,
    )
    .all(...ids) as Array<{ id: string; title: string | null } & StoredPlace>;
  const byId = new Map(
    rows.map((row) => {
      const title = row.title?.trim() ?? "";
      const place = storedPlace(row, language);
      const label = title && place ? `${title}, ${place}` : title || place;
      return [row.id, label] as const;
    }),
  );
  return ids.map((id) => byId.get(id) ?? "");
}

function sectionPaths(db: Database.Database, ids: string[], language: "it" | "en"): string[] {
  if (ids.length === 0) return [];
  const marks = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT id, section_path, locator_json FROM passages WHERE id IN (${marks})`)
    .all(...ids) as Array<{ id: string } & StoredPlace>;
  const byId = new Map(rows.map((row) => [row.id, storedPlace(row, language)]));
  return ids.map((id) => byId.get(id) ?? "");
}

export function exportMarkdown(
  db: Database.Database,
  input: {
    planId: string;
    kind: "lesson" | "cards" | "quiz" | "simulation";
    topicId?: string;
    wording?: "simple" | "balanced" | "technical";
    answers?: boolean;
    attemptId?: string;
  },
): { filename: string; markdown: string } {
  const plan = db
    .prepare(`SELECT title FROM plans WHERE id = ?`)
    .get(input.planId) as { title: string } | undefined;
  if (!plan) throw new Error("plan-missing");
  const filename = fileName(plan.title);
  const words = planExportLabels(db, input.planId);
  if (input.kind === "lesson") {
    if (!input.topicId) throw new Error("topic-missing");
    const topic = db
      .prepare(`SELECT title FROM topics WHERE id = ? AND plan_id = ?`)
      .get(input.topicId, input.planId) as { title: string } | undefined;
    if (!topic) throw new Error("topic-missing");
    // A topic in parts exports the parts written so far, in order; any other topic its lesson or its book text.
    const lesson = partsMarkdown(db, input.topicId) ?? readLesson(db, input.planId, input.topicId, input.wording);
    const lang = exportLanguage(db, input.planId);
    const labels = lang === "it" ? smartLabels.it : smartLabels.en;
    return {
      filename,
      markdown: lessonMarkdown(
        topic.title,
        smartTextToMarkdown(lesson.markdown, labels),
        lessonSources(db, lesson.passageIds, lang),
        words,
      ),
    };
  }
  if (input.kind === "cards") {
    const cards = planCards(db, input.planId, input.topicId);
    return { filename, markdown: cardsMarkdown(cards, words) };
  }
  const item = (
    input.attemptId
      ? db
          .prepare(
            `SELECT i.body_json FROM items i JOIN attempts a ON a.item_id = i.id
        WHERE a.id = ? AND a.plan_id = ? AND i.plan_id = ?
        AND (i.kind = ? OR (? = 'quiz' AND i.kind = 'diagnostic'))`,
          )
          .get(
            input.attemptId,
            input.planId,
            input.planId,
            input.kind,
            input.kind,
          )
      : db
          .prepare(
            `SELECT body_json FROM items WHERE plan_id = ? AND kind = ?
        AND (? IS NULL OR topic_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(
            input.planId,
            input.kind,
            input.topicId ?? null,
            input.topicId ?? null,
          )
  ) as { body_json: string } | undefined;
  if (!item) throw new Error("quiz-missing");
  const stored = JSON.parse(item.body_json) as {
    questions?: Array<{
      id?: string;
      stem?: string;
      sourceId?: string;
      sourceIds?: string[];
      left?: string[];
      right?: string[];
      options?: string[];
      answer?: Grade;
    }>;
  };
  const questions = (stored.questions ?? []).map((question) => {
    const exerciseId = question.sourceId ?? question.id;
    const chapter = exerciseId
      ? (db
          .prepare(
            `SELECT json_extract(locator_json, '$.chapter') AS chapter FROM exercises WHERE id = ?`,
          )
          .get(exerciseId) as { chapter: string | number | null } | undefined)
      : undefined;
    return {
      stem: question.stem ?? "",
      options: question.options,
      left: question.left,
      right: question.right,
      source: [
        ...new Set(
          [
            ...(chapter?.chapter == null ? [] : [String(chapter.chapter)]),
            ...sectionPaths(db, question.sourceIds ?? [], exportLanguage(db, input.planId)),
          ].filter(Boolean),
        ),
      ].join("; "),
      answer: answerLine(question.answer, question.options, words),
    };
  });
  return {
    filename,
    markdown: `# ${plan.title}\n\n${quizMarkdown(questions, input.answers === true, words)}`,
  };
}

export function exportCardsCsv(
  db: Database.Database,
  input: { planId: string; topicId?: string },
): { filename: string; csv: string } {
  const plan = db
    .prepare(`SELECT title FROM plans WHERE id = ?`)
    .get(input.planId) as { title: string } | undefined;
  if (!plan) throw new Error("plan-missing");
  return {
    filename: fileName(plan.title, "csv"),
    csv: cardsCsv(
      planCards(db, input.planId, input.topicId),
      planExportLabels(db, input.planId),
    ),
  };
}
