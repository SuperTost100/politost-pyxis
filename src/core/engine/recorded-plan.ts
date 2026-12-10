import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { GenerateInput } from "./generate";
import { trackCall } from "../jobs/activity";
import { loadTemplate } from "./prompts";
import { currentUsageScope } from "./usage";

/** Whether a call is the fix of a figure that could not be drawn, which a recording answers on its own. */
export function isFigureFixCall(system: string | undefined): boolean {
  return system?.startsWith(loadTemplate("figure.fix").body.slice(0, 60)) === true;
}

/** A pattern per recorded question's stem, with its `{{…}}` placeholders matching whatever they were filled with. */
function recordedStems(questions: unknown[]): RegExp[] {
  return questions.flatMap((question) => {
    const stem = (question as { stem?: unknown } | null)?.stem;
    if (typeof stem !== "string") return [];
    const parts = stem.trim().split(/\{\{[^}]*\}\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return [new RegExp(`^${parts.join(".*?")}$`, "s")];
  });
}

/**
 * Unpackaged integration fixture only; the caller must enforce the dev flag. With `promptLog`, every call, structured
 * or Markdown, adds its prompt to that file as one line of JSON, so a test can read what the engine was sent.
 */
export function recordedPlanRun(
  fixture: string,
  delayMs = 0,
  promptLog?: string,
): NonNullable<GenerateInput["run"]> {
  const replies = JSON.parse(fixture) as Record<string, unknown>;
  // A reply given as a list answers the structured calls in turn, round and round, so a build in parts can answer each
  // part differently.
  let calls = 0;
  let texts = 0;
  let fixes = 0;
  // `"limited": { "codex": { "resetAt": "…", "until": "path" } }` puts a tool out of requests: every call to it fails
  // with the usage limit a CLI reports (with the reset time, when one is given) until the test creates the `until`
  // file. Without `until` it stays out for the whole run. `resetInMs` gives the reset as a wait counted from the failing
  // call instead of a fixed time, so a slow start cannot let it pass before the test uses it.
  const limited = (replies.limited ?? {}) as Record<string, { resetAt?: string; resetInMs?: number; until?: string }>;
  const answer: NonNullable<GenerateInput["run"]> = async (input) => {
    // A lesson part's review (its reply starts with `defects`) finds nothing, at once, unless the recording has
    // `lessonReview`. A recording made of the writing calls then plays the same with the review pass on: no wait is
    // added to a part written ahead, and the review takes no turn from the other structured replies.
    const first = Object.keys((input.responseSchema?.schema as { properties?: object } | undefined)?.properties ?? {})[0];
    if (first === "defects" && replies.lessonReview === undefined) {
      const none = { defects: [] };
      return { text: JSON.stringify(none), structured: none, model: "recorded-plan", provider: "fixture", inputTokens: 0 };
    }
    await delay(Math.min(Math.max(delayMs, 0), 10000), undefined, {
      signal: input.signal,
    });
    const limit = input.selection ? limited[input.selection.provider] : undefined;
    if (limit && !(limit.until && existsSync(limit.until))) {
      const resetAt =
        limit.resetInMs !== undefined ? new Date(Date.now() + limit.resetInMs).toISOString() : limit.resetAt;
      throw Object.assign(new Error("You've hit your usage limit."), {
        code: "cli-failed",
        limit: {
          kind: "quota",
          detail: "You've hit your usage limit.",
          ...(resetAt ? { resetAt } : {}),
        },
      });
    }
    if (promptLog) appendFileSync(promptLog, `${JSON.stringify(input.prompt)}\n`);
    if (!input.responseSchema) {
      // A list of Markdown replies answers the calls in turn, round and round, with the same `fail`, `delayMs` and
      // `hold` keys as a structured reply, so a lesson in parts can answer each part differently.
      if (Array.isArray(replies.markdown)) {
        const listed = replies.markdown as Array<{ markdown?: string; fail?: string; delayMs?: number; hold?: string }>;
        const entry = listed[texts++ % listed.length] ?? {};
        if (entry.delayMs) await delay(Math.min(Math.max(entry.delayMs, 0), 10000), undefined, { signal: input.signal });
        while (entry.hold && !existsSync(entry.hold)) await delay(50, undefined, { signal: input.signal });
        if (typeof entry.fail === "string") throw new Error(entry.fail);
        return { text: entry.markdown ?? "Recorded lesson [P1].", model: "recorded-plan", provider: "fixture", inputTokens: 0 };
      }
      const markdown = replies.markdown as
        | { markdown?: string; streamed?: string; hold?: string }
        | undefined;
      // A streamed lesson can show a first part, then wait for the test to create the hold file before it ends.
      if (input.onDelta && markdown?.streamed) {
        input.onDelta(markdown.streamed);
        while (markdown.hold && !existsSync(markdown.hold))
          await delay(50, undefined, { signal: input.signal });
      }
      return {
        text: markdown?.markdown ?? "Recorded lesson [P1].",
        model: "recorded-plan",
        provider: "fixture",
        inputTokens: 0,
      };
    }
    // A figure's fix is answered from `figureFix`, as one reply or a list answered in turn, with the same `fail`,
    // `delayMs` and `hold` keys as the others. Its place in the list follows the fix calls only, not the other
    // structured calls. Without `figureFix` the call fails by name, and the figure is left out.
    if (isFigureFixCall(input.system) && replies.figureFix !== undefined) {
      const listed = replies.figureFix;
      const entry = (Array.isArray(listed) ? listed[fixes++ % listed.length] : listed) as {
        code?: string;
        fail?: string;
        delayMs?: number;
        hold?: string;
      };
      if (entry.delayMs) await delay(Math.min(Math.max(entry.delayMs, 0), 10000), undefined, { signal: input.signal });
      while (entry.hold && !existsSync(entry.hold)) await delay(50, undefined, { signal: input.signal });
      if (typeof entry.fail === "string") throw new Error(entry.fail);
      const answer = { code: entry.code ?? "" };
      return {
        text: JSON.stringify(answer),
        structured: answer,
        model: "recorded-plan",
        provider: "fixture",
        inputTokens: 0,
      };
    }
    const schema = input.responseSchema?.schema as
      { properties?: Record<string, unknown> } | undefined;
    // A past paper's reply is the whole object, so it cannot be told apart by its first property. A subject's flashcards
    // share their first property with the other card replies, so a recording can answer them on their own.
    const key =
      input.system?.startsWith("Create distinct") && replies.quizQuestions
        ? "quizQuestions"
        : input.system?.startsWith("Read one past written exam") && replies.paper
          ? "paper"
          : input.system?.startsWith("Write flashcards for a student from the course passages") && replies.subjectCards
            ? "subjectCards"
            : (Object.keys(schema?.properties ?? {})[0] ?? "markdown");
    const context = JSON.parse(input.prompt) as {
      passages?: Array<{ id: string }>;
      sources?: Array<{ sourceId: string; section: string; segmentId?: string }>;
      previousQuestions?: string[];
      count?: number;
    };
    // A quiz is written a few questions per call: each call gets the next `count` recorded questions, after the ones
    // already written. A recording too short for that hands every call its first `count` instead.
    const listed = replies[key];
    const recorded = (Array.isArray(listed) ? listed[calls % listed.length] : listed) as
      | { questions?: unknown[] }
      | undefined;
    const previous = context.previousQuestions ?? [];
    const written = previous.length;
    const batch =
      key === "quizQuestions" &&
      context.count != null &&
      Array.isArray(recorded?.questions) &&
      recorded.questions.length > context.count
        ? context.count
        : undefined;
    // Only questions earlier calls took from the recording move it on; a quiz can start with the topic's book
    // exercises, which are not recorded.
    const generated =
      batch != null ? previous.filter((stem) => recordedStems(recorded!.questions!).some((re) => re.test(stem))).length : 0;
    const from =
      batch != null && recorded!.questions!.length >= generated + batch ? generated : 0;
    // A recorded reply may fail (`"fail": "text"`), take longer than the others (`"delayMs"`) or wait until the test
    // creates a file (`"hold": "path"`), so a test can make one of two builds that run side by side fail, or finish
    // after the other. None of these keys is part of the reply.
    const { fail, delayMs: extra, hold, ...answer } = (recorded ?? {}) as {
      fail?: string;
      delayMs?: number;
      hold?: string;
    };
    // A call the recording has no reply for fails by name: left alone, `JSON.stringify(undefined)` below throws a
    // TypeError that says nothing about which reply is missing.
    if (recorded === undefined) throw new Error(`no recorded reply for "${key}"`);
    // The reply is taken before the wait, so a call that comes in while this one waits gets the next reply.
    calls++;
    if (extra) await delay(Math.min(Math.max(extra, 0), 10000), undefined, { signal: input.signal });
    while (hold && !existsSync(hold)) await delay(50, undefined, { signal: input.signal });
    if (typeof fail === "string") throw new Error(fail);
    const reply =
      batch != null
        ? { ...recorded, questions: recorded!.questions!.slice(from, from + batch) }
        : recorded && typeof recorded === "object" && !Array.isArray(recorded)
          ? answer
          : recorded;
    // `{{question:N}}` names a recorded question's place in the whole quiz.
    const questionShift = written - from;
    const text = JSON.stringify(reply)
      .replaceAll(
        '"{{allPassages}}"',
        JSON.stringify(context.passages?.map((p) => p.id) ?? []),
      )
      .replaceAll(
        '"{{mapTitle}}"',
        JSON.stringify((context as { title?: string }).title ?? "Map"),
      )
      .replace(
        /\{\{(passage|source|section|segment|question):(\d+)\}\}/g,
        (_, kind: string, raw: string) => {
          const i = Number(raw);
          return kind === "question"
            ? String(questionShift + i)
            : kind === "passage"
              ? (context.passages?.[i]?.id ?? "missing")
              : kind === "source"
                ? (context.sources?.[i]?.sourceId ?? "missing")
                : kind === "segment"
                  ? (context.sources?.[i]?.segmentId ?? "missing")
                  : (context.sources?.[i]?.section ?? "missing");
        },
      );
    return {
      text,
      structured: JSON.parse(text),
      model: "recorded-plan",
      provider: "fixture",
      inputTokens: 0,
    };
  };
  // A recorded call is a call in progress for its job, as the engine's is, so a page shows what it is doing while it waits.
  return async (input) => {
    const call = trackCall(currentUsageScope()?.jobId);
    call.event("reasoning.delta");
    try {
      return await answer(input);
    } finally {
      call.end();
    }
  };
}
