/**
 * The lesson evaluation's steps. Run with `npx tsx scripts/lesson-eval/eval.ts <step> ...`; PIPELINE.md lists the commands
 * and what each output file holds. Every step is resumable: model calls are cached (`call.ts`), and a step that finds its
 * output file complete prints it and moves on.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  EVAL,
  QuotaStop,
  S,
  call,
  isLocal,
  parseSpec,
  slug,
  windowFor,
  type CallInput,
} from "./call";
import {
  LETTERS,
  batches,
  bootstrap,
  consistentWinner,
  countWords,
  cutAtBudget,
  cutNotes,
  gainOnFailed,
  pairedDiff,
  quotesOverlap,
  rng,
  scoreByQuestion,
  shuffleOptions,
  shuffled,
  winnerArm,
  type Interval,
  type Judgment,
  type Marks,
  type Notes,
} from "./lib";

const PROMPTS = join(import.meta.dirname, "prompts");

export const WRITER = "codex:gpt-6.2-sol@high";
export const VERIFIER = "claude:claude-opus-5-5@medium";
export const JUDGES = [
  "claude:claude-opus-5-5@medium",
  "codex:gpt-6.2-sol@high",
  "antigravity:gemini-4-neon@high",
];
export const LOST_AUDITORS = [
  "claude:claude-sonnet-5-5",
  "codex:gpt-6.1-terra",
];
export const ERROR_FINDER = "codex:gpt-6.2-sol@high";
export const ERROR_CONFIRMER = "claude:claude-opus-5-5@medium";
export const COVERAGE = "claude:claude-sonnet-5-5";
export const LOCAL_STUDENTS = [
  "ollama:gemma3:12b",
  "ollama:qwen3:8b",
  "ollama:llama3.1:8b",
];

const BUDGET_WORDS = 2400;
const NOTES_WORDS = 200;
const BATCH = 7;
const KEEP_AT_LEAST = 22;
const COUNTS = {
  recall: 8,
  application: 10,
  transfer: 5,
  misconception: 5,
} as const;
type QType = keyof typeof COUNTS;
const TYPES = Object.keys(COUNTS) as QType[];
const CONDITIONS = ["full", "budget", "notes"] as const;
type Condition = (typeof CONDITIONS)[number];
const BOOTSTRAP_DRAWS = 2000;
const BOOTSTRAP_SEED = 1;

// ---------- files ----------

function template(
  name: string,
  vars: Record<string, string | number> = {},
): string {
  const text = readFileSync(join(PROMPTS, `${name}.md`), "utf8");
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in vars)) throw new Error(`prompt ${name} needs {{${key}}}`);
    return String(vars[key]);
  });
}

const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(path, "utf8")) as T;
function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

type Meta = { id: string; title: string; language: string };
const materialDir = (id: string) => join(S, "materials", id);
const meta = (id: string): Meta =>
  readJson<Meta>(join(materialDir(id), "meta.json"));
const source = (id: string) =>
  readFileSync(join(materialDir(id), "source.md"), "utf8").trim();
const sourceSha = (id: string) =>
  createHash("sha256").update(source(id)).digest("hex");
const examPath = (id: string) => join(EVAL, "exams", `${id}.json`);
const readerPath = (arm: string, id: string) =>
  join(S, "arms", arm, id, "reader.md");
const learnDir = (id: string, student: string) =>
  join(EVAL, "learn", id, slug(student));
const languageName = (code: string) =>
  ({ it: "Italian", en: "English" })[code] ?? code;

const listDirs = (path: string) =>
  existsSync(path)
    ? readdirSync(path, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort()
    : [];
const materials = () =>
  listDirs(join(S, "materials")).filter((id) =>
    existsSync(join(materialDir(id), "source.md")),
  );
const withExam = () => materials().filter((id) => existsSync(examPath(id)));

/**
 * The `human` arm: the chapter as written. Only the passage labels of a Pyxis export (`## p3 | Title`) are taken out of
 * the headings, since no other arm would carry them and they would tell a judge which text is the source.
 */
export function humanReader(text: string): string {
  return text.replace(/^(#{1,6}\s+)p\d+\s*\|\s*/gm, "$1");
}
/** Written again whenever the source changed since the copy, since materials can still be edited. */
function ensureHuman(id: string) {
  const path = readerPath("human", id);
  const text = `${humanReader(source(id))}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}
const reader = (arm: string, id: string) => {
  if (arm === "human") ensureHuman(id);
  const path = readerPath(arm, id);
  if (!existsSync(path))
    throw new Error(`no text for arm ${arm} on ${id}: ${path}`);
  return readFileSync(path, "utf8").trim();
};

// ---------- exam ----------

const str = { type: "string" } as const;
const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const arr = (items: unknown) => ({ type: "array", items });
const QUESTION_SCHEMA = obj({
  objective: str,
  type: { type: "string", enum: TYPES },
  stem: str,
  options: arr(str),
  why: str,
  support: str,
});
const EXAM_SCHEMA = obj({
  objectives: arr(obj({ id: str, text: str })),
  questions: arr(QUESTION_SCHEMA),
});
const REPLACE_SCHEMA = obj({ questions: arr(QUESTION_SCHEMA) });
const VERDICTS = ["ok", "ambiguous", "several", "none", "outside"] as const;
const VERIFY_SCHEMA = obj({
  results: arr(
    obj({
      id: str,
      choice: { type: "string", enum: [...LETTERS] },
      verdict: { type: "string", enum: [...VERDICTS] },
      note: str,
    }),
  ),
});

type Written = {
  objective: string;
  type: QType;
  stem: string;
  options: string[];
  why: string;
  support: string;
};
export type Question = Omit<Written, "options"> & {
  id: string;
  options: string[];
  answer: number;
  round: number;
};
type Dropped = {
  question: Question;
  reason: string;
  verifierChoice: string | null;
  verdict: string | null;
  note: string;
};
export type Exam = {
  material: string;
  language: string;
  /** sha256 of source.md when the exam was written; the report flags an exam whose source changed since. */
  sourceSha: string;
  seed: number;
  writer: string;
  verifier: string;
  objectives: Array<{ id: string; text: string }>;
  questions: Question[];
  dropped: Dropped[];
  malformed: Array<{ question: unknown; reason: string }>;
  rounds: Array<{
    round: number;
    asked: Record<string, number>;
    written: number;
    kept: number;
  }>;
  createdAt: string;
};

/** Valid questions are numbered and get their options shuffled by the seeded generator; the rest come back as malformed. */
function prepare(
  written: unknown[],
  prefix: string,
  round: number,
  objectives: Set<string>,
  seed: number,
  material: string,
) {
  const good: Question[] = [];
  const malformed: Exam["malformed"] = [];
  for (const raw of written) {
    const q = raw as Written;
    const reason = !TYPES.includes(q.type)
      ? "unknown type"
      : !Array.isArray(q.options) || q.options.length !== 4
        ? `has ${Array.isArray(q.options) ? q.options.length : 0} options`
        : new Set(q.options.map((o) => o.trim())).size !== 4
          ? "repeats an option"
          : !objectives.has(q.objective)
            ? `objective ${q.objective} is not in the list`
            : null;
    if (reason) {
      malformed.push({ question: raw, reason });
      continue;
    }
    const id = `${prefix}${String(good.length + 1).padStart(2, "0")}`;
    const shuffledOptions = shuffleOptions(
      q.options,
      0,
      rng(seed, `${material}:${id}`),
    );
    good.push({
      ...q,
      id,
      options: shuffledOptions.options,
      answer: shuffledOptions.answer,
      round,
    });
  }
  return { good, malformed };
}

export const renderQuestions = (questions: readonly Question[]) =>
  questions
    .map(
      (q) =>
        `${q.id}. ${q.stem}\n${q.options.map((o, i) => `${LETTERS[i]}) ${o}`).join("\n")}`,
    )
    .join("\n\n");

async function verify(
  id: string,
  questions: Question[],
  seed: number,
  round: number,
) {
  const result = await call({
    spec: VERIFIER,
    system: template("exam.verify"),
    prompt: `<chapter>\n${source(id)}\n</chapter>\n\nQuestions:\n\n${renderQuestions(questions)}`,
    schema: VERIFY_SCHEMA,
    seed,
    label: `exam:verify:${id}:r${round}`,
  });
  const results = new Map(
    (
      (
        result.json as {
          results?: Array<{
            id: string;
            choice: string;
            verdict: string;
            note: string;
          }>;
        }
      ).results ?? []
    ).map((r) => [r.id, r]),
  );
  const kept: Question[] = [];
  const dropped: Dropped[] = [];
  for (const q of questions) {
    const r = results.get(q.id);
    if (!r) {
      dropped.push({
        question: q,
        reason: "verifier gave no answer",
        verifierChoice: null,
        verdict: null,
        note: "",
      });
      continue;
    }
    const choice = LETTERS.indexOf(r.choice as (typeof LETTERS)[number]);
    if (r.verdict !== "ok")
      dropped.push({
        question: q,
        reason: `flagged ${r.verdict}`,
        verifierChoice: r.choice,
        verdict: r.verdict,
        note: r.note,
      });
    else if (choice !== q.answer)
      dropped.push({
        question: q,
        reason: `verifier chose ${r.choice}, key is ${LETTERS[q.answer]}`,
        verifierChoice: r.choice,
        verdict: r.verdict,
        note: r.note,
      });
    else kept.push(q);
  }
  return { kept, dropped };
}

const countsText = (counts: Partial<Record<QType, number>>) => {
  const parts = TYPES.filter((t) => (counts[t] ?? 0) > 0).map(
    (t) => `${counts[t]} ${t}`,
  );
  const total = Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);
  return `${total} questions: ${parts.join(", ")}`;
};

async function exam(id: string, seed: number) {
  if (existsSync(examPath(id))) {
    const done = readJson<Exam>(examPath(id));
    console.log(
      `${id}: exam exists, ${done.questions.length} kept, ${done.dropped.length} dropped`,
    );
    return;
  }
  const m = meta(id);
  const system = template("exam.writer", {
    language: languageName(m.language),
    objectives: "10 to 14",
    counts: countsText(COUNTS),
  });
  const first = await call({
    spec: WRITER,
    system,
    prompt: `Chapter: ${m.title}\n\n${source(id)}`,
    schema: EXAM_SCHEMA,
    seed,
    label: `exam:write:${id}`,
  });
  const written = first.json as {
    objectives: Array<{ id: string; text: string }>;
    questions: unknown[];
  };
  const objectives = written.objectives;
  const objectiveIds = new Set(objectives.map((o) => o.id));
  const one = prepare(written.questions, "q", 1, objectiveIds, seed, id);
  const malformed = [...one.malformed];
  const checked = await verify(id, one.good, seed, 1);
  const kept = [...checked.kept];
  const dropped = [...checked.dropped];
  const rounds: Exam["rounds"] = [
    {
      round: 1,
      asked: { ...COUNTS },
      written: written.questions.length,
      kept: checked.kept.length,
    },
  ];
  if (kept.length < KEEP_AT_LEAST) {
    const lost = [
      ...dropped.map((d) => d.question.type),
      ...malformed.map((x) => (x.question as Written).type),
    ];
    const asked: Partial<Record<QType, number>> = {};
    for (const t of lost) if (TYPES.includes(t)) asked[t] = (asked[t] ?? 0) + 1;
    const again = await call({
      spec: WRITER,
      system,
      prompt: template("exam.replace", {
        counts: countsText(asked),
        objectives: objectives.map((o) => `${o.id}: ${o.text}`).join("\n"),
        kept: kept.map((q) => `- (${q.type}) ${q.stem}`).join("\n"),
        dropped: dropped
          .map(
            (d) =>
              `- (${d.question.type}) ${d.question.stem}\n  Problem: ${d.reason}. ${d.note}`,
          )
          .join("\n"),
        source: `Chapter: ${m.title}\n\n${source(id)}`,
      }),
      schema: REPLACE_SCHEMA,
      seed,
      label: `exam:replace:${id}`,
    });
    const extra = (again.json as { questions: unknown[] }).questions;
    const two = prepare(extra, "r", 2, objectiveIds, seed, id);
    malformed.push(...two.malformed);
    const checkedTwo = await verify(id, two.good, seed, 2);
    kept.push(...checkedTwo.kept);
    dropped.push(...checkedTwo.dropped);
    rounds.push({
      round: 2,
      asked,
      written: extra.length,
      kept: checkedTwo.kept.length,
    });
  }
  // The order questions are asked in, fixed once so batches mix the types.
  const ordered = shuffled(kept, rng(seed, `${id}:order`));
  const result: Exam = {
    material: id,
    language: m.language,
    sourceSha: sourceSha(id),
    seed,
    writer: WRITER,
    verifier: VERIFIER,
    objectives,
    questions: ordered,
    dropped,
    malformed,
    rounds,
    createdAt: new Date().toISOString(),
  };
  writeJson(examPath(id), result);
  const byType = TYPES.map(
    (t) => `${t} ${ordered.filter((q) => q.type === t).length}`,
  ).join(", ");
  console.log(
    `${id}: kept ${ordered.length} (${byType}), dropped ${dropped.length}, malformed ${malformed.length}`,
  );
}

// ---------- pretest and posttest ----------

const ANSWER_SCHEMA = obj({
  answers: arr(
    obj({
      id: str,
      reason: str,
      choice: { type: "string", enum: [...LETTERS] },
    }),
  ),
});
type Answer = {
  id: string;
  type: QType;
  choice: string | null;
  index: number | null;
  correct: boolean | null;
  reason: string;
};
export type Run = {
  material: string;
  student: string;
  kind: "pretest" | "posttest";
  arm: string | null;
  condition: Condition | null;
  seed: number;
  /** Words of the arm's whole text, and of what the student was given. */
  wordsFull: number | null;
  wordsGiven: number | null;
  numCtx: number | null;
  /** `notes` condition only: what the student wrote after reading, cut at the limit. It is all the exam batches saw. */
  notes?: Notes;
  answers: Answer[];
  missing: string[];
  score: number;
};

const seedsFor = (student: string) => (isLocal(student) ? [1, 2, 3] : [1]);
const runPath = (
  id: string,
  student: string,
  kind: string,
  arm: string | null,
  condition: string | null,
  seed: number,
) =>
  join(
    learnDir(id, student),
    kind === "pretest"
      ? `pretest.s${seed}.json`
      : `posttest.${arm}.${condition}.s${seed}.json`,
  );

type Sitting = {
  kind: "pretest" | "posttest";
  arm: string | null;
  condition: Condition | null;
  text: string | null;
  wordsFull: number | null;
};

/**
 * The first call of the `notes` condition: the student reads the whole text and writes what it will take into the exam,
 * without seeing the questions. Null when it wrote nothing in two tries.
 */
async function writeNotes(input: CallInput): Promise<Notes | null> {
  for (const attempt of [0, 1]) {
    try {
      const notes = cutNotes(
        (await call({ ...input, attempt })).text,
        NOTES_WORDS,
      );
      if (notes.words > 0) return notes;
      console.warn(`  ${input.label} attempt ${attempt}: empty notes`);
    } catch (err) {
      if (err instanceof QuotaStop) throw err;
      console.warn(
        `  ${input.label} attempt ${attempt}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

async function sit(id: string, student: string, sittings: Sitting[]) {
  const ex = readJson<Exam>(examPath(id));
  const groups = batches(ex.questions, BATCH);
  const system = template("student.system");
  type Job = { s: Sitting; seed: number; notes?: Notes; numCtx?: number };
  const promptOf = ({ s, notes }: Job, group: Question[]) => {
    const questions = renderQuestions(group);
    if (notes)
      return template("student.notes.exam", { notes: notes.text, questions });
    return s.text === null
      ? template("student.pretest", { questions })
      : template("student.posttest", { text: s.text, questions });
  };
  const todo: Job[] = sittings.flatMap((s) =>
    seedsFor(student)
      .filter(
        (seed) =>
          !existsSync(runPath(id, student, s.kind, s.arm, s.condition, seed)),
      )
      .map((seed) => ({ s, seed })),
  );
  if (!todo.length) return;
  const tokens = new Map<string, number>();
  const measure = async (prompts: string[]) => {
    const window = await windowFor(
      student,
      prompts.map((prompt) => ({ system, prompt, schema: ANSWER_SCHEMA })),
    );
    prompts.forEach((p, i) => tokens.set(p, window.counts[i]!));
    console.log(
      `  ${id} ${student}: window ${window.numCtx} tokens (longest prompt ${Math.max(...window.counts)})`,
    );
    return window.numCtx;
  };
  // One window for every prompt of this student and material that carries the text or nothing, measured on the server,
  // so the model loads once.
  const direct = todo.filter((t) => t.s.condition !== "notes");
  if (isLocal(student) && direct.length) {
    const numCtx = await measure([
      ...new Set(direct.flatMap((t) => groups.map((g) => promptOf(t, g)))),
    ]);
    for (const job of direct) job.numCtx = numCtx;
  }
  // The notes come first. Their window is set by the call that holds the arm's whole text, so it does not change with
  // what is left to run, and a rerun finds the same notes in the cache.
  for (const job of todo.filter((t) => t.s.condition === "notes")) {
    const prompt = template("student.notes", {
      language: languageName(ex.language),
      text: job.s.text!,
    });
    let local: Partial<CallInput> = {};
    if (isLocal(student)) {
      const window = await windowFor(student, [{ system: "", prompt }]);
      job.numCtx = window.numCtx;
      local = { numCtx: window.numCtx, expectTokens: window.counts[0]! };
    }
    const notes = await writeNotes({
      spec: student,
      system: "",
      prompt,
      seed: job.seed,
      label: `notes:${id}:${job.s.arm}:s${job.seed}`,
      ...local,
    });
    if (notes) job.notes = notes;
  }
  // Their exam prompts can only be counted once the notes exist. They are far shorter than the call above.
  const noted = todo.filter((t) => t.notes);
  if (isLocal(student) && noted.length)
    await measure(noted.flatMap((t) => groups.map((g) => promptOf(t, g))));
  for (const job of todo) {
    const { s, seed, notes, numCtx } = job;
    // Without notes there is nothing to sit the exam with: the run stays a missing cell.
    if (s.condition === "notes" && !notes) continue;
    const answers: Answer[] = [];
    const missing: string[] = [];
    for (const [b, group] of groups.entries()) {
      const prompt = promptOf(job, group);
      const base: CallInput = {
        spec: student,
        system,
        prompt,
        schema: ANSWER_SCHEMA,
        seed: s.arm === RETEST ? seed + RETEST_SEED_OFFSET : seed,
        label: `${s.kind}:${id}:${s.arm ?? "-"}:${s.condition ?? "-"}:s${seed}:b${b + 1}`,
        ...(numCtx ? { numCtx, expectTokens: tokens.get(prompt)! } : {}),
      };
      let got = new Map<string, { choice: string; reason: string }>();
      for (const attempt of [0, 1]) {
        try {
          const result = await call({ ...base, attempt });
          const list =
            (
              result.json as {
                answers?: Array<{ id: string; choice: string; reason: string }>;
              }
            ).answers ?? [];
          got = new Map(
            list
              .filter((a) => LETTERS.includes(a.choice as never))
              .map((a) => [a.id.trim(), a]),
          );
        } catch (err) {
          if (err instanceof QuotaStop) throw err;
          console.warn(
            `  ${base.label} attempt ${attempt}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (group.every((q) => got.has(q.id))) break;
      }
      for (const q of group) {
        const a = got.get(q.id);
        if (!a) missing.push(q.id);
        const index = a
          ? LETTERS.indexOf(a.choice as (typeof LETTERS)[number])
          : null;
        answers.push({
          id: q.id,
          type: q.type,
          choice: a?.choice ?? null,
          index,
          correct: a ? index === q.answer : null,
          reason: a?.reason ?? "",
        });
      }
    }
    const marked = answers.filter((a) => a.correct !== null);
    const run: Run = {
      material: id,
      student,
      kind: s.kind,
      arm: s.arm,
      condition: s.condition,
      seed,
      wordsFull: s.wordsFull,
      wordsGiven: notes?.words ?? (s.text === null ? null : countWords(s.text)),
      numCtx: numCtx ?? null,
      ...(notes ? { notes } : {}),
      answers,
      missing,
      score:
        marked.filter((a) => a.correct).length / Math.max(1, marked.length),
    };
    writeJson(runPath(id, student, s.kind, s.arm, s.condition, seed), run);
    console.log(
      `  ${id} ${student} ${s.kind}${s.arm ? ` ${s.arm}/${s.condition}` : ""} seed ${seed}: ${(run.score * 100).toFixed(0)}%${missing.length ? `, ${missing.length} unanswered` : ""}`,
    );
  }
}

const pretest = (id: string, student: string) =>
  sit(id, student, [
    {
      kind: "pretest",
      arm: null,
      condition: null,
      text: null,
      wordsFull: null,
    },
  ]);

/**
 * The control arm: the same questions again with no text, at fresh sampling seeds (seed + 100) paired with the pretest
 * seeds. Its "gain" is what a second try alone brings to questions failed by chance, the baseline every arm's gain sits on.
 */
export const RETEST = "retest";
const RETEST_SEED_OFFSET = 100;

async function posttest(
  id: string,
  student: string,
  arm: string,
  conditions: readonly Condition[],
) {
  if (arm === RETEST)
    return sit(id, student, [
      { kind: "posttest", arm, condition: "full", text: null, wordsFull: null },
    ]);
  const full = reader(arm, id);
  const wordsFull = countWords(full);
  const sittings: Sitting[] = conditions.map((condition) => ({
    kind: "posttest",
    arm,
    condition,
    // `notes` also starts from the whole text: the student writes its notes from it (see `sit`).
    text: condition === "budget" ? cutAtBudget(full, BUDGET_WORDS).text : full,
    wordsFull,
  }));
  await sit(id, student, sittings);
}

// ---------- judge ----------

const SCORE_KEYS = [
  "correctness",
  "clarity",
  "intuition",
  "practice",
  "completeness",
  "structure",
  "time",
] as const;
const POINT = obj({ point: str, quote: str });
const SIDE = obj({ strengths: arr(POINT), weaknesses: arr(POINT) });
const SCORES = obj(
  Object.fromEntries(SCORE_KEYS.map((k) => [k, { type: "integer" }])),
);
const JUDGE_SCHEMA = obj({
  text1: SIDE,
  text2: SIDE,
  scores: obj({ text1: SCORES, text2: SCORES }),
  winner: { type: "string", enum: ["1", "2"] },
  margin: { type: "string", enum: ["slight", "clear", "decisive"] },
});
type JudgeReply = {
  text1: unknown;
  text2: unknown;
  scores: { text1: Record<string, number>; text2: Record<string, number> };
  winner: "1" | "2";
  margin: string;
};
type JudgeRecord = {
  judge: string;
  order: [string, string];
  seed: number;
  reply: JudgeReply | null;
  error?: string;
};
const asJudgment = (r: JudgeRecord): Judgment => ({
  order: r.order,
  winner: r.reply!.winner === "1" ? 1 : 2,
});
const pairKey = (a: string, b: string) => [a, b].sort().join("__");
const judgePath = (id: string, a: string, b: string) =>
  join(EVAL, "judge", id, `${pairKey(a, b)}.json`);

/** `once`: only the order armA, armB, for a test call; a real run judges both orders. */
async function judge(
  id: string,
  armA: string,
  armB: string,
  judges: string[],
  once = false,
) {
  if (armA === armB) throw new Error("judge needs two different arms");
  const texts = { [armA]: reader(armA, id), [armB]: reader(armB, id) };
  const system = template("judge");
  const jobs = judges.flatMap((j) =>
    (
      [
        [armA, armB],
        [armB, armA],
      ] as Array<[string, string]>
    )
      .slice(0, once ? 1 : 2)
      .map((order) => async (): Promise<JudgeRecord> => {
        const [one, two] = order;
        try {
          const result = await call({
            spec: j,
            system,
            prompt: template("judge.prompt", {
              title: meta(id).title,
              words1: countWords(texts[one]!),
              words2: countWords(texts[two]!),
              text1: texts[one]!,
              text2: texts[two]!,
            }),
            schema: JUDGE_SCHEMA,
            seed: 1,
            label: `judge:${id}:${slug(j)}:${one === armA ? "AB" : "BA"}`,
          });
          return { judge: j, order, seed: 1, reply: result.json as JudgeReply };
        } catch (err) {
          if (err instanceof QuotaStop) throw err;
          return {
            judge: j,
            order,
            seed: 1,
            reply: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
  );
  const records = await Promise.all(jobs.map((job) => job()));
  const path = judgePath(id, armA, armB);
  const earlier = existsSync(path)
    ? readJson<{ judgments: JudgeRecord[] }>(path).judgments
    : [];
  const merged = [
    ...earlier.filter(
      (r) =>
        r.reply &&
        !records.some(
          (n) => n.judge === r.judge && n.order.join() === r.order.join(),
        ),
    ),
    ...records,
  ];
  writeJson(path, {
    material: id,
    arms: [armA, armB].sort(),
    judgments: merged,
  });
  for (const r of records)
    console.log(
      `  judge ${id} ${r.judge} [${r.order.join(" | ")}]: ${r.reply ? `Text ${r.reply.winner} (${winnerArm({ order: r.order, winner: Number(r.reply.winner) as 1 | 2 })}), ${r.reply.margin}` : r.error}`,
    );
}

// ---------- audit ----------

const LOST_SCHEMA = obj({
  items: arr(obj({ quote: str, item: str, problem: str })),
});
const ERRORS_SCHEMA = obj({
  items: arr(obj({ quote: str, problem: str, correction: str })),
});
const CONFIRM_SCHEMA = obj({
  results: arr(obj({ id: str, confirmed: { type: "boolean" }, note: str })),
});
const COVERAGE_SCHEMA = obj({
  results: arr(
    obj({
      id: str,
      status: { type: "string", enum: ["taught", "mentioned", "absent"] },
      quote: str,
    }),
  ),
});
const AUDIT_KINDS = ["lost", "errors", "coverage"] as const;
const auditPath = (id: string, arm: string) =>
  join(EVAL, "audit", id, `${arm}.json`);
type LostItem = { quote: string; item: string; problem: string };
type AuditFile = {
  material: string;
  arm: string;
  words: number;
  lost?: {
    auditors: Record<string, { items: LostItem[]; per1000: number }>;
    both: LostItem[];
    bothCount: number;
  };
  errors?: {
    listedCount: number;
    confirmedCount: number;
    unanswered: number;
    found: unknown[];
  };
  coverage?: { taughtShare: number; unanswered: number; rows: unknown[] };
};

async function audit(id: string, arm: string, kinds: readonly string[]) {
  const text = reader(arm, id);
  const words = countWords(text);
  const chapter = `<source>\n${source(id)}\n</source>\n\n`;
  const path = auditPath(id, arm);
  const out: AuditFile = {
    ...(existsSync(path) ? readJson<AuditFile>(path) : {}),
    material: id,
    arm,
    words,
  };
  const ask = (
    spec: string,
    sys: string,
    src: string,
    extra: string,
    schema: Record<string, unknown>,
    label: string,
  ) =>
    call({
      spec,
      system: template(sys),
      prompt: template("audit.prompt", { source: src, text, extra }),
      schema,
      seed: 1,
      label: `audit:${label}:${id}:${arm}`,
    });

  if (kinds.includes("lost")) {
    const auditors: Record<string, { items: LostItem[]; per1000: number }> = {};
    for (const spec of LOST_AUDITORS) {
      const items = (
        (
          await ask(
            spec,
            "audit.lost",
            "",
            "",
            LOST_SCHEMA,
            `lost:${slug(spec)}`,
          )
        ).json as { items: LostItem[] }
      ).items;
      auditors[spec] = { items, per1000: (items.length / words) * 1000 };
    }
    const [a, b] = LOST_AUDITORS.map((s) => auditors[s]!.items);
    const both = a!.filter((x) =>
      b!.some((y) => quotesOverlap(x.quote, y.quote)),
    );
    out.lost = { auditors, both, bothCount: both.length };
    console.log(
      `  lost ${id}/${arm}: ${LOST_AUDITORS.map((s) => `${s} ${auditors[s]!.items.length}`).join(", ")}, both ${both.length}`,
    );
  }
  if (kinds.includes("errors")) {
    const found = (
      (
        await ask(
          ERROR_FINDER,
          "audit.errors",
          chapter,
          "",
          ERRORS_SCHEMA,
          "errors",
        )
      ).json as {
        items: Array<{ quote: string; problem: string; correction: string }>;
      }
    ).items;
    const listed = found.map((e, i) => ({ id: `e${i + 1}`, ...e }));
    let confirmed: Array<
      (typeof listed)[number] & { confirmed: boolean | null; note: string }
    > = [];
    if (listed.length) {
      const extra = `\nPossible errors:\n${listed.map((e) => `${e.id}. Quote: "${e.quote}"\n   Problem: ${e.problem}\n   Correction: ${e.correction}`).join("\n")}\n`;
      const verdicts = (
        (
          await ask(
            ERROR_CONFIRMER,
            "audit.confirm",
            chapter,
            extra,
            CONFIRM_SCHEMA,
            "confirm",
          )
        ).json as {
          results: Array<{ id: string; confirmed: boolean; note: string }>;
        }
      ).results;
      const byId = new Map(verdicts.map((v) => [v.id, v]));
      confirmed = listed.map((e) => ({
        ...e,
        confirmed: byId.get(e.id)?.confirmed ?? null,
        note: byId.get(e.id)?.note ?? "",
      }));
    }
    out.errors = {
      found: confirmed,
      listedCount: listed.length,
      confirmedCount: confirmed.filter((e) => e.confirmed).length,
      unanswered: confirmed.filter((e) => e.confirmed === null).length,
    };
    console.log(
      `  errors ${id}/${arm}: listed ${listed.length}, confirmed ${confirmed.filter((e) => e.confirmed).length}`,
    );
  }
  if (kinds.includes("coverage")) {
    const ex = readJson<Exam>(examPath(id));
    const extra = `\nObjectives:\n${ex.objectives.map((o) => `${o.id}: ${o.text}`).join("\n")}\n`;
    const results = (
      (
        await ask(
          COVERAGE,
          "audit.coverage",
          "",
          extra,
          COVERAGE_SCHEMA,
          "coverage",
        )
      ).json as {
        results: Array<{ id: string; status: string; quote: string }>;
      }
    ).results;
    const byId = new Map(results.map((r) => [r.id, r]));
    const rows = ex.objectives.map((o) => ({
      id: o.id,
      objective: o.text,
      status: byId.get(o.id)?.status ?? null,
      quote: byId.get(o.id)?.quote ?? "",
    }));
    out.coverage = {
      rows,
      taughtShare:
        rows.filter((r) => r.status === "taught").length / rows.length,
      unanswered: rows.filter((r) => r.status === null).length,
    };
    console.log(
      `  coverage ${id}/${arm}: taught ${rows.filter((r) => r.status === "taught").length} of ${rows.length}`,
    );
  }
  writeJson(path, out);
}

// ---------- report ----------

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
const fmt = (i: Interval | null | undefined) =>
  i ? `${pct(i.mean)} [${pct(i.lo)}, ${pct(i.hi)}] n=${i.n}` : "missing";
const fmtDiff = (i: Interval | null | undefined) =>
  i
    ? `${i.mean >= 0 ? "+" : ""}${(i.mean * 100).toFixed(0)} [${(i.lo * 100).toFixed(0)}, ${(i.hi * 100).toFixed(0)}] n=${i.n}`
    : "missing";
const table = (head: string[], rows: string[][]) =>
  [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => " --- ").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");

function loadRuns(): Run[] {
  const out: Run[] = [];
  for (const id of listDirs(join(EVAL, "learn")))
    for (const st of listDirs(join(EVAL, "learn", id)))
      for (const f of readdirSync(join(EVAL, "learn", id, st)).filter((f) =>
        f.endsWith(".json"),
      ))
        out.push(readJson<Run>(join(EVAL, "learn", id, st, f)));
  return out;
}

const marksOf = (runs: Run[]): Map<number, Marks> =>
  new Map(
    runs.map((r) => [
      r.seed,
      new Map(
        r.answers
          .filter((a) => a.correct !== null)
          .map((a) => [a.id, a.correct!]),
      ),
    ]),
  );

function report() {
  const draw = (label: string) => rng(BOOTSTRAP_SEED, label);
  const exams = new Map(
    withExam().map((id) => [id, readJson<Exam>(examPath(id))]),
  );
  const runs = loadRuns();
  const arms = [
    ...listDirs(join(S, "arms")),
    ...(runs.some((r) => r.arm === RETEST) ? [RETEST] : []),
  ];
  const textArms = arms.filter((a) => a !== RETEST);
  const students = [...new Set(runs.map((r) => r.student))].sort();
  const missing: string[] = [];
  const md: string[] = [
    "# Lesson evaluation report",
    "",
    `Generated ${new Date().toISOString()}. Bootstrap: ${BOOTSTRAP_DRAWS} draws over questions within each material, seed ${BOOTSTRAP_SEED}. Cells with no data say "missing"; none is estimated.`,
    "",
  ];
  const json: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    bootstrap: { draws: BOOTSTRAP_DRAWS, seed: BOOTSTRAP_SEED },
    arms,
    students,
  };

  // Exams
  md.push(
    "## Exams",
    "",
    table(
      ["material", "kept", ...TYPES, "dropped", "malformed"],
      [...exams].map(([id, e]) => [
        id,
        String(e.questions.length),
        ...TYPES.map((t) =>
          String(e.questions.filter((q) => q.type === t).length),
        ),
        String(e.dropped.length),
        String(e.malformed.length),
      ]),
    ),
    "",
  );
  json["exams"] = Object.fromEntries(
    [...exams].map(([id, e]) => [
      id,
      {
        kept: e.questions.length,
        dropped: e.dropped.length,
        malformed: e.malformed.length,
      },
    ]),
  );
  for (const id of materials()) if (!exams.has(id)) missing.push(`exam ${id}`);
  for (const [id, e] of exams)
    if (e.sourceSha !== sourceSha(id))
      missing.push(
        `exam ${id} was written from an older source.md: rewrite it`,
      );

  // Words per arm
  const words: Record<string, Record<string, number | null>> = {};
  for (const id of materials()) {
    words[id] = {};
    for (const arm of textArms)
      words[id]![arm] = existsSync(readerPath(arm, id))
        ? countWords(readFileSync(readerPath(arm, id), "utf8"))
        : null;
  }
  json["words"] = words;
  md.push(
    "## Words per text",
    "",
    table(
      ["material", ...textArms],
      materials().map((id) => [
        id,
        ...textArms.map((a) =>
          words[id]![a] === null ? "missing" : String(words[id]![a]),
        ),
      ]),
    ),
    "",
  );

  // Learning
  const learning: Record<string, unknown> = {};
  md.push(
    "## Learning test",
    "",
    "Gain = share of the questions a seed got wrong before reading that the same seed gets right after reading.",
    "",
  );
  for (const student of students) {
    const sr = runs.filter((r) => r.student === student);
    const per: Record<string, unknown> = {};
    const preRows: string[][] = [];
    const preGroups: number[][] = [];
    const cells = new Map<
      string,
      Map<string, { score: Map<string, number>; gain: Map<string, number> }>
    >(); // arm|cond -> material -> values
    for (const [id, ex] of exams) {
      const qids = ex.questions.map((q) => q.id);
      const pre = sr.filter((r) => r.material === id && r.kind === "pretest");
      if (!pre.length) {
        missing.push(`pretest ${id} ${student}`);
        continue;
      }
      const preScore = scoreByQuestion(marksOf(pre), qids);
      preGroups.push([...preScore.values()]);
      const preI = bootstrap(
        [[...preScore.values()]],
        BOOTSTRAP_DRAWS,
        draw(`pre:${student}:${id}`),
      );
      preRows.push([id, fmt(preI), String(pre.length)]);
      const m: Record<string, unknown> = {
        pretest: preI,
        seeds: pre.map((r) => r.seed),
      };
      for (const arm of arms)
        for (const cond of CONDITIONS) {
          if (arm === RETEST && cond !== "full") continue;
          const post = sr.filter(
            (r) =>
              r.material === id &&
              r.kind === "posttest" &&
              r.arm === arm &&
              r.condition === cond,
          );
          if (!post.length) {
            missing.push(`posttest ${id} ${student} ${arm}/${cond}`);
            continue;
          }
          const score = scoreByQuestion(marksOf(post), qids);
          const gain = gainOnFailed(marksOf(pre), marksOf(post), qids);
          const key = `${arm}|${cond}`;
          if (!cells.has(key)) cells.set(key, new Map());
          cells.get(key)!.set(id, { score, gain });
          const byType = Object.fromEntries(
            TYPES.map((t) => [
              t,
              bootstrap(
                [
                  [...gain]
                    .filter(
                      ([q]) => ex.questions.find((x) => x.id === q)?.type === t,
                    )
                    .map(([, v]) => v),
                ],
                BOOTSTRAP_DRAWS,
                draw(`gt:${student}:${id}:${key}:${t}`),
              ),
            ]),
          );
          m[key] = {
            posttest: bootstrap(
              [[...score.values()]],
              BOOTSTRAP_DRAWS,
              draw(`post:${student}:${id}:${key}`),
            ),
            gain: bootstrap(
              [[...gain.values()]],
              BOOTSTRAP_DRAWS,
              draw(`gain:${student}:${id}:${key}`),
            ),
            gainByType: byType,
            wordsGiven: post[0]!.wordsGiven,
            wordsFull: post[0]!.wordsFull,
          };
        }
      per[id] = m;
    }
    const pooledPre = bootstrap(
      preGroups,
      BOOTSTRAP_DRAWS,
      draw(`pre:${student}:pooled`),
    );
    md.push(
      `### ${student}`,
      "",
      "Pretest (no text):",
      "",
      table(
        ["material", "score", "seeds"],
        [...preRows, ["pooled", fmt(pooledPre), ""]],
      ),
      "",
    );
    for (const cond of CONDITIONS) {
      const given =
        cond === "notes" ? "own notes only (closed book)" : `${cond} text`;
      const ids = [...exams.keys()];
      const head = ["material", ...arms];
      const postRows = ids.map((id) => [
        id,
        ...arms.map((a) =>
          fmt(
            (per[id] as Record<string, { posttest: Interval }> | undefined)?.[
              `${a}|${cond}`
            ]?.posttest,
          ),
        ),
      ]);
      const gainRows = ids.map((id) => [
        id,
        ...arms.map((a) =>
          fmt(
            (per[id] as Record<string, { gain: Interval }> | undefined)?.[
              `${a}|${cond}`
            ]?.gain,
          ),
        ),
      ]);
      const pooled = (kind: "score" | "gain") =>
        arms.map((a) => {
          const byMat = cells.get(`${a}|${cond}`);
          return byMat
            ? bootstrap(
                [...byMat.values()].map((v) => [...v[kind].values()]),
                BOOTSTRAP_DRAWS,
                draw(`${kind}:${student}:${a}:${cond}:pooled`),
              )
            : null;
        });
      postRows.push(["pooled", ...pooled("score").map(fmt)]);
      gainRows.push(["pooled", ...pooled("gain").map(fmt)]);
      const typeRows = TYPES.map((t) => [
        t,
        ...arms.map((a) => {
          const byMat = cells.get(`${a}|${cond}`);
          if (!byMat) return "missing";
          const groups = [...byMat].map(([id, v]) =>
            [...v.gain]
              .filter(
                ([q]) =>
                  exams.get(id)!.questions.find((x) => x.id === q)?.type === t,
              )
              .map(([, x]) => x),
          );
          // One pool, not one stratum per material: a material often has one or two failed questions of a type, and a
          // stratum that small never varies, which made the interval far too narrow.
          return fmt(
            bootstrap(
              [groups.flat()],
              BOOTSTRAP_DRAWS,
              draw(`gt:${student}:${a}:${cond}:${t}:pooled`),
            ),
          );
        }),
      ]);
      md.push(
        `Posttest score, ${given}:`,
        "",
        table(head, postRows),
        "",
        `Gain on pretest-failed questions, ${given}:`,
        "",
        table(head, gainRows),
        "",
        `Gain by question type, ${given}, pooled over materials (resampling the pooled questions, since a material has few of each type):`,
        "",
        table(["type", ...arms], typeRows),
        "",
      );
      // Paired differences between arms on the gain, same questions, same seeds.
      const diffRows: string[][] = [];
      for (let i = 0; i < arms.length; i += 1)
        for (let j = i + 1; j < arms.length; j += 1) {
          const a = cells.get(`${arms[i]}|${cond}`);
          const b = cells.get(`${arms[j]}|${cond}`);
          if (!a || !b) continue;
          const groups = [...a.keys()]
            .filter((id) => b.has(id))
            .map((id) => pairedDiff(a.get(id)!.gain, b.get(id)!.gain));
          diffRows.push([
            `${arms[i]} − ${arms[j]}`,
            fmtDiff(
              bootstrap(
                groups,
                BOOTSTRAP_DRAWS,
                draw(`diff:${student}:${arms[i]}:${arms[j]}:${cond}`),
              ),
            ),
          ]);
        }
      if (diffRows.length)
        md.push(
          `Paired difference in gain (points), ${given}, pooled:`,
          "",
          table(["arms", "difference"], diffRows),
          "",
        );
    }
    learning[student] = { pooledPretest: pooledPre, materials: per };
  }
  json["learning"] = learning;

  // Judges
  const judgeOut: Record<string, unknown> = {};
  const judgeFiles = listDirs(join(EVAL, "judge")).flatMap((id) =>
    readdirSync(join(EVAL, "judge", id))
      .filter((f) => f.endsWith(".json"))
      .map((f) =>
        readJson<{
          material: string;
          arms: [string, string];
          judgments: JudgeRecord[];
        }>(join(EVAL, "judge", id, f)),
      ),
  );
  const pairs = [...new Set(judgeFiles.map((f) => f.arms.join("__")))];
  if (pairs.length) md.push("## Blind pairwise judging", "");
  for (const pair of pairs) {
    const [a, b] = pair.split("__") as [string, string];
    const files = judgeFiles.filter((f) => f.arms.join("__") === pair);
    const rows: string[][] = [];
    const scoreRows: string[][] = [];
    // Every expected judge is counted, so one that never answered shows up as a missing cell.
    const tally = (list: JudgeRecord[], judges: string[]) => {
      const raw: Record<string, number> = { [a]: 0, [b]: 0 };
      const consistent: Record<string, number> = { [a]: 0, [b]: 0, tie: 0 };
      for (const f of files)
        for (const j of judges) {
          const mine = f.judgments
            .filter((r) => r.judge === j && r.reply && list.includes(r))
            .map(asJudgment);
          for (const r of mine) raw[winnerArm(r)]! += 1;
          if (mine.length === 2)
            consistent[consistentWinner(mine[0]!, mine[1]!)]! += 1;
          else
            missing.push(
              `judge ${f.material} ${pair} ${j}: ${mine.length} of 2 orders`,
            );
        }
      return { raw, consistent };
    };
    const all = files.flatMap((f) => f.judgments);
    const judges = [...new Set([...JUDGES, ...all.map((r) => r.judge)])];
    for (const j of [...judges, "all"]) {
      const list = j === "all" ? all : all.filter((r) => r.judge === j);
      const t = tally(list, j === "all" ? judges : [j]);
      rows.push([
        j,
        `${t.raw[a]}–${t.raw[b]}`,
        `${t.consistent[a]}–${t.consistent[b]}, ${t.consistent["tie"]} tie`,
      ]);
      for (const k of SCORE_KEYS) {
        const avg = (arm: string) => {
          const xs = list
            .filter((r) => r.reply)
            .map(
              (r) =>
                r.reply!.scores[r.order[0] === arm ? "text1" : "text2"]![k]!,
            )
            .filter((x) => typeof x === "number");
          return xs.length
            ? (xs.reduce((p, q) => p + q, 0) / xs.length).toFixed(1)
            : "missing";
        };
        if (j !== "all") scoreRows.push([j, k, avg(a), avg(b)]);
      }
      if (j !== "all") judgeOut[`${pair}|${j}`] = t;
    }
    md.push(
      `### ${a} vs ${b} (${files.length} materials)`,
      "",
      table(
        ["judge", `wins ${a}–${b} (each order)`, `consistent wins ${a}–${b}`],
        rows,
      ),
      "",
      table(["judge", "criterion", a, b], scoreRows),
      "",
    );
  }
  json["judge"] = judgeOut;

  // Audits
  const audits = listDirs(join(EVAL, "audit")).flatMap((id) =>
    readdirSync(join(EVAL, "audit", id))
      .filter((f) => f.endsWith(".json"))
      .map((f) => readJson<AuditFile>(join(EVAL, "audit", id, f))),
  );
  if (audits.length) {
    const cell = (
      id: string,
      arm: string,
      pick: (x: AuditFile) => string | null,
    ) => {
      const x = audits.find((r) => r.material === id && r.arm === arm);
      const v = x ? pick(x) : null;
      if (v === null) missing.push(`audit ${id} ${arm}`);
      return v ?? "missing";
    };
    const ids = materials();
    md.push("## Audits", "");
    for (const spec of LOST_AUDITORS)
      md.push(
        `Lost points per 1,000 words (${spec}):`,
        "",
        table(
          ["material", ...arms],
          ids.map((id) => [
            id,
            ...arms.map((a) =>
              cell(
                id,
                a,
                (x) => x.lost?.auditors[spec]?.per1000.toFixed(1) ?? null,
              ),
            ),
          ]),
        ),
        "",
      );
    md.push(
      "Lost points both auditors found:",
      "",
      table(
        ["material", ...arms],
        ids.map((id) => [
          id,
          ...arms.map((a) =>
            cell(id, a, (x) => (x.lost ? String(x.lost.bothCount) : null)),
          ),
        ]),
      ),
      "",
    );
    md.push(
      "Confirmed errors (listed):",
      "",
      table(
        ["material", ...arms],
        ids.map((id) => [
          id,
          ...arms.map((a) =>
            cell(id, a, (x) =>
              x.errors
                ? `${x.errors.confirmedCount} (${x.errors.listedCount})`
                : null,
            ),
          ),
        ]),
      ),
      "",
    );
    md.push(
      "Objectives taught:",
      "",
      table(
        ["material", ...arms],
        ids.map((id) => [
          id,
          ...arms.map((a) =>
            cell(id, a, (x) =>
              x.coverage ? pct(x.coverage.taughtShare) : null,
            ),
          ),
        ]),
      ),
      "",
    );
  }
  json["audits"] = audits;

  // Dropped, stopped, missing
  md.push("## Dropped questions", "");
  for (const [id, e] of exams) {
    for (const d of e.dropped)
      md.push(
        `- ${id} ${d.question.id} (${d.question.type}): ${d.reason}${d.note ? `. ${d.note}` : ""}`,
      );
    for (const x of e.malformed) md.push(`- ${id} malformed: ${x.reason}`);
  }
  const stopped = existsSync(join(EVAL, "STOPPED.json"))
    ? readJson<unknown[]>(join(EVAL, "STOPPED.json"))
    : [];
  md.push(
    "",
    "## Stopped calls",
    "",
    stopped.length
      ? "```json\n" + JSON.stringify(stopped, null, 2) + "\n```"
      : "None.",
    "",
    "## Missing cells",
    "",
    ...(missing.length
      ? [...new Set(missing)].map((m) => `- ${m}`)
      : ["None."]),
    "",
  );
  json["stopped"] = stopped;
  json["missing"] = [...new Set(missing)];
  writeJson(join(EVAL, "report.json"), json);
  writeFileSync(join(EVAL, "report.md"), md.join("\n"));
  console.log(
    `wrote ${join(EVAL, "report.md")} (${[...new Set(missing)].length} missing cells)`,
  );
}

// ---------- command line ----------

const listArg = (text: string | undefined, all: () => string[]) =>
  !text || text === "all" ? all() : text.split(",");
const studentsArg = (text: string | undefined) =>
  !text || text === "local"
    ? LOCAL_STUDENTS
    : text.split(",").flatMap((s) => (s === "local" ? LOCAL_STUDENTS : [s]));
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
}

const USAGE = `usage: tsx scripts/lesson-eval/eval.ts <step> ...
  arms                                         create arms/human/<id>/reader.md for every material
  exam <material|all> [--seed 1]
  pretest <material|all> [students|local]
  posttest <material|all> [students|local] <arm,...> [--conditions full,budget,notes]  (default full,budget)
  judge <material|all> <armA> <armB> [--judges spec,...] [--once]
  audit <material|all> <arm,...> [--kinds lost,errors,coverage]
  report
A student or model is provider:model[@effort], for example ollama:qwen3:8b or claude:claude-sonnet-5-5.`;

async function main() {
  const args = process.argv.slice(2);
  const step = args.shift();
  try {
    switch (step) {
      case "arms":
        for (const id of materials()) ensureHuman(id);
        console.log(`human arm ready for ${materials().join(", ")}`);
        break;
      case "exam": {
        const seed = Number(flag(args, "seed") ?? 1);
        for (const id of listArg(args[0], materials)) await exam(id, seed);
        break;
      }
      case "pretest":
        for (const id of listArg(args[0], withExam))
          for (const st of studentsArg(args[1])) await pretest(id, st);
        break;
      case "posttest": {
        const conditions = (flag(args, "conditions") ?? "full,budget").split(
          ",",
        ) as Condition[];
        if (!args[2] || conditions.some((c) => !CONDITIONS.includes(c)))
          throw new Error(USAGE);
        for (const id of listArg(args[0], withExam))
          for (const st of studentsArg(args[1]))
            for (const arm of args[2].split(","))
              await posttest(id, st, arm, conditions);
        break;
      }
      case "judge": {
        const once = args.includes("--once");
        if (once) args.splice(args.indexOf("--once"), 1);
        const judges = flag(args, "judges")?.split(",") ?? JUDGES;
        judges.forEach(parseSpec);
        if (!args[1] || !args[2]) throw new Error(USAGE);
        for (const id of listArg(args[0], materials))
          await judge(id, args[1], args[2], judges, once);
        break;
      }
      case "audit": {
        const kinds = (flag(args, "kinds") ?? AUDIT_KINDS.join(",")).split(",");
        if (!args[1]) throw new Error(USAGE);
        for (const id of listArg(args[0], withExam))
          for (const arm of args[1].split(",")) await audit(id, arm, kinds);
        break;
      }
      case "report":
        report();
        break;
      default:
        console.log(USAGE);
        process.exitCode = step ? 2 : 0;
    }
  } catch (err) {
    if (err instanceof QuotaStop) {
      console.error(`STOPPED: ${err.message}`);
      process.exitCode = 3;
    } else throw err;
  } finally {
    // The engine layer keeps CLI processes for reuse; end them so the command exits.
    const { closeFunnel } = await import("../../src/core/engine/funnel");
    closeFunnel();
  }
}

if (process.argv[1]?.endsWith("eval.ts")) await main();
