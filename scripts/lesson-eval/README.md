# Lesson evaluation

These two tools write one whole lesson from a chapter the way Pyxis does, and turn it into plain text that a person or a judging model can read without the app. They make real model calls on the signed-in tools, so they run by hand and are not part of the tests or CI.

## Material folder

Each chapter is a folder with two files:

- `source.md`: the chapter in Markdown.
- `meta.json`: `{"id": "fourier-it", "title": "Serie di Fourier e convergenza", "subject": "Analisi Matematica II", "language": "it"}`, where `language` is `it` or `en`.

## Write a lesson

```bash
PYXIS_LIVE_LESSON_EVAL=1 \
PYXIS_EVAL_MATERIAL=/path/to/materials/fourier-it \
PYXIS_EVAL_ENGINE=claude/claude-sonnet-5-5/medium \
PYXIS_EVAL_OUT=/path/to/lessons/baseline-sonnet/fourier-it \
npm test -- src/core/study/lessonEval.live.test.ts
```

`PYXIS_EVAL_ENGINE` is `provider/model/effort` and is pinned for every feature. The providers are `claude`, `codex` and `antigravity`, for example `codex/gpt-6.1-terra/medium` or `antigravity/gemini-4-hydrogen/medium`. The lesson feature ships on the middle model at `medium`. `PYXIS_EVAL_LEVEL` sets the reader's level (`simple`, `balanced` or `technical`); without it the app's default, `balanced`, applies. `PYXIS_EVAL_REVIEW=0` turns off the review of the parts after the first, to compare a lesson with and without it; without it the review runs as in the app.

The chapter is imported as a Markdown file and the whole of it becomes one topic. `planParts` makes the outline, then `writePart` writes every part in order, the recap included, in the topic's lesson session. Run one lesson at a time, because each run starts Electron's Node and a model CLI.

The output folder gets:

| File           | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lesson.md`    | The parts joined as the app exports them, each followed by its takeaway as a `pyxis-takeaway` block (the app stores the takeaway as the part's summary and shows it at the end of the part)                                                                                                                                                                                                                                                                                                      |
| `parts/NN.md`  | Each part as it is saved                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `outline.json` | The outline's origin (`model`, `fallback` or `single`) and each part's title, plan, passages, takeaway, minutes, words and figures                                                                                                                                                                                                                                                                                                                                                               |
| `prompts.json` | Every request in full: system text, the whole prompt, the follow-up a continued session gets instead, which of the two was sent, and the reply                                                                                                                                                                                                                                                                                                                                                   |
| `stats.json`   | Per call: stage, kind (`write`, `review` or `figure`), time, time to the first streamed text, tokens, model returned, whether it continued the session, and whether it was the second ask after the shape check with that check's problems. Per part: its review's defects, each with its quote, its replacement and whether code applied it, refused it because the corrected part failed the shape check, or did not find the quote. Then totals, review counts and the time to the first part |

A usage or quota limit stops the run with no retry and is recorded under `stopped` in `stats.json`.

> [!NOTE]
> Figures are offered for every kind, as in an app with its drawing packs downloaded, but nothing draws them. A stub reports a blank image, so a figure whose code would fail in the app stays in the lesson here instead of being fixed or left out.

## Make the reader view

```bash
npx tsx scripts/lesson-eval/reader-view.ts /path/to/lesson.md
```

It writes `reader.md` next to the lesson (or to a second path given) and prints the word count of the whole view and of each part. It uses the app's own parser, so options appear in the order the student sees them. A check shows its question and options, then its answer and explanation marked as shown after the student picks. A try shows its prompt, then the hint, the steps and the answer, each marked as revealed on request. Cards show the front, then the back. Examples are in full, a figure is its caption and kind, the recap is a list of questions like checks, and the takeaway closes each part. Citation marks such as `[P3]` are removed. The labels follow the lesson's language, which `--lang it|en` sets when the guess is wrong.
