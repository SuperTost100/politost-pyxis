/**
 * Every model call of the evaluation goes through `call`: a fresh session, text only, cached on disk by a hash of all its
 * inputs, so a rerun pays nothing. Cloud models run through Pyxis's own engine layer (`runTurn`, the signed-in CLIs) at
 * most two at a time; local models run on the Ollama server one at a time. A quota or rate-limit answer from a cloud
 * model stops the step: it is written to `eval/STOPPED.json` and no later cloud call to that provider starts until a
 * person removes the entry.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runTurn } from "../../src/core/engine/funnel";

function studyFolder(): string {
  const folder = process.env["PYXIS_EVAL_DIR"];
  if (!folder) throw new Error("Set PYXIS_EVAL_DIR to the study folder, outside the repository.");
  return folder;
}
export const S = studyFolder();
export const EVAL = join(S, "eval");
const CACHE = join(EVAL, "cache");
const STOPPED = join(EVAL, "STOPPED.json");
const OLLAMA = process.env["PYXIS_EVAL_OLLAMA"] ?? "http://127.0.0.1:11434";

export type Spec = { provider: string; model: string; effort?: string };

/** `codex:gpt-6.2-sol@high`, `claude:claude-opus-5-5@medium`, `ollama:qwen3:8b`. The provider is up to the first colon. */
export function parseSpec(text: string): Spec {
  const colon = text.indexOf(":");
  if (colon < 1) throw new Error(`model spec "${text}" needs provider:model`);
  const provider = text.slice(0, colon);
  let model = text.slice(colon + 1);
  let effort: string | undefined;
  const at = model.lastIndexOf("@");
  if (at > 0) {
    effort = model.slice(at + 1);
    model = model.slice(0, at);
  }
  if (/fable/i.test(model))
    throw new Error("Claude Fable models are not used in the evaluation");
  return { provider, model, ...(effort ? { effort } : {}) };
}

export const isLocal = (spec: string) => spec.startsWith("ollama:");
/** A spec as a folder name: `ollama_qwen3_8b`. */
export const slug = (spec: string) => spec.replace(/[^a-zA-Z0-9.-]+/g, "_");

export class QuotaStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaStop";
  }
}

type StopEntry = {
  provider: string;
  spec: string;
  label: string;
  error: string;
  at: string;
};
const readStops = (): StopEntry[] =>
  existsSync(STOPPED)
    ? (JSON.parse(readFileSync(STOPPED, "utf8")) as StopEntry[])
    : [];

/** Set once a quota answer came in this process: every cloud call after it stops at once. */
let stoppedHere: StopEntry | null = null;

const QUOTA_WORDS =
  /\b(?:quota|rate[ _-]?limit(?:ed)?|usage[ _-]limit|too many requests|resource[_ ]exhausted|429|out of credits|limit reached)\b/i;
function isQuota(err: unknown): boolean {
  if (
    err &&
    typeof err === "object" &&
    "limit" in err &&
    (err as { limit?: unknown }).limit
  )
    return true;
  return QUOTA_WORDS.test(err instanceof Error ? err.message : String(err));
}

function limiter(size: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= size)
      await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}
const cloudSlot = limiter(2);
const localSlot = limiter(1);

export type CallInput = {
  /** Model spec, see `parseSpec`. */
  spec: string;
  system: string;
  prompt: string;
  /** JSON schema of the answer. Cloud CLIs get it as their structured output; Ollama as `format`. */
  schema?: Record<string, unknown>;
  seed: number;
  /** A second try after an unusable answer: changes the cache key and, on Ollama, the sampling seed. */
  attempt?: number;
  /** Ollama's context window. Required for local calls (see `measureLocal`). */
  numCtx?: number;
  /** Ollama's measured prompt tokens (`countLocalTokens`): a call whose server count differs is refused as cut. */
  expectTokens?: number;
  /** For the log line. */
  label: string;
};

export type CallResult = {
  text: string;
  json: unknown;
  cached: boolean;
  meta: Record<string, unknown>;
};

const OUTPUT_TOKENS = 1536;

function cacheKey(input: CallInput): string {
  const { label: _label, expectTokens: _expect, ...keyed } = input;
  return createHash("sha256").update(JSON.stringify(keyed)).digest("hex");
}

function writeAtomic(path: string, text: string) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** The first JSON object in a reply: fenced or bare, with any `<think>` block removed. */
export function parseJson(text: string): unknown {
  const body = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(body)?.[1];
  const candidate = fenced ?? body;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start)
    throw new Error(`no JSON object in reply: ${body.slice(0, 200)}`);
  return JSON.parse(candidate.slice(start, end + 1));
}

export async function call(input: CallInput): Promise<CallResult> {
  const key = cacheKey(input);
  const path = join(CACHE, `${key}.json`);
  if (existsSync(path)) {
    const hit = JSON.parse(readFileSync(path, "utf8")) as Omit<
      CallResult,
      "cached"
    >;
    return { ...hit, cached: true };
  }
  mkdirSync(CACHE, { recursive: true });
  const started = Date.now();
  const result = isLocal(input.spec)
    ? await localSlot(() => local(input))
    : await cloudSlot(() => cloud(input));
  const meta = {
    ...result.meta,
    spec: input.spec,
    seed: input.seed,
    attempt: input.attempt ?? 0,
    ms: Date.now() - started,
    at: new Date().toISOString(),
  };
  const record = { text: result.text, json: result.json, meta };
  writeAtomic(path, JSON.stringify(record));
  process.stderr.write(
    `  call ${input.label} ${input.spec} ${Math.round(meta.ms / 1000)}s ${JSON.stringify(result.meta.tokens ?? "")}\n`,
  );
  return { ...record, cached: false };
}

async function cloud(input: CallInput): Promise<Omit<CallResult, "cached">> {
  const spec = parseSpec(input.spec);
  if (stoppedHere)
    throw new QuotaStop(
      `an earlier call in this run hit a limit (${stoppedHere.spec}): ${stoppedHere.error}`,
    );
  const earlier = readStops().find((s) => s.provider === spec.provider);
  if (earlier)
    throw new QuotaStop(
      `${spec.provider} stopped at ${earlier.at} (${earlier.error}); remove its entry from ${STOPPED} to go on`,
    );
  const cwd = join(EVAL, ".cwd");
  mkdirSync(cwd, { recursive: true });
  try {
    const result = await runTurn({
      selection: {
        provider: spec.provider as never,
        model: spec.model,
        ...(spec.effort ? { effort: spec.effort } : {}),
        cwd,
      },
      system: input.system,
      prompt: input.prompt,
      ...(input.schema
        ? { responseSchema: { name: "answer", schema: input.schema } }
        : {}),
      signal: AbortSignal.timeout(40 * 60_000),
    });
    const json = input.schema
      ? (result.structured ?? parseJson(result.text))
      : undefined;
    return {
      text: result.text,
      json,
      meta: {
        model: result.model,
        provider: result.provider,
        finishReason: result.finishReason,
        tokens: { in: result.inputTokens, out: result.outputTokens },
      },
    };
  } catch (err) {
    if (isQuota(err)) {
      const entry: StopEntry = {
        provider: spec.provider,
        spec: input.spec,
        label: input.label,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        at: new Date().toISOString(),
      };
      stoppedHere = entry;
      mkdirSync(EVAL, { recursive: true });
      writeAtomic(STOPPED, JSON.stringify([...readStops(), entry], null, 2));
      throw new QuotaStop(`${input.spec} hit a limit: ${entry.error}`);
    }
    throw err;
  }
}

type OllamaReply = {
  message?: { content?: string; thinking?: string };
  prompt_eval_count?: number;
  eval_count?: number;
  done_reason?: string;
  error?: string;
};

async function ollamaChat(
  model: string,
  system: string,
  prompt: string,
  options: Record<string, unknown>,
  format?: unknown,
): Promise<OllamaReply> {
  const response = await fetch(`${OLLAMA}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      stream: false,
      // Refuse a prompt longer than the window instead of dropping its start without a word.
      truncate: false,
      ...(/^qwen3/.test(model) ? { think: false } : {}),
      ...(format ? { format } : {}),
      keep_alive: "30m",
      options,
    }),
    signal: AbortSignal.timeout(20 * 60_000),
  });
  const body = (await response.json()) as OllamaReply;
  if (!response.ok || body.error)
    throw new Error(`ollama ${model}: ${response.status} ${body.error ?? ""}`);
  return body;
}

async function local(input: CallInput): Promise<Omit<CallResult, "cached">> {
  const model = input.spec.slice("ollama:".length);
  if (!input.numCtx) throw new Error("a local call needs numCtx");
  const reply = await ollamaChat(
    model,
    input.system,
    input.prompt,
    {
      num_ctx: input.numCtx,
      temperature: 0.7,
      seed: input.seed * 1000 + (input.attempt ?? 0),
      num_predict: OUTPUT_TOKENS,
    },
    input.schema,
  );
  const promptTokens = reply.prompt_eval_count ?? 0;
  const outTokens = reply.eval_count ?? 0;
  // Ollama 0.40 counts the whole prompt even when it reuses a cached prefix (that part is `prompt_eval_cached_count`),
  // and refuses a prompt longer than the window. A count other than the measured one means the prompt was not read whole.
  if (input.expectTokens !== undefined && promptTokens !== input.expectTokens)
    throw new Error(
      `ollama ${model}: ${promptTokens} prompt tokens, measured ${input.expectTokens}`,
    );
  if (promptTokens + outTokens >= input.numCtx)
    throw new Error(
      `ollama ${model}: the window of ${input.numCtx} tokens was filled`,
    );
  const text = (reply.message?.content ?? "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim();
  let json: unknown;
  if (input.schema) json = parseJson(text);
  return {
    text,
    json,
    meta: {
      model,
      numCtx: input.numCtx,
      doneReason: reply.done_reason,
      tokens: { in: promptTokens, out: outTokens },
      expectTokens: input.expectTokens,
    },
  };
}

const PROBE_CTX = 40_960;
const TOKENS_FILE = join(CACHE, "ollama-tokens.json");

/** Counts a prompt's tokens on the server itself: one call that generates a single token. Kept on disk by model and prompt. */
export async function countLocalTokens(
  spec: string,
  system: string,
  prompt: string,
  schema?: Record<string, unknown>,
): Promise<number> {
  const model = spec.slice("ollama:".length);
  const key = createHash("sha256")
    .update(JSON.stringify([model, system, prompt, schema ?? null]))
    .digest("hex");
  mkdirSync(CACHE, { recursive: true });
  const known = existsSync(TOKENS_FILE)
    ? (JSON.parse(readFileSync(TOKENS_FILE, "utf8")) as Record<string, number>)
    : {};
  if (known[key] !== undefined) return known[key]!;
  const reply = await localSlot(() =>
    ollamaChat(
      model,
      system,
      prompt,
      { num_ctx: PROBE_CTX, num_predict: 1, temperature: 0, seed: 0 },
      schema,
    ),
  );
  const count = reply.prompt_eval_count ?? 0;
  if (count === 0 || count >= PROBE_CTX - 8)
    throw new Error(
      `ollama ${model}: token count ${count} is not usable (window ${PROBE_CTX})`,
    );
  const latest = existsSync(TOKENS_FILE)
    ? (JSON.parse(readFileSync(TOKENS_FILE, "utf8")) as Record<string, number>)
    : {};
  writeAtomic(TOKENS_FILE, JSON.stringify({ ...latest, [key]: count }));
  return count;
}

/** One window for a set of prompts: the longest measured prompt plus the answer, rounded up to 2,048, so the model loads once. */
export async function windowFor(
  spec: string,
  prompts: ReadonlyArray<{
    system: string;
    prompt: string;
    schema?: Record<string, unknown>;
  }>,
): Promise<{ numCtx: number; counts: number[] }> {
  const counts: number[] = [];
  for (const p of prompts)
    counts.push(await countLocalTokens(spec, p.system, p.prompt, p.schema));
  const need = Math.max(...counts) + OUTPUT_TOKENS + 256;
  return { numCtx: Math.ceil(need / 2048) * 2048, counts };
}
