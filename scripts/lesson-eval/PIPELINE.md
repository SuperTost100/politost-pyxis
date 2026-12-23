# Lesson evaluation pipeline

These commands measure how well a text teaches a chapter: an exam written from the chapter, simulated students tested before and after reading each text, blind pairwise judging by three models, and audits with counts. The spec they follow is `/home/tost/.t3/scratch/2026-12-09-pyxis-teaching/eval/SPEC.md`.

Every command reads and writes under the study folder, called `$S` below (`/home/tost/.t3/scratch/2026-12-09-pyxis-teaching`; set `PYXIS_EVAL_DIR` to use another). Run them from the repository root with Node 26:

```sh
export PATH=$HOME/.local/node/node-v26.12.1-linux-x64/bin:$PATH
E="npx tsx scripts/lesson-eval/eval.ts"
```

## Before you run

- Cloud calls go through Pyxis's engine layer (`src/core/engine/funnel.ts`, `runTurn`) and spend the subscriptions of the CLIs this machine is signed in to. Each call is a fresh session at access `none`, so the model has no tools and no files.
- Local students run on the Ollama server at `http://127.0.0.1:11434` (`PYXIS_EVAL_OLLAMA` changes it), one call at a time. At most two cloud calls run at once.
- Every answer is cached in `$S/eval/cache/` under a hash of the model, prompts, schema, seed and attempt. A rerun pays nothing, and a step stopped halfway picks up where it stopped.
- A quota or rate-limit answer stops the step at once (exit code 3) and is added to `$S/eval/STOPPED.json`. Later runs refuse every cloud call to that provider until you delete its entry from the file. Nothing retries against a limit.

A model is written `provider:model[@effort]`: `codex:gpt-6.2-sol@high`, `claude:claude-opus-5-5@medium`, `antigravity:gemini-4-neon@high`, `ollama:qwen3:8b`. Where a command takes students, `local` means the three Ollama models (`gemma3:12b`, `qwen3:8b`, `llama3.1:8b`), and a comma-separated list mixes local and cloud students. A material argument of `all` means every material (for `exam`, `judge`) or every material with an exam (for `pretest`, `posttest`, `audit`).

## Steps

| Step      | Command                                                                                                            | Output                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Human arm | `$E arms`                                                                                                          | `$S/arms/human/<id>/reader.md`                                         |
| Exam      | `$E exam <material\|all> [--seed 1]`                                                                               | `$S/eval/exams/<id>.json`                                              |
| Pretest   | `$E pretest <material\|all> [local\|students]`                                                                     | `$S/eval/learn/<id>/<student>/pretest.s<seed>.json`                    |
| Posttest  | `$E posttest <material\|all> <local\|students> <arm,...> [--conditions full,budget,notes]` (default `full,budget`) | `$S/eval/learn/<id>/<student>/posttest.<arm>.<condition>.s<seed>.json` |
| Judge     | `$E judge <material\|all> <armA> <armB> [--judges spec,...] [--once]`                                              | `$S/eval/judge/<id>/<armA>__<armB>.json` (arm names sorted)            |
| Audit     | `$E audit <material\|all> <arm,...> [--kinds lost,errors,coverage]`                                                | `$S/eval/audit/<id>/<arm>.json`                                        |
| Report    | `$E report`                                                                                                        | `$S/eval/report.md`, `$S/eval/report.json`                             |

A full run on the arms `human`, `today`, `new` and `chatbot` (use whatever folder names exist under `$S/arms`) looks like this:

```sh
$E arms
$E exam all
$E pretest all local
$E posttest all local retest,human,today,new,chatbot
$E judge all new human && $E judge all new today && $E judge all new chatbot
$E audit all human,today,new,chatbot
$E report
```

### Human arm

`arms` copies each `materials/<id>/source.md` to `arms/human/<id>/reader.md`. The only change is that Pyxis passage labels in headings (`## p3 | Title`) lose the `p3 | `, because no other text carries them and they would show a judge which text is the source. The copy is written again when the source changes, and every step that reads the human arm refreshes it.

### Exam

The writer (`codex:gpt-6.2-sol@high`) reads only `source.md` and writes 10 to 14 objectives and 28 questions: 8 recall, 10 application, 5 transfer and 5 misconception. It puts the right option first, and the code then shuffles the options with a generator seeded by the exam seed and the question id, so the key follows its option. The verifier (`claude:claude-opus-5-5@medium`) answers every question with the chapter in front of it and no key, and rates each one `ok`, `ambiguous`, `several`, `none` or `outside`. A question is kept when the verifier's choice equals the key and the rating is `ok`. When fewer than 22 survive, the writer is asked once for replacements of the dropped types, and those are verified the same way.

An exam is written once per chapter. If you write one again, delete `eval/exams/<id>.json` and `eval/learn/<id>/` first. The step skips an exam that exists, and the saved pretest and posttest runs refer to questions by id, which a new exam reuses for other questions.

`exams/<id>.json` holds:

- `objectives`: `{id, text}` for each objective.
- `questions`: the kept questions, in the order students see them (shuffled once with the seed), each with `id` (`q01`, or `r01` for a replacement), `objective`, `type`, `stem`, `options`, `answer` (index into `options`), `why`, `support` (a quote from the source) and `round`.
- `dropped`: every question the verifier rejected, with the reason, the verifier's choice and its note.
- `malformed`: questions the writer returned in an unusable shape (not four options, an unknown objective).
- `rounds`: what each writing round asked for, wrote and kept; plus `seed`, `writer`, `verifier`, `createdAt`.

### Pretest and posttest

Students get the kept questions in batches of 7 with options lettered A to D, and answer with one sentence of reasoning and a letter, as JSON. The pretest has no text. The posttest puts the arm's `reader.md` first, under "Study this text. Then answer the questions using what it taught you.", in two conditions: `full`, the whole text, and `budget`, the text cut at 2,400 words at a paragraph end (a fenced block is never split). Local students run with seeds 1, 2 and 3 at temperature 0.7, and cloud students once with seed 1.

For a local student the step first counts every prompt's tokens on the Ollama server, then sets one `num_ctx` for the student and material: the longest prompt plus 1,792 tokens for the answer, rounded up to 2,048. Each call then checks that the server's `prompt_eval_count` equals the measured count and that the window was not filled. Ollama 0.40 refuses a prompt longer than the window instead of cutting it, and counts the whole prompt even when part of it came from its cache, so the check is exact. A batch whose answers miss a question or fail to parse is asked once more with a changed sampling seed. A question still unanswered is listed under `missing` and left out of the scores, never counted as wrong.

A third condition, `notes`, is closed book, and runs only when `--conditions` names it. With the whole text in front of them the students gain about the same from every text, so `full` cannot tell a text that teaches well from a plain one. The student first gets the arm's whole text with `prompts/student.notes.md`: study it for an exam, you will not see it again, write at most 200 words of notes in the text's language. No question is shown. The code cuts the notes at 200 words (tokens with a letter or a digit), after a sentence or a line where that keeps at least 100. The exam batches then follow with only those notes under "Your notes" (`prompts/student.notes.exam.md`). The notes are written once per student, material, arm and seed, with the same seed as the exam batches, and each run file keeps them under `notes`: `text`, `words`, `writtenWords` (before the cut) and `cut`. For a local student `num_ctx` is set by the call that holds the text, so it does not depend on what is left to run.

The arm name `retest` is a control with no text and no folder: the same questions asked again at fresh sampling seeds (seed + 100, filed under the pretest seed it pairs with), filed under `full` only. It has no text, so its gain is also the control to read the `notes` gains against. Its gain is what a second try alone brings, because at temperature 0.7 a question a seed got wrong by chance is often right on the next try. On the human arm, llama3.1:8b went from 51% to 53% overall yet showed a 45% "gain" on its failed questions, so an arm's gain means something only next to the retest gain. The paired differences between arms do not need it, since they compare the same failed questions.

Each run file holds `material`, `student`, `kind`, `arm`, `condition`, `seed`, `wordsFull` (the arm's whole text), `wordsGiven` (what the student got), `numCtx`, `answers` (`id`, `type`, `choice`, `index`, `correct`, `reason`), `missing` and `score` (the share right among the answered questions).

### Plain chatbot arm

`npx tsx scripts/lesson-eval/chatbot.ts <arm> <spec> <material>...` writes `$S/arms/<arm>/<id>/reader.md` as the answer a student gets by pasting the chapter into a general assistant and asking to be taught it: one call, no system prompt, no tools, the chapter in the prompt without its passage labels. A material that already has a `reader.md` is skipped. A `codex` model runs from a temporary `CODEX_HOME` that holds only a link to the signed-in account, because Codex otherwise adds the user's own `~/.codex/AGENTS.md` to the session. The other steps do not do this: their `codex` calls see that file.

### Judge

Three judges (`claude:claude-opus-5-5@medium`, `codex:gpt-6.2-sol@high`, `antigravity:gemini-4-neon@high`) see the two texts as "Text 1" and "Text 2", each with its word count, and judge the pair once in each order, so a pair on one material gets 6 judgments. The prompt is `prompts/judge.md`. Each judgment in the output file has `judge`, `order` (the arm in Text 1 and the arm in Text 2), `seed` and `reply`: three strengths and three weaknesses per text with a quoted line each, scores from 1 to 10 on seven criteria, the winner and the margin. A judgment that failed has `reply: null` and `error`, and a rerun asks only for the missing ones because the others come from the cache. `--once` judges only the order armA, armB, which is for testing a prompt with one call per judge; the report counts a judge with one order as a missing cell.

### Audit

- `lost`: `claude:claude-sonnet-5-5` and `codex:gpt-6.1-terra` each read the text as a first-year student and list the points where a term, symbol or step is used before it is explained, with the quoted line. The file keeps each auditor's items and its count per 1,000 words, and `both`, the first auditor's items whose quote matches one of the second auditor's. Two quotes match when one contains the other word for word (at least 12 characters), or when, after formulas and LaTeX commands are removed, both keep at least four words of three letters or more and 60% of the shorter one's words appear in the other. Without removing the formulas, two unrelated lines of a mathematical text matched on `pi`, `int` and `frac`.
- `errors`: `codex:gpt-6.2-sol@high` lists wrong statements with quote, problem and correction, comparing the text with the source. `claude:claude-opus-5-5@medium` then confirms or rejects each one. The file keeps every item with its verdict, `listedCount` and `confirmedCount`.
- `coverage`: `claude:claude-sonnet-5-5` marks each exam objective `taught`, `mentioned` or `absent` with a quote. The file keeps the rows and `taughtShare`.

### Report

`report` reads every file above and writes:

- the exams' kept, dropped and malformed counts, and the words of every text;
- for each student: the pretest score per material, the posttest score per arm and condition (`full`, `budget`, `notes`), and the gain on pretest-failed questions, overall and by question type, per material and pooled;
- the paired difference in gain between every two arms, by condition;
- per judged pair and judge: wins counting each judgment, wins counting only the pairs where a judge chose the same text in both orders (the others are ties), and mean scores per criterion;
- the audits as tables with arms as columns;
- every dropped question, every stopped call and every missing cell.

Gain for one question is the share of the seeds that got it wrong at pretest which get it right after reading. Questions no seed failed are left out. Intervals are 95% percentile bootstraps with 2,000 draws over questions, resampled within each material so a pooled interval keeps each material's weight, from a generator with seed 1. The pooled gain by question type is the exception: it resamples the pooled questions as one group, because a material often has only one or two failed questions of a type, and a stratum that small never varies, which made the interval far too narrow. A cell with no data says "missing" and is listed at the end, and no cell is filled with an estimate.

## Code

- `call.ts`: the call module, its cache, the two back ends, the stop on quota and Ollama's token counting.
- `chatbot.ts`: writes the plain chatbot arm.
- `lib.ts`: the pure parts (seeded generator, option shuffle, budget cut, notes cut, gain filter, bootstrap, order rule, quote matching), tested in `src/core/study/lessonEvalPipeline.test.ts` (`npm test -- src/core/study/lessonEvalPipeline.test.ts`).
- `eval.ts`: the steps and the command line.
- `prompts/`: every prompt the steps send, as files you can read and change. Changing a prompt changes the cache key, but a step skips every result file it already wrote. After you change a prompt, or an arm's text, delete the results that came from it before you run the step again.
