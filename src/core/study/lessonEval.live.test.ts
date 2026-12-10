import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import {
  acknowledgeProviders,
  closeFunnel,
  configureDisclosure,
  runTurn,
  setScratch,
  type EngineResult,
  type TurnInput,
} from "../engine/funnel";
import { isFigureFixCall } from "../engine/recorded-plan";
import { selectionFor } from "../engine/selection";
import type { FigureRunner } from "../math/figures";
import { createPlan } from "../plans/create";
import { readingOrder } from "../sources/smartbook";
import { sourceImports } from "../sources/test-import";
import { tempDir } from "../test-temp";
import { wordings } from "./openLesson";
import type { PartReview, PatchStatus } from "./partReview";
import { liveOutline, partWords, planParts, writePart, partsMarkdown } from "./parts";

/**
 * Writes one whole lesson the way the app does, for measuring teaching quality outside the app. It spends subscription
 * usage, so it runs only with PYXIS_LIVE_LESSON_EVAL=1:
 *
 *   PYXIS_LIVE_LESSON_EVAL=1 PYXIS_EVAL_MATERIAL=<folder with source.md and meta.json> \
 *   PYXIS_EVAL_ENGINE=claude/claude-sonnet-5-5/medium PYXIS_EVAL_OUT=<folder> \
 *   npm test -- src/core/study/lessonEval.live.test.ts
 *
 * The chapter is imported as a Markdown source and becomes one topic of a new plan. Then `planParts` makes the outline
 * and `writePart` writes every part in order, the recap included, in the topic's lesson session as the app does.
 * PYXIS_EVAL_LEVEL (simple, balanced, technical) sets the reader's level; left out, the app's default applies.
 *
 * Figures are offered for every kind, as in an app with its drawing packs downloaded, but nothing draws them: a stub
 * returns a blank image, so a figure whose code would fail stays in the lesson. A usage or quota limit stops the run
 * with no retry and is recorded in stats.json. Each part's review, as `writePart` reports it, is recorded with the
 * part: the defects listed, whether each correction was applied, refused by the shape check or not found, and the
 * seconds the review took. PYXIS_EVAL_REVIEW=0 turns the review off for the run, to compare a lesson without it.
 */
const live = process.env["PYXIS_LIVE_LESSON_EVAL"] === "1";

const FEATURES = ["default", "chat", "plan", "map", "lesson", "cards", "grading", "solve"];

type Meta = { id: string; title: string; subject: string; language: "it" | "en" };

type CallRecord = {
  stage: string;
  /** What the call was for within its stage. */
  call: "write" | "review" | "figure";
  ms: number;
  firstDeltaMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  finishReason: string | null;
  model: string | null;
  continued: boolean | null;
  /** This call is the second ask after the app's shape check refused the first reply. */
  retry: boolean;
  problems: string[];
  error: string | null;
};

type PromptRecord = {
  stage: string;
  selection: TurnInput["selection"];
  system: string;
  /** The whole request, which a new session gets. */
  prompt: string;
  /** What a session that continues gets instead of `prompt`. */
  followUp: string | null;
  /** Which of the two the engine answered: `followUp` when it continued its session. */
  sent: "prompt" | "followUp" | null;
  schema: boolean;
  reply: string | null;
};

const isLimit = (text: string, limit: unknown) =>
  Boolean(limit) ||
  /\b(?:quota|rate[ _-]?limit|usage[ _-]limit|too many requests|resource[_ ]exhausted|429|out of credits)\b/i.test(text);

/** The problems a second ask carries: the outline's in its JSON, a part's in the "Problems with your previous reply" list. */
function askedProblems(input: TurnInput): string[] {
  const outline = (() => {
    try {
      const parsed = JSON.parse(input.prompt) as { problems?: unknown };
      return Array.isArray(parsed.problems) ? parsed.problems.map(String) : null;
    } catch {
      return null;
    }
  })();
  if (outline) return outline;
  for (const text of [input.conversation?.followUp ?? "", input.prompt]) {
    const at = text.lastIndexOf("Problems with your previous reply:");
    if (at < 0) continue;
    return text
      .slice(at)
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2));
  }
  return [];
}

/** The review's request holds the part in <part>. */
function callKind(input: TurnInput): CallRecord["call"] {
  if (input.responseSchema && input.prompt.includes("\n<part>\n")) return "review";
  return isFigureFixCall(input.system) ? "figure" : "write";
}

/** Wraps the engine call so every request, reply, time and token count is recorded under the current stage. */
function recorder() {
  const calls: CallRecord[] = [];
  const prompts: PromptRecord[] = [];
  const state = { stage: "setup", limit: null as unknown };
  const run = (async (input: TurnInput) => {
    const problems = askedProblems(input);
    const prompt: PromptRecord = {
      stage: state.stage,
      selection: input.selection,
      system: input.system ?? "",
      prompt: input.prompt,
      followUp: input.conversation?.followUp || null,
      sent: null,
      schema: Boolean(input.responseSchema),
      reply: null,
    };
    prompts.push(prompt);
    const started = Date.now();
    let firstDeltaMs: number | null = null;
    const record = (result: EngineResult | null, error: string | null): CallRecord => ({
      stage: state.stage,
      call: state.stage === "outline" ? "write" : callKind(input),
      ms: Date.now() - started,
      firstDeltaMs,
      inputTokens: result?.inputTokens ?? null,
      outputTokens: result?.outputTokens ?? null,
      cacheReadTokens: result?.cacheReadTokens ?? null,
      cacheWriteTokens: result?.cacheWriteTokens ?? null,
      finishReason: result?.finishReason ?? null,
      model: result?.model ?? null,
      continued: result?.continued ?? null,
      retry: problems.length > 0,
      problems,
      error,
    });
    try {
      const result = await runTurn({
        ...input,
        onDelta: (text: string) => {
          firstDeltaMs ??= Date.now() - started;
          input.onDelta?.(text);
        },
      });
      prompt.sent = result.continued && prompt.followUp ? "followUp" : "prompt";
      prompt.reply = result.text;
      calls.push(record(result, null));
      return result;
    } catch (err) {
      const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      calls.push(record(null, text.slice(0, 1000)));
      if (err && typeof err === "object" && "limit" in err && err.limit) state.limit = err.limit;
      throw err;
    }
  }) as typeof runTurn;
  return { calls, prompts, state, run };
}

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** Draws nothing and reports a blank image, so every figure block the model writes stays in the text. */
const stubFigures: FigureRunner = async () => ({ stdout: "", stderr: "", images: [PNG], timedOut: false, truncated: false });

const seconds = (ms: number | null) => (ms === null ? null : Math.round(ms / 100) / 10);

/** A part's review as stats.json records it. */
function reviewRecord(report: PartReview | undefined) {
  if (!report) return null;
  return {
    ran: report.ran,
    defects: report.listed.map((defect) => ({
      kind: defect.kind,
      quote: defect.quote.slice(0, 600),
      replacement: defect.replacement.slice(0, 600),
      status: defect.status,
    })),
    reviewError: report.reviewError,
    reviewS: seconds(report.ran ? report.reviewMs : null),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The joined lesson cut at each part's ## title, ignoring lines inside fenced blocks. */
function partSections(markdown: string): string[] {
  const sections: string[][] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (line.trim()[0] === fence[0] && /^[`~]+$/.test(line.trim()) && line.trim().length >= fence.length) fence = null;
    }
    if (!fence && /^## /.test(line)) sections.push([]);
    (sections.at(-1) ?? (sections[0] = [])).push(line);
  }
  return sections.map((lines) => lines.join("\n")).filter((text) => text.trim());
}

describe.skipIf(!live)("lesson evaluation, live", () => {
  it("writes the whole lesson for one chapter and records every call", { timeout: 90 * 60_000 }, async () => {
    const material = process.env["PYXIS_EVAL_MATERIAL"]!;
    const out = process.env["PYXIS_EVAL_OUT"]!;
    const engine = process.env["PYXIS_EVAL_ENGINE"]!;
    if (!material || !out || !engine) throw new Error("PYXIS_EVAL_MATERIAL, PYXIS_EVAL_ENGINE and PYXIS_EVAL_OUT are required");
    const [provider, model, effort] = engine.split("/");
    if (!provider || !model) throw new Error("PYXIS_EVAL_ENGINE is provider/model/effort");
    const level = process.env["PYXIS_EVAL_LEVEL"] || undefined;
    if (level && !(wordings as readonly string[]).includes(level)) throw new Error(`PYXIS_EVAL_LEVEL is one of ${wordings.join(", ")}`);
    const wording = level as (typeof wordings)[number] | undefined;
    const review = process.env["PYXIS_EVAL_REVIEW"] === "0" ? false : undefined;
    const meta = JSON.parse(readFileSync(join(material, "meta.json"), "utf8")) as Meta;
    const source = readFileSync(join(material, "source.md"), "utf8");
    mkdirSync(join(out, "parts"), { recursive: true });
    setScratch(tempDir("pyxis-eval-scratch-"));

    const db = openDatabase(":memory:");
    const pinned = JSON.stringify({ provider, model, ...(effort ? { effort } : {}) });
    const engines = db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES (?, ?, 1)");
    for (const feature of FEATURES) engines.run(feature, pinned);
    configureDisclosure(db);
    acknowledgeProviders([provider]);

    // The chapter goes in as a student's Markdown file does, and the whole of it is one topic.
    const { sourceId } = await sourceImports(db, tempDir("pyxis-eval-workspace-")).data(
      new TextEncoder().encode(source),
      ".md",
      meta.title,
    );
    const passageIds = db
      .prepare(`SELECT id FROM passages WHERE source_id = ? ORDER BY ${readingOrder()}`)
      .pluck()
      .all(sourceId) as string[];
    const { planId } = createPlan(db, {
      title: meta.subject,
      subject: meta.subject,
      sourceIds: [sourceId],
      language: meta.language,
      tree: [{ title: meta.title, summary: "", subtopics: [], passageIds }],
    });
    const topicId = db.prepare("SELECT id FROM topics WHERE plan_id = ?").pluck().get(planId) as string;

    const rec = recorder();
    const reviews = new Map<number, PartReview>();
    const selection = selectionFor(db, "lesson");
    const started = Date.now();
    const stages: Array<{ stage: string; ms: number; error: string | null }> = [];
    let stopped: { stage: string; limit: unknown; text: string } | null = null;
    // Stages that ended in an error that was not a quota stop, and whether every planned part was written.
    const failed: string[] = [];
    let complete = false;
    const step = async (stage: string, work: () => Promise<unknown>) => {
      rec.state.stage = stage;
      const t0 = Date.now();
      let error: string | null = null;
      try {
        await work();
      } catch (err) {
        error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      }
      stages.push({ stage, ms: Date.now() - t0, error });
      const callErrors = rec.calls.filter((call) => call.stage === stage && call.error).map((call) => call.error);
      if (error && isLimit(`${error} ${callErrors.join(" ")}`, rec.state.limit))
        stopped = { stage, limit: rec.state.limit ?? null, text: `${error} ${callErrors.join(" ")}`.slice(0, 1500) };
      else if (error) failed.push(`${stage}: ${error}`);
      return error;
    };

    try {
      await step("outline", () => planParts(db, { planId, topicId, selection, run: rec.run }));
      const outline = liveOutline(db, topicId);
      if (outline && !stopped)
        for (const part of outline.parts) {
          await step(`part ${part.position}`, () =>
            writePart(db, {
              planId,
              topicId,
              position: part.position,
              selection,
              run: rec.run,
              python: stubFigures,
              onReview: (report) => reviews.set(part.position, report),
              ...(wording ? { wording } : {}),
              ...(review === undefined ? {} : { review }),
            }),
          );
          if (stopped) break;
        }

      const written = liveOutline(db, topicId);
      const readItem = db.prepare("SELECT json_extract(body_json, '$.markdown') FROM items WHERE id = ?").pluck();
      const parts = (written?.parts ?? []).map((part) => {
        const markdown = part.itemId ? ((readItem.get(part.itemId) as string | null) ?? null) : null;
        return {
          position: part.position,
          kind: part.kind,
          title: part.title,
          about: part.about,
          passages: part.passageIds.length,
          takeaway: part.summary,
          minutes: part.minutes,
          words: markdown ? partWords(markdown) : 0,
          figures: markdown ? (markdown.match(/^\s*`{3,}pyxis-figure/gm) ?? []).length : 0,
          review: reviewRecord(reviews.get(part.position)),
          markdown,
        };
      });
      for (const part of parts) if (part.markdown) writeFileSync(join(out, "parts", `${pad(part.position)}.md`), part.markdown);
      // As the app exports it (`partsMarkdown`), with each part's takeaway after it: the app keeps the takeaway as the
      // part's summary and shows it at the end of the part.
      const joined = partsMarkdown(db, topicId)?.markdown ?? "";
      const takeaways = parts.filter((part) => part.markdown).map((part) => part.takeaway);
      const single = (written?.parts.length ?? 0) === 1;
      const sections = single ? [joined] : partSections(joined);
      const lesson = sections
        .map((text, index) => {
          const takeaway = takeaways[index];
          return takeaway
            ? `${text.trimEnd()}\n\n\`\`\`pyxis-takeaway\n${JSON.stringify({ text: takeaway })}\n\`\`\``
            : text.trimEnd();
        })
        .join("\n\n");
      writeFileSync(join(out, "lesson.md"), `# ${meta.title}\n\n${lesson}\n`);
      writeFileSync(
        join(out, "outline.json"),
        JSON.stringify(
          {
            origin: written?.origin ?? null,
            parts: parts.map(({ markdown: _markdown, ...part }) => part),
          },
          null,
          2,
        ),
      );
      const patches = (status: PatchStatus) =>
        parts.reduce((total, part) => total + (part.review?.defects.filter((defect) => defect.status === status).length ?? 0), 0);
      const sum = (key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens") =>
        rec.calls.reduce((total, call) => total + (call[key] ?? 0), 0);
      const stats = {
        material: meta.id,
        engine: { provider, model, effort: effort ?? null },
        level: wording ?? "default",
        reviewOn: review !== false,
        modelsReturned: [...new Set(rec.calls.map((call) => call.model).filter(Boolean))],
        outlineOrigin: written?.origin ?? null,
        totals: {
          ms: Date.now() - started,
          calls: rec.calls.length,
          failedCalls: rec.calls.filter((call) => call.error).length,
          retries: rec.calls.filter((call) => call.retry).length,
          parts: parts.length,
          partsWritten: parts.filter((part) => part.markdown).length,
          words: parts.reduce((total, part) => total + part.words, 0),
          figures: parts.reduce((total, part) => total + part.figures, 0),
          inputTokens: sum("inputTokens"),
          outputTokens: sum("outputTokens"),
          cacheReadTokens: sum("cacheReadTokens"),
          cacheWriteTokens: sum("cacheWriteTokens"),
        },
        review: {
          parts: parts.filter((part) => part.review?.ran).length,
          errors: parts.filter((part) => part.review?.reviewError).length,
          defects: parts.reduce((total, part) => total + (part.review?.defects.length ?? 0), 0),
          patchesApplied: patches("applied"),
          patchesRefused: patches("refused"),
          patchesNotFound: patches("not-found"),
        },
        parts: parts.map(({ markdown: _markdown, ...part }) => ({ position: part.position, words: part.words, review: part.review })),
        firstPartMs: (stages.find((s) => s.stage === "outline")?.ms ?? 0) + (stages.find((s) => s.stage === "part 1")?.ms ?? 0),
        stages,
        calls: rec.calls,
        stopped,
        at: new Date().toISOString(),
      };
      writeFileSync(join(out, "stats.json"), JSON.stringify(stats, null, 2));
      complete = stats.totals.parts > 0 && stats.totals.partsWritten === stats.totals.parts;
      console.log(JSON.stringify({ material: meta.id, engine, ...stats.totals, stopped: Boolean(stopped) }));
    } finally {
      writeFileSync(join(out, "prompts.json"), JSON.stringify(rec.prompts, null, 2));
      closeFunnel();
      db.close();
    }
    expect(stages.length).toBeGreaterThan(0);
    // The files above are written first, so a failed run can still be read. A quota stop is recorded in stats.json and
    // leaves the test green, because the lesson's writer did not fail; any other error fails it, and so does a lesson
    // with a part missing when no quota stopped it.
    expect(failed).toEqual([]);
    if (!stopped) expect(complete).toBe(true);
  });
});
