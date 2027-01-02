# Engines

Model calls go through `generate()` in `src/core/engine/generate.ts`. `src/core/engine/funnel.ts` is the only adapter that imports `cli-funnel`. It runs providers with `access: "none"` and an isolated scratch working directory.

```ts
const result = await generate({
  prompt,
  system,
  selection: selectionFor(db, "lesson"),
  schema: lessonSchema,
  signal,
});
```

The result carries text, provider, model and token usage: input and output tokens, plus the input tokens the provider read from or wrote to its prompt cache (`cacheReadTokens`, `cacheWriteTokens`). Structured requests convert the Zod schema to JSON Schema, disallow unknown object properties and parse the response again with Zod. Invalid output triggers at most two repair turns. A call that is part of a conversation (a chat turn, a lesson's part, a quiz hand-in) continues its session, so its repair sends only the validation error and the invalid answer. A call outside a conversation is not kept by the tool, see below, so it cannot be continued: its repair is a call of its own with the whole prompt and the invalid answer. Final failure becomes `invalid-output`. `onDelta` streams text; `signal` cancels a turn. Supported image attachments have explicit media types and data.

### Calls that are not saved

Every call that is not part of a conversation (structured generation, repairs, checks, figure fixes, titles) asks the tool not to keep it (`persist: false`, set in `funnel.ts` when the call has no `conversation` and the provider's `capabilities.ephemeral` is true). Claude Code leaves no session file, Codex starts an ephemeral thread, and the API providers and Ollama leave the turn out of the history Pyxis keeps in core. Antigravity cannot skip saving: it has no option for it and no way to delete a conversation over ACP (`session/delete` answers "Method not found" on agy 1.5.13), and cli-funnel refuses `persist: false` there, so each such call on Antigravity is a chat in the student's Gemini history, in a folder of Pyxis's own (`workspaceName: "pyxis"`, which keeps Pyxis's chats apart from every other app's). A call that is not saved cannot be resumed, which is why a repair outside a conversation sends the whole prompt again.

`selectionFor(db, feature)` reads `feature_engines`. An unset feature uses `default`. With no `default` row it throws `engine-missing`. It also works out the reasoning effort, see below. The engine screen discovers available models and tests the selected one.

## Automatic choice

Pyxis picks the engine, model and effort for each feature itself. `planAuto()` in `src/core/engine/auto.ts` is a pure function of the ready providers and the models each one lists. It never calls a model, so it costs no usage. The tiers and weights live in `resources/model-tiers.json`, and the models each tool runs live in `resources/model-roles.json`, see [The model file](#the-model-file).

- Each feature needs a tier: `chat`, `map` and `cards` fast, `lesson`, `vision`, `grading` and `default` mid, `plan` strong. `cards` covers flashcard generation from a topic's sources (`cardsFromBook.ts`) and from selected text (`cardsFromText.ts`); lessons, quizzes and exercises stay on `lesson`. Vision only considers models that read images (`capabilities.ts`). A feature key missing from the file counts as mid.
- Each tool runs only the models of its maker: Claude Claude models, ChatGPT GPT models, Gemini Gemini models. Whatever else the account lists (Antigravity lists Claude and GPT models too) is neither chosen, offered under Advanced nor named in a tool's row. For each tier the model file names concrete ids, preferred first, and the first one the tool reports for this account is used. A tier with none of them reported steps to the neighbouring tier, and the last resort is the first model of the maker's own that the tool reports. Fable is never chosen automatically.
- Effort follows the tier, and the model file gives it per tool and tier, see [Reasoning effort](#reasoning-effort).
- A provider is ready when it is installed, signed in and not disabled. API providers count only with a stored key that the provider accepts. CLIs win. A local model the student turned on comes next, and API providers are used only when neither is ready, because they bill per token.
- With two or more ready providers each tier has a preference order (fast: Antigravity, Codex, Claude Code; mid: Claude Code, Antigravity, Codex; strong: Claude Code, Codex, Antigravity). Features then move from the busiest provider to the idlest while that narrows the gap. A feature's load is its weight times its tier cost, so frequent chat on a cheap model and rare plans on a strong model each weigh what they cost. Every ready CLI gets at least one feature.
- Once the student has put their tools in order, nothing is shared out, see [The student's order](#the-students-order).

Defaults for common mixes, as `src/core/engine/auto.test.ts` checks them against the model lists CLI Funnel 0.9 reports:

| Ready CLIs                        | Chat              | Maps              | Flashcards        | Lessons           | Default           | Photos            | Plans           | Grading           |
| --------------------------------- | ----------------- | ----------------- | ----------------- | ----------------- | ----------------- | ----------------- | --------------- | ----------------- |
| Claude Code + Codex               | GPT-6.1 Terra     | GPT-6 Luna        | GPT-6 Luna        | Claude Sonnet 5.6 | Claude Sonnet 5.6 | Claude Sonnet 5.6 | Claude Opus 5.6 | GPT-6.1 Terra     |
| Claude Code + Antigravity         | Gemini 4 Hydrogen | Gemini 4 Hydrogen | Gemini 4 Hydrogen | Claude Sonnet 5.6 | Claude Sonnet 5.6 | Claude Sonnet 5.6 | Claude Opus 5.6 | Gemini 4 Hydrogen |
| Codex + Antigravity               | Gemini 4 Hydrogen | Gemini 4 Hydrogen | Gemini 4 Hydrogen | GPT-6.1 Terra     | GPT-6.1 Terra     | GPT-6.1 Terra     | GPT-6.2 Sol     | Gemini 4 Hydrogen |
| Claude Code + Codex + Antigravity | Gemini 4 Hydrogen | Gemini 4 Hydrogen | Gemini 4 Hydrogen | GPT-6.1 Terra     | Claude Sonnet 5.6 | Claude Sonnet 5.6 | GPT-6.2 Sol     | Claude Sonnet 5.6 |

### The student's order

Settings, AI tools lists the tools the student is signed in to, and the student can put them in order: by dragging a row, with the keyboard on its grip, or from the row's menu. The order is the `engines.order` row of the `settings` table (`readOrder()` in `src/core/engine/choice.ts`), a list of CLI provider ids, first to last. `engines.choice` returns it beside `allowed`, and `engines.reorder` saves it; `null` gives the order up.

The list of tools follows a sign-in or sign-out made outside Pyxis while the page is open (`useEngineSetup()`): the window reads `engines.overview` again when it regains focus, on every `engine.auto`, and every 15 seconds while the screen is visible (`OVERVIEW_REFRESH_MS`). Core sends no broadcast for a change nobody asked it to look at, and a read that overlaps the change can answer with the older state (one scan runs at a time, so a call that arrives during it shares its result), so a page that read only once could keep a stale list for good.

- Without an order (`null`, the state of every workspace until the student moves a tool), `planAuto()` shares the work as described above.
- With one, `planAuto(ready, features, order)` gives every feature to the first tool of the list that is ready and can do it. A feature the first tool cannot do goes to the next one: photos skip Gemini, which reads no pictures. A ready tool the list does not name, such as one connected since, comes after the listed ones. The model and the effort still follow the feature's tier.
- The list names subscription CLIs only. The local model and the API keys keep their place after them, and a pool with no listed tool in it (only API keys, say) is planned as if there were no list.
- A tool the student turned off (`engines.allowed`, "Don't use" in the tool's menu) is never planned and never answers instead of another, wherever it is in the list.
- A task pinned to a model in Advanced stays where it is. The page says how many tasks are pinned, because the order alone no longer explains where they go.

An automatic row in `feature_engines` carries `"auto": true` in its JSON. A row without it is pinned. `engines.setFeature` pins, and `engines.autoConfigure` with `reset` returns features to automatic. Only automatic rows are rewritten. When no engine is ready they are removed, which brings back `engine-missing`. If every ready engine fails to list models, the current rows stay.

CLI Funnel has no sign-out for Antigravity, so `engines.overview` reports `capabilities.signOut` false for it, the engine screen explains how to sign out in the program itself, and `engines.logout` refuses it with `engines.signOutUnsupported`.

`engines.autoConfigure` (`{ reset?, features? }` returning `{ ready, features }`) recomputes on demand. Core also runs it at startup, after sign-in, sign-out, update and removal, when a key is added or removed, when the student changes the order or turns a tool off, and when `engines.overview` sees a changed engine set (at most every 30 seconds). `selectionFor` drops the `auto` flag, so callers see the same shape as before.

Feature keys are `default`, `chat`, `plan`, `lesson`, `grading`, `map`, `vision`, `cards` and `solve`. `solve` ("Esercizi difficili") is the model a chat hands a hard exercise to (`ask_stronger_model`, see [architecture](architecture.md#tools-in-a-chat)). It is always a model of the tool answering the chat, so it has no model to pin: `engines.setFeature` refuses it, and Settings offers Automatico and Spento with the effort. Its automatic row names the strong model of the chat's tool (of the pinned chat's tool when the chat is pinned), and at run time `solverSelection()` takes the strong model of the tool that is answering, or the row's model before the first plan of the run. Spento (`engines.setFeatureOff`, kept as `feature-off:solve` in `settings` and read with `engines.switchedOff`, apart from the rows) means the chat is not offered the tool; Automatico switches it on again. Providers are `claude`, `codex`, `antigravity`, `anthropic-api` and `openai-api`. A CLI provider is disabled unless its CLI Funnel adapter lists `none` in `capabilities.access`. CLI Funnel runs Antigravity with a pre-tool hook that denies every tool. Ollama is offered only as the local model, see [Local models](#local-models). Other CLI Funnel providers, such as `gemini-api` and Cursor's `agent`, are not offered, see [Tools Pyxis no longer offers](#tools-pyxis-no-longer-offers). API keys are encrypted in `userData/keys.json`; core receives decrypted values through a main-process handshake. The database stores model selections, not keys.

## The model file

`resources/model-roles.json` says which models each tool runs for each tier. A new model needs a change to this file and nothing else. It has a format `version` (1), an `updatedAt` timestamp, one entry per tool (`claude`, `codex`, `antigravity`, and the two API providers) and a list of `capabilities`. `src/core/engine/model-roles.ts` validates it with a Zod schema, and a file that does not validate is ignored.

```json
"antigravity": {
  "own": "^gemini-\\d",
  "roles": {
    "fast": { "effort": "low", "models": ["gemini-4-hydrogen", "gemini-3.8-flash"] }
  }
}
```

- `own` is a regular expression for the ids that are the maker's own among everything the tool reports. Only those are chosen, offered under Advanced, remembered with their names and efforts, and used when a task falls back to another model. An optional `never` names ids the automatic choice skips though they are the maker's own (`fable` for Claude); a student can still pin them.
- Each of `fast`, `mid` and `strong` has an `effort` and an ordered list of concrete `models`, preferred first. The automatic choice takes the first id of the list that the tool reports for this account, whatever order the tool lists its models in. The effort is the nearest level the model lists.
- Without a match in the tier's list, the neighbouring tiers are tried (`tierOrder` in `resources/model-tiers.json`), then the first of the maker's own models the tool reports. A tool that reports none of its maker's models gets no task.
- The local model and unknown tools have no entry and are not restricted.
- An optional `featureRoles` on a tool moves a task to another role on that tool, by task. The shipped file has `"featureRoles": { "chat": "mid" }` on `claude` and on `codex`, so the chat runs on Sonnet 5.6 and GPT-6.1 Terra at their mid effort. Measured in chat, Sonnet 5.5 and GPT-6.1 Terra answer as fast as Haiku 5.5 and GPT-6 Luna. Antigravity has none and keeps the chat on its fast role, whose first model is Gemini 4 Hydrogen. Ten exercises with known answers (calculus, mechanics with friction, a circuit with two loops, a limiting reagent, probability with conditioning), run in Italian through the chat's own prompt on the real `agy`, were answered right by Gemini 3.8 Flash at low effort 10 of 10 (first text after 5.6 s on average), by Gemini 4 Hydrogen at low effort 10 of 10 (9.7 s) and at medium effort 10 of 10 (16.7 s), and by Gemini 4 Argon at medium effort 9 of 10 (8.5 s), so the mid role was neither more often right nor within three seconds of the fast one. Flash led the fast role until `agy models` stopped listing it, and it stays second for an account that still has it. A tool without a `featureRoles` entry keeps the chat on its fast models. Only the model and the effort follow it; which tool does the task is still decided by the order of the tiers in `resources/model-tiers.json` and the student's order, and the share-out between tools still counts the task at its tier's cost.

The strong role of Antigravity starts with Gemini 4 Neon, then Gemini 4 Carbon, Gemini 4 Argon and Gemini 4 Hydrogen. Two timed runs of Pyxis's tasks on one account (through `agy`) gave these median times:

| Task           | Hydrogen | Neon  | Carbon |
| -------------- | -------- | ----- | ------ |
| Exam building  | 88 s     | 191 s | 870 s  |
| Hard exercises | 18 s     | 42 s  | 97 s   |
| Lessons        | 72 s     | 161 s | 561 s  |

One Carbon run of a hard exercise passed the 150 s limit of a sub-call. Quality did not separate the models: every exercise answer was right on all three, no lesson had a maths error, and Carbon had the most citation defects in chat. So Carbon is the second choice of the strong role, and `solverSelection()` lands on Neon when the account lists it.

- An optional `lowEffort` on a tool lists the calls that run at the lowest effort the model lists, see [Calls that only reshape what they are given](#calls-that-only-reshape-what-they-are-given). Without it a tool runs only the outline and a lesson's parts that way. A name a build does not know is ignored.
- `capabilities` says what models can do, as rows of a regular expression `pattern` (one model or a family; the first row that matches an id wins) with `vision` (reads images), `structured` (answers in the JSON a schema asks for) and `contextTokens`. Photos need a model whose row says `vision`, and the photo work takes the first model of its tier's list that does, so the newest one. A model with no row is treated as unable to read images. A file that names a model in a role that no row speaks for is refused, so a new model never needs a second file. The context sizes are not read by any code yet.

### Efforts of a model on Antigravity

`agy models` lists `gemini-4-neon-low` to `gemini-4-neon-xhigh` as ids of one model. cli-funnel 1.0 groups them, so `gemini-4-neon` lists the levels low to xhigh and a task pinned at `xhigh` runs as that model with that effort, like every other level. Pyxis shows the models as the tool lists them (`ownModels()` in `src/core/engine/model-roles.ts`).

Two things from the time before 1.0 stay, because cli-funnel does not cover them:

- **A mixed listing.** When `agy models` lists a bare `gemini-4-neon` and, next to it, suffixed ids such as `gemini-4-neon-xhigh`, cli-funnel 1.0 leaves them as separate models with no effort lists. Pyxis folds them (`offeredModels()` in `src/core/engine/effort-variants.ts`): the variant is dropped from the list and its level joins its model's levels, which is the Ragionamento column's list. A task at that level runs on the variant's id with no effort flag (`runsAs()` in `efforts.ts`), because cli-funnel refuses `--effort xhigh` on a model that lists three levels. The stored choice keeps the model and the level, so an existing pin at `xhigh` stays.
- **A saved id with the level in it.** A job or a pinned task saved by the previous build can hold `gemini-4-neon-xhigh`. When a saved selection is read (`selectionFor()` for a task, `currentSelection()` for a job), `unfoldVariant()` in `efforts.ts` turns it into `gemini-4-neon` at `xhigh`, which a job resumes at the same effort. Only `xhigh` was ever listed as a model of its own. Once a listing is read, an id whose model the listing does not offer with that level is left alone; before any listing is read the id is unfolded anyway, since a job may resume first.

### What Settings says about the roles

Each connected tool's row in Settings, AI tools names its three roles with the model each one runs, for example "Veloce Haiku 5.5 · Equilibrato Sonnet 5.6 · Forte Opus 5.6", the role in the quiet colour and the model in the normal one. The names come from `engines.roles` (`rolesOf()` in `src/core/engine/auto.ts`), which is `pickModel()` for each role. Core reads the models from the catalog the automatic choice plans from (`plannedModels()` in `src/core/engine/selection.ts`: the tool's models without the ones its plan refused), so the row and the planner cannot disagree, whatever changed the list. The window asks again at every `engine.auto` and refresh. A tool the planner does not hold (one still to connect, turned off or not yet confirmed) gets the file's preferred model of each role with `known` false, and its row names no roles, which its card under "Da collegare" says ("Usa Gemini 4 Hydrogen e Gemini 4 Neon."). A saved API key counts too: its models in Avanzate are marked with their roles, and a `featureRoles` entry of the provider shows. A role with no model of the maker's own is left out, and a role none of whose models the account has shows the neighbouring role's, as the automatic choice would. The model names are the tool's own, with "Claude" dropped under Claude and the GPT names spelled with a space (`roleModelName()` in `src/renderer/src/lib/toolRoles.ts`).

One line under the list says which role does what, built from the roles the connected tools really give each task (`engines.roles` returns the role of every task on the tool, `taskRolesOf()`; `roleSummary()` in `src/renderer/src/lib/toolRoles.ts` groups them), so it is true of every tool shown. A task the tools agree on is listed under its role: with Claude and ChatGPT the chat is under balanced ("veloce per flashcard e mappe, equilibrato per chat, lezioni e correzione, forte per il piano di studio"). A task they do not agree on is said apart with the tools of each role, the role most tools use first: with Gemini connected too, "Per chat: il modello equilibrato di Claude e ChatGPT, quello veloce di Gemini." The rows add no line of their own about it. Under Advanced the word under each kind of work is its role on the tool that runs it today, and "Fissato" for a work pinned to a model, which runs what the student chose and has no role. With nothing pinned and no reasoning level picked the heading says "Tutto automatico" and there is no button to undo what was never done; with something set it counts what is pinned and the button "Torna tutto ad Automatico" appears. The page does not say when the model file was last updated.

Under Advanced, "Modello per tipo di lavoro" lists the kinds of work. Each has a model field whose first entry is "Automatico · oggi" and the model it means today, followed by the models of the connected tools that still have requests, grouped by tool and marked with the roles they fill. A pinned field is tinted. With no tool or local model connected there is nothing to choose, so one line says so in place of the list; a tool whose sign-in expired keeps the list. The reasoning column is as before, and one button, "Torna tutto ad Automatico", hands every kind of work back and clears the level picks.

### Tools Pyxis no longer offers

Cursor Agent (provider id `agent`) is not offered: a student cannot connect, order, pin or use it, and no setup screen, row or card names it. With each tool running only its maker's models Cursor was left with Grok, which took 12 to 40 seconds to a first text in chat and timed out on lessons at five minutes. CLI Funnel keeps its Cursor provider, and Pyxis ignores it: `engineProviders` and `installableProviders` do not list it, and `getFunnel()` deletes it from its funnel's registry, so `overview()` never runs the program to detect it or ask for its sign-in. `retiredProviders` in `src/shared/limits.ts` names it so that data of an earlier build is read as if Cursor were not there. Nothing is deleted from the student's data:

- the order and the choice of tools drop it when read (`readOrder()` and `readAllowed()` in `src/core/engine/choice.ts`). An order that held only Cursor is no order. A choice that held only Cursor stays a choice of none, because the tools the student had left out must not start to receive their material by themselves: the student sees the normal "no tool connected" state and turns a replacement on;
- a task pinned to a Cursor model goes back to automatic the next time the choice is worked out, keeping the effort pick, and a saved selection of a job that names Cursor, queued, running or retried, is replaced by the automatic choice for its task before the call (`offLimits()` in `src/core/engine/selection.ts`), on the same tool when it is ready and on the next one otherwise, with `engine-missing` when no tool is ready. The runner starts before the first plan exists, so such a job waits for it (`afterFirstPlan()`, at most `FIRST_PLAN_WAIT_MS`);
- a chat's open session on Cursor counts as lost: `currentSession()` ends it with `gone` the next time the chat is read for a turn, and the turn opens a new session on the next tool with the whole conversation handed across;
- a saved sign-out, usage limit or notice acknowledgement for Cursor is ignored;
- an old job or lesson error that names Cursor reads as history ("Questa richiesta era affidata a Cursor, che Pyxis non usa più. Riprova e la farà un altro strumento."), with no sign-in, no choice of model and no wait to offer, and a job told to wait for Cursor says it goes on with another tool (`engineErrorView()`, the waiting row of Attività);
- an old message, quiz result or job fallback that names Cursor still reads "Cursor" (`RETIRED_TOOL_NAMES` in `src/shared/tool-names.ts`, display only) and its Grok models read "Grok 4.6" (`readableModel()`);
- a student whose only tool was Cursor sees the normal "no tool connected" state.

### Pins and old choices

A task pinned to a model that its tool no longer runs under these rules, such as a Claude model or GPT-OSS on Antigravity, goes back to automatic the next time the choice is worked out, without an error. Its effort pick stays, as with any task handed back. `engines.setFeature` refuses such a model with `invalid-selection`. A pin on a model nobody knows, or one the tool stopped listing, is left as it was. A background job saved by an earlier build keeps its selection in its parameters; `generate()` replaces one that names such a model with the automatic choice for its task (the default task for a pinned job) before the call, on the same tool when it is ready and on the next one otherwise, so the tool is never asked for it. With no tool ready the call stops with `engine-missing`.

### Download

At start, core also asks the project's repository for a newer copy of the file, in the background, so a new model reaches students between releases:

- The URL is `https://raw.githubusercontent.com/SuperTost100/politost-pyxis/<branch>/resources/model-roles.json`. The branch is `main` for a release and `next` for a pre-release version such as `0.5.0-dev.13`. The request has no query string, no body and no header of Pyxis's own, so it carries nothing about the student beyond what any HTTPS request carries.
- It runs at most once in 24 hours, counting a failed try too. It stops after 8 seconds, refuses a redirect and a file over 256 KiB, and never delays the start.
- The newest valid copy of the one shipped with the app and the downloaded one is used, by `updatedAt`. A download must name every tool the shipped file names, or it is ignored. When a newer copy is taken, the automatic choice is worked out again.
- The downloaded copy is kept in `userData/model-roles.json`, with the time of the last try. It is read at the next start before any request, so it works offline. An app update that ships a newer file wins over it.
- Like the update check, it has no switch in Settings. Without a connection the shipped copy is used.

The end-to-end seam is `PYXIS_E2E_MODEL_FILE_URL`, read only when `PYXIS_E2E=1` is set on an unpackaged or test run: it names a local URL to read the file from. With the seams on and no URL, the run has no network for the file. `tests/e2e/model-file.spec.ts` serves a newer file from a local server.

## Local models

A student without a subscription can run a model on their own computer through [Ollama](https://ollama.com). Pyxis does not bundle Ollama; it links to its installer. It offers a local model only after a hardware check says the computer runs one well enough for Pyxis's tasks at a usable speed.

### Hardware check

`src/core/engine/hardware.ts` reads RAM, GPUs with their memory, and free disk space. It needs no administrator rights and gives every command a time limit. The GPU query runs once per launch, the first time Settings or setup asks (`engines.local`), never at startup. Free space is read again each time.

| System  | GPU and memory                                                                                                                                               |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| All     | `nvidia-smi --query-gpu=name,memory.total` when the NVIDIA driver is there (not on macOS). RAM from `os.totalmem()`                                          |
| macOS   | `sysctl -n machdep.cpu.brand_string`. Apple Silicon shares the whole RAM with the GPU. Intel Macs fall back to `system_profiler SPDisplaysDataType -json`    |
| Windows | PowerShell, `Get-CimInstance Win32_VideoController` plus the driver's `HardwareInformation.qwMemorySize` in the registry, because `AdapterRAM` stops at 4 GB |
| Linux   | `/sys/class/drm/cardN/device`: the PCI vendor, and `mem_info_vram_total` from the amdgpu driver                                                              |

Free space is measured where Ollama keeps models: `OLLAMA_MODELS`, else `~/.ollama/models`, or the nearest folder above it that exists.

### Model per hardware class

`adviseLocal()` in `src/core/engine/local.ts` picks the largest model from the `local` section of `resources/model-tiers.json` that fits. A model runs on an NVIDIA or AMD card's own memory, or on Apple Silicon's unified memory. Intel graphics, any GPU in an Intel Mac and computers without a GPU get no suggestion, because the model would run on the processor and be too slow. Memory counts as a size when it reports at least 90% of it, since the system reserves some.

| Model        | Download | NVIDIA or AMD card | Apple Silicon memory |
| ------------ | -------- | ------------------ | -------------------- |
| `gemma3:27b` | 17 GB    | 20 GB              | 32 GB                |
| `gemma3:12b` | 8.1 GB   | 12 GB              | 16 GB                |
| `gemma3:4b`  | 3.3 GB   | 6 GB               | 8 GB                 |

The computer also needs 8 GB of RAM, and the disk needs the download plus 2 GB. With too little free space a smaller model that fits is suggested; when none fits, Settings says how much space the suggested one needs. A model Ollama already has needs no space. Gemma 3 was chosen because it has no thinking phase that slows each answer, reads images and writes Italian well. Every turn on Ollama sets the context to the table's `contextWindow` (16,384 tokens) through `num_ctx`, because Ollama's default of a few thousand tokens silently cuts the start of a long lesson prompt. Ollama keeps the model loaded for 10 minutes after a turn, as long as a chat's conversation.

When the check finds no fitting model, setup shows nothing, and Settings, AI tools has a closed section under Advanced that says why: no usable GPU, too little graphics memory, too little RAM, too little disk space, or a GPU that could not be read.

### Download and check

1. The suggestion card says which model, its size and that it runs on this computer. With Ollama missing (no server answers at `OLLAMA_HOST` or `127.0.0.1:11434`) it links to the installer and offers Check again.
2. Download asks Ollama to pull the model (`engines.localPull`, which also records the student's acknowledgement for Ollama). Progress arrives as the `engine.local` broadcast: Ollama's per-layer bytes summed against at least the size in the table. Cancel (`engines.localCancel`) stops it; Ollama keeps the finished part and resumes it next time.
3. Pyxis then checks the model (`checkLocalModel()`, prompt version `LOCAL_CHECK_VERSION`). One written answer is timed from its first token, so loading the model does not count, and must reach 10 tokens per second. One quiz question must match its schema on the first try, without the repair turns `generate()` allows. The first answer may take 3 minutes to start, the structured one 2.
4. When both pass, the local model is on. Otherwise it stays off and Settings shows the speed or the failed format. Run the check again (`engines.localCheck`) repeats it, for example after closing other programs.

The settings row `local-model` stores the model, whether the student has it on (`engines.localEnable`) and the last check. Turning it off, or a failed check, removes every task choice that uses Ollama.

### Gating

- The automatic choice takes the checked model only, while it is on, its check passed with the current `LOCAL_CHECK_VERSION` and Ollama lists it. Other models in the student's Ollama are never chosen. Without a ready CLI the local model takes every task, photos included.
- A local model never builds plans or grades unless it passed the structured-output check: `planAuto()` leaves `plan` and `grading` without it, and `engines.setFeature` refuses to pin it there (`engines.local.noStructured`).
- Under Advanced, a task can be pinned to the local model once it is on.
- Ollama keeps a chat's conversation as history in core, like the API providers.
- The line at the foot of Settings, AI tools says what leaves the computer (`disclosureText()` in `src/renderer/src/features/settings/disclosure.ts`). With only the local model it says nothing leaves; with a mix it names the tasks that stay on the computer and those that go to a vendor. The launch notice lists only cloud engines the student has not confirmed, so Ollama never appears in it: the download consent covers it. The notice has a version (`DISCLOSURE_VERSION` in `src/core/engine/disclosure.ts`, stored as the value of `engine-disclosure:<provider>`). Version 1, stored as `true`, named the text, the passages and the attachments; version 2 adds the student's results (quiz grades and topic states) that the chat's `read_progress` tool sends; version 3 adds the flashcards already there, whose fronts the card calls send so that new cards do not repeat them, and which the chat's `read_flashcards` tool sends whole. An engine confirmed at an older version stays acknowledged and runs every task, but `read_progress` is not offered to one confirmed at version 1, and the engine row's `current: false` brings the notice back once, at launch and in Settings, until the student confirms the new text.

The unit tests run every hardware parser on captured command output and the check and download against a fake Ollama server (`src/core/engine/fake-ollama.ts`). No test talks to a real Ollama or the network.

## Reasoning effort

Every task runs at a reasoning effort that fits it, whether Pyxis or the student picked the model. `taskEffort()` in `src/shared/effort.ts` reads the level from `resources/model-tiers.json`. For the automatic choice the model file can give another level per tool and tier (`automaticEffortOn()` in `src/core/engine/model-roles.ts`), and today it gives the same ones:

| Task                                 | Effort   |
| ------------------------------------ | -------- |
| Chat (Ask), maps and flashcards      | `low`    |
| Lessons, quizzes and drills, photos  | `medium` |
| Grading of exercises and simulations | `medium` |
| The default engine                   | `medium` |
| Plans                                | `high`   |

`selectionFor` resolves the effort on every call, so a row saved before this existed gets its level without a migration.

1. If the student picked a level for the task and the model lists it, that level wins.
2. Otherwise the task's level, when the model lists it.
3. Otherwise the nearest level the model lists. `nearestEffort()` looks lower first for `low` and `medium`, and higher first for `high`, then the other way. `none` is never chosen, and neither is a level the scale does not know.
4. A model that lists no effort runs without one. API providers (`anthropic-api`, `openai-api`) follow the same rules: CLI Funnel lists the levels each API model takes and sends the chosen one to the vendor.

`selectionFor` is synchronous, so it reads the model lists that `engines.models` and `engines.autoConfigure` last fetched (`src/core/engine/efforts.ts`). Until a list has been read, a pinned row keeps the effort stored in it, and an automatic row sends only the level Pyxis worked out for the task, never the student's pick. `engines.test` sends the nearest level the model lists once its list is known. Core runs `autoConfigure` at startup, so the lists are normally there before the first task.

The student's pick lives in the same JSON as the engine:

- A pinned row (no `auto`) stores it as `effort`.
- An automatic row keeps it as `effortChoice` beside the `effort` Pyxis works out. `autoConfigure` carries `effortChoice` over to the new model and uses it while the model lists it.
- `engines.setEffort` sets it, or clears it when no `effort` is given. It refuses a level the model does not list. `engines.setFeature` replaces the whole row, so the engine screen passes the current pick along when it changes a model.
- A pick the model does not list stays stored but is ignored, and the engine screen says so. It applies again when a model that lists it comes back.
- Handing one task back to Pyxis keeps its pick. Resetting every task drops them.

In Settings, AI tools, under Advanced, each task has an effort picker next to its model. "Automatic" is the default and shows the level it resolves to.

### Calls that only reshape what they are given

Some calls run at the lowest effort their model lists (`atLowEffort()` in `efforts.ts`), whatever the task's level or the student's pick, when the model file says the tool runs that call so: the `lowEffort` list of the tool (`lowEffortOn()` in `model-roles.ts`). Six calls have a name today: `outline` (the lesson's outline, `planParts()`), `part` (the first write of each part of a lesson), `quiz-worked` (each batch of a quiz or a gap drill, `generateQuiz()`), `quiz-check` (the second reading of a quiz's answers, `checkQuestions()`), `exercises` (a topic's exercises) and `cards` (every flashcard call: `generateTopicCards()`, `proposeSubjectCards()` and `proposeCards()`). The shipped file gives the first two to every tool, by the default a tool without a `lowEffort` gets, the quiz to Antigravity and Claude, and the last three to Claude only. The review of a later part keeps the lesson's level, because the parts are written with no planning and the review, made while the student reads the part before, is where errors are caught: over nine chapters on Claude Sonnet 5.5, an independent check found two major errors in two runs with the review at medium effort and four in one run with it at low, and a whole lesson still took about a fifth fewer output tokens than one written at medium effort without a review. ChatGPT keeps the lesson's level for a quiz, because it was not slow at it and nobody measured what low effort does to its questions, and it keeps it for cards for the same reason. Claude's cards were measured, see [Flashcards on Claude](#flashcards-on-claude). `quiz-check` also decides whether a quiz is checked at all (`checkerFor()`): the tool that writes it and the student's strongest engine must both list it. The check was measured on Claude over six chapters and 336 closed questions per version, each read by two independent audits: 5 questions had an error with Sonnet writing and Opus checking, 9 without the check and 12 with a longer prompt and no check. The check adds one call at the end of the quiz and about a sixth to its price at list prices, with the same number of tokens in total. A newer copy of the file changes this with no release, and also for builds already installed. So a call whose prompt changes together with its effort gets a new name: builds up to 0.5.0-dev.17 call their quiz `quiz`, which stays listed for Antigravity only, because their prompt was not measured at low effort on Claude. `generate()` applies it to each attempt, with `lowEffort: "quiz-worked"` on the call (`GenerateInput`), so an engine that answers instead of the selected one gets its own tool's rule, and a selection whose level is in the model id (`gemini-4-neon-xhigh`) is read as that model at that level and lowered. A selection with no effort is lowered too when its model lists levels, since the tool's own default can be the highest. The outline goes through `checkOutline()` and has a plain fallback, and each batch goes through its schema and the passage ids it was given. A rewrite of a part the student asks for keeps the lesson's level, since no review follows it. The reason is time, measured on Gemini 3.8 Flash through `agy`, on a busy machine (load average 13 to 20) and a 600-character outline asked three ways:

| The same outline call                  | Time to the reply | Output tokens |
| -------------------------------------- | ----------------- | ------------- |
| ACP, medium effort (what the app sent) | 45.0 s            | 5,067         |
| print transport, medium effort         | 47.9 s            | 5,447         |
| `agy -p` by hand, medium effort        | 25.3 s            | 2,436         |
| ACP, low effort                        | 7.9 s             | 180           |

`agy` reports 2,372 of the 2,436 tokens of the by-hand call as thinking, so the transport is not where the time goes: the model reasons for half a minute before it writes a split of numbered passages. In the app, an outline took 30.4 s at medium and 6.1 s at low, and the three batches of a ten-question quiz took 25.4, 35.7 and 37.9 s at medium and 9.2, 11.2 and 11.6 s at low. The questions written at low were grounded in their passages and had a right answer on the key.

Twenty multiple-choice questions from one chapter, two quizzes of ten at the lesson's effort (medium) and two at the lowest (low), on Gemini 3.8 Flash. The sets were checked by rule, by a Gemini judge told nothing about the effort, and by reading every question:

| Check                                                    | Low             | Medium           |
| -------------------------------------------------------- | --------------- | ---------------- |
| Exactly one keyed option in range, four distinct options | 20/20           | 20/20            |
| Cited passage ids all known                              | 20/20           | 20/20            |
| Duplicate stems inside one quiz                          | 0               | 0                |
| Same question asked again in the other quiz of the set   | 5               | 4                |
| Judge: only the keyed option correct                     | 20/20           | 20/20            |
| Judge: the cited passage supports the key                | 20/20           | 20/20            |
| Judge: the explanation agrees with the key               | 20/20           | 20/20            |
| Wrong key or a second defensible option, by reading      | 0               | 0                |
| The keyed option is the longest of the four              | 5/20            | 12/20            |
| Time of a batch of ten                                   | 23.0 and 24.5 s | 47.7 and 103.9 s |

The low set was not worse. Its options were shorter, and the keyed one was the longest at the rate of chance (5 of 20 against 5 expected), where the medium set gave the answer away by length in 12 of 20. The two sets overlap because both draw on one chapter and each quiz is asked on its own.

Starting the tool is a small cost next to that. Every call that is not a chat turn or a part of a lesson session starts its own `agy acp`, which answers `initialize` in 0.1 to 1.4 s (the first call of a run is the slow one) and `session/new` about 1 s later; the first token follows 1 to 2 s after that. That is 2.4 s on the first call and 1.0 to 1.4 s on the next ones, for the 3 to 7 calls of a lesson and a quiz, so keeping one process alive across one-shot calls would save a few seconds of several minutes and is not done. No wait for the per-run folder's lock or for the hook self-test showed in these runs: the first call of a job started within 0.1 s of the job.

### Flashcards on Claude

Claude Sonnet 5.5 writes flashcards at low effort, measured on 2026-12-23 against the medium effort and the prompts of the build before. Five course chapters held out from tuning were run both ways side by side: the whole deck, ten cards for the subject and the cards from a selected stretch, so 15 sets each way. Each set was checked card by card against its chapter by Claude Opus 5.5, and the two versions were compared blind by Claude Opus 5.5 in both orders.

| Measure (five chapters)                        | Medium, prompts before | Low, `cards-6` |
| ---------------------------------------------- | ---------------------- | -------------- |
| Summed call time                               | 427 s                  | 315 s          |
| Input tokens                                   | 323k                   | 323k           |
| Output tokens                                  | 61k                    | 49k            |
| Time to the first batch of the deck            | 36.6 s                 | 26.5 s         |
| Sets that failed after their retries           | 2 of 15                | 0 of 15        |
| Cards                                          | 316                    | 259            |
| Cards with an error                            | 6                      | 4              |
| Duplicates, self-answering, multi-idea, trivia | 24, 19, 15, 28         | 10, 3, 8, 9    |
| Blind judge preferring the set                 | 6 of 30                | 24 of 30       |

At low effort the model often writes with no thinking and now and then miscopies the long passage ids. An id one or two characters off the only id it can be is read as that id (`snappingPassageIds()` in `src/core/study/passageIds.ts`) instead of costing a second call. The two sets that failed in the build before were the deck of one chapter, which stopped after 38 cards, and the cards from one selection, so its totals count less work than the new column's.

## Switching engines on a usage limit

When the engine Pyxis chose for a task hits a usage limit, is signed out (a refused key counts for API providers), is no longer installed or says the student's subscription doesn't include the model, `generate()` asks again on another engine. The replacement is what `planAuto()` would choose for the same task without the failed engine, among the engines the last automatic choice could use: with the student's order that is the next tool of their list. Core then broadcasts `engine.fallback` and the window shows one line saying which engine answered.

- Only automatic selections switch. `selectionFor` sets `chosenFor` (the task) on the selections it returns from an automatic row, so a task the student pinned keeps its engine and model and shows the error. Turning tools off or putting them in order does not pin a model: the rows stay automatic.
- `chosenFor` is plain data, so it survives in a background job's saved parameters, and a job's calls (an exam build, a quiz check) switch like any other automatic call. `generate()` strips it before the selection reaches CLI Funnel.
- A task moves only for a failure the next engine would not share. `fallbackReason()` in `src/core/engine/errors.ts` names four: `limit`, `signed-out`, `not-installed` and `model`. A lost connection, a reply that cannot be used or a crash of the CLI is shown as it is.
- When the engine the task moved to is out as well, the task goes on to the next one, and so on down the list. Each engine that fails this way is marked and left out of the next step, so the walk ends with the last ready engine, whose error is then shown (`ENGINE_STEPS` bounds it at 6). After a refused model the task tries up to `MODEL_STEPS` (3) more models, because a plan that refuses one model often refuses its neighbours, then shows the refusal.
- Later automatic calls skip the failed engine and go straight to the replacement, without a notice. A sign-out keeps it out until a scan finds it signed in again or its API key changes. A missing program keeps it out until a scan that began after the failed call finds it installed; core reads its detection again at once, since CLI Funnel caches it for a minute. A refused model keeps only that model out, for 24 hours: core runs the automatic choice again at once, so the tasks that used it move to another model and Settings shows the new one, while the engine's other models stay in use. A refused Prova marks its model the same way. While a model is out, the engine's row reads "Pronto, con limiti" and names the refused model, and the next Prova uses another model. The replacement for a refused model may be the same engine on another model, and the notice then names that model by its readable name. Refused models live in core's memory only (`src/core/engine/bench.ts`), so a restart tries them again. A refused sign-in is kept in the `settings` table (`engine-signed-out:<provider>`, see `src/core/engine/choice.ts`) and outlasts a restart until the engine is signed in again.
- A stopped turn never switches, and a turn with a picture switches only to an engine that can see it.
- CLI Funnel already retries an API request twice on 429 and 5xx before any output. A limit is recognised from the `limit` CLI Funnel attaches to the error, and otherwise from the same classification that maps errors to `engines.errors.quota`, `not-logged-in`, `refused` and `model-not-included`. The last one matches the wording vendors use when a plan leaves a model out, such as "is not included in your weekly usage". Credits that ran out ("out of credits", "insufficient credits", "buy credits") stop every model on the account, so they count as a usage limit.
- A lesson that falls back to the book text after an engine failure carries the failure's message key as `fallbackReason`, and the lesson page shows it with a link to the engine settings.

### How long a usage limit lasts

A usage limit keeps the engine out until it resets, and the reset is kept in the `settings` table (`engine-limited:<provider>`, the time in milliseconds), so a restart does not try that engine first again. `configureSignOuts()` reads the kept limits at launch and forgets the ones whose time has passed. The limit is marked whenever a call or a Prova meets it, also when no other engine can answer and for a model the student pinned, so Settings can say the tool is out of requests and when they are back (`limitedUntil` in `engines.overview`). A call to the engine that answers, having begun after the limit was marked, clears it.

"Until it resets" is the time the tool itself gives, where it gives one:

| Tool     | What ends the wait                                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude   | The reset time Claude Code reports with the window it hit: the five-hour window or a weekly one.                                                                                                             |
| ChatGPT  | The reset time of the full window in Codex's rate-limit snapshot. A bare "usage limit exceeded" has none, so its usage report is asked.                                                                      |
| Gemini   | Antigravity reports no limit during a run, so its usage report (`/usage`) is asked. It gives a time, the one its first model group is back, once every group is full, and until then the wait is 30 minutes. |
| API keys | The provider's `retry-after` or rate-limit reset header, else 30 minutes.                                                                                                                                    |

When a failure names no time, `engines.limitChanged` asks CLI Funnel's `rateLimits()` for the tool's usage report once, in the background, and moves the wait to the reset it gives. If the report fails, names no limit or the tool has none, the 30 minutes stand.

### A job whose tool ran out of requests

An automatic task goes on with the next tool by itself, as above, and the student is told once: the finished job's row in Attività says "Gemini ha finito le richieste, quindi ha risposto Claude" and one line in the window says it too. A job stops and asks only when nothing moves it on: the task is set to a model by hand, or every tool of the list is out. Such a job fails with `quota [<tool>]: …` (the tool in brackets, see `jobErrorEngine()`), and while that tool is out of requests Attività shows it under "C'è bisogno di te" as one row for all the jobs that ran out on that tool (`out-of-requests` in `jobGroups.ts`, drawn by `OutOfRequestsCard` in `JobsPanel.tsx`). The row reads the tools through `engines.overview` (`limitedUntil`) and offers:

- **Continua con \<tool\>**, the first connected tool of the student's order, other than the one that ran out, that is in use and has requests left (`nextTool()` in `outOfRequests.ts`). `jobs.retryWith` records the tool for the job (`chooseJobEngine()` in `selection.ts`) and retries it from the step it stopped at. `generate()` then sends every call of that job to the tool, on the model its tier gives for the task (`selectionOn()`), and the finished job carries the same note as an automatic move, without the window's line, since the student just chose it. A task set by hand has no tier recorded, so it takes the tool's mid-tier model. The choice is kept in core's memory: after a restart an interrupted job runs as it was saved.
- **Aspetta \<when\>** (until a time today, tomorrow, or a day), when the tool's reset time is known. `jobs.wait` holds the failed job until `limitedUntil()` of that tool (`hold()` in the runner, kept in the settings table as `job-wait:<jobId>` with the time and the tool, so a restart goes on with it) and retries it by itself at that time. The hold follows its tool's limit (`onLimitChange()` in `bench.ts`, `retime()` in the runner): when the tool's usage report gives a better time than the first guess, or another failure moves it, the job waits until the new time, and when a call or a Prova that answers clears the limit, the job is retried at once. The row moves to "In corso" with the time and a Stop button that gives the wait up (`jobs.wait` with `wait: false`), after which the row asks again. A retry, a Chiudi or a dismissal ends the wait too.
- **Strumenti AI**, in place of the first choice, when no other tool can take the job.
- **Chiudi**, which gives the job up, as on any stopped job.

The row follows the tool: when its requests are back (the time passes, or a call or a Prova that answers clears the limit), the job is an ordinary failed one with Riprova, and the row stops saying the tool is out.

## What a chat searches

Pyxis decides where a question looks and files the chat under a subject; the composer has no subject, source or mode control. Unless it is about [a file of the student's](#a-question-about-a-file), each turn searches one of these, in order (`answer()` in `src/core/chat/turn.ts`):

| The chat has                                                          | The turn searches                                                |
| --------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Files or an exam chosen for it (opened from an exam, a lesson, a map) | Those files, plus its subject's files when it has a subject      |
| A subject                                                             | The subject's Library files and the files its exams study        |
| Neither                                                               | The student's whole material: the Library and every exam's files |

The chat's attachments always come along. A subject with nothing relevant on a question widens the search to the whole material; the reply is then stored with grounding `mixed` (read as `wider`) and its line says the chat's subject had nothing. An exam chat without files and without a subject searches nothing, and an empty Library is not searched, so those replies make no claim about the student's material. A file attached to the question counts as its own source, as a photo does, once its passages went with the turn, so a reply that cites none of them is not stored as `general` and its line does not say that nothing was found. A reply that cites nothing is stored as `general`, with a note in `messages.passages_json` (`{ found, where }`) that tells apart a search that found nothing relevant (the line says where Pyxis looked: the Library, or the files the chat is limited to) from one that found passages the answer did not cite. A reply that cites a file outside the chat's subject is stored as `mixed` too, even when the search did not have to widen.

### A question in another language than the material

The search compares meaning and words. With the search model downloaded, a question and a passage that answers it stand farther apart in two languages than in one, so a passage of a file in another language than the question is ranked, and held to the relevance bar, as if it were 0.04 nearer (`OTHER_LANGUAGE_DISTANCE` in `src/core/sources/retrieve.ts`). The language of the question and of each file comes from `textLanguage()`, and a question too short to show one gets no allowance. On twelve chapters, 42 of 48 questions asked in the other language count as found, against 24 with one bound for all, and 11 of 80 unrelated ones, against 1.

Without the search model only words are compared, and two languages share few. When such a search finds nothing and the material it looked in has a file in another language, `inOtherLanguage()` decides what happens:

- Material of at most 18,000 characters (`FILE_CHARS`) goes to the model whole, and the turn does not widen to the whole Library.
- Longer material is not sent. The reply carries no note of a search, so its line does not say that nothing was found.

### A follow-up question

A message that names no topic of its own ("Fammi un esempio numerico breve del teorema", "Riassumi in una sola riga", "give me just the formula") is searched by the latest earlier question of the chat that does name one (`refersBack()` in `src/core/chat/follow-up.ts`, `topicBefore()` in `src/core/chat/turn.ts`). Its own words are in every book, so a search for them could bring passages of another subject. When the earlier question finds nothing either, the turn carries the passages the chat already cited. When that earlier message is long enough to be a text the student pasted and no reply since has cited a passage, the turn says that the question means that text, and only passages relevant to it come along. The word list only decides what is searched: the model always gets the message as the student wrote it.

### A question about a file

A message that names one of the student's files is answered from that file, whatever the chat's subject (`namedFiles()` in `src/core/chat/named-files.ts`). These rules decide what counts as naming one:

- A whole title names its file when it follows a word such as "file", "PDF" or "libro", stands between quotes, carries its extension, or is joined to another named file ("i file X e Y"). After "file", "documento" or a format, a part of the title is enough.
- A title inside a longer title that the message says does not count, so "Conduzione del calore" never names a file called "Conduzione".
- A title of two words or more said without any of those marks may be only the topic. The file's relevant passages then go first, up to 8 of the 12 (`FILE_FIRST`), and its subject decides where things are filed. A title of one word ("Energia"), or one that is a subject's name or a part of it, counts for nothing without a mark.
- When a name fits several files, the ones in the chat's own subject or exam win. If more than one is still left, the turn searches nothing, the tools make nothing and the model asks which file the student means. The next message picks one of them by its title or subject. Files with the same title in the same subject are read together.

The chat then stays on that file (`filesOfTurn()`). A follow-up is searched only in it while it names no topic of its own, or while the file holds the topic's words (`staysOnFiles()`), so the words it shares with a longer file do not bring that one in. In a chat with no subject where no file was named, the one file the answers cite plays the same part, except that a topic no file holds is then searched and answered as any other question. Naming another file, asking about something the file does not hold but another file does, an answer that cites only other files, or a message with files attached ends it.

`passagesOfFiles()` chooses what is sent. Files the message names go whole when together they are at most 18,000 characters (`FILE_CHARS`), and so do the chat's files for a request to make something or to sum up. From longer files, such a request gets up to 24 passages (12 for the model on this computer): the ones on its topic, and the openings of sections from the first to the last. Any other question gets the 12 nearest passages.

The `<passages>` block opens with the files its passages come from, each marked "whole" or "extract, 4 of its 10 passages", and every passage carries its file's title after its section. The chat prompt forbids saying that a file lacks something when only an extract was sent.

### A question with files

A message that comes with files is about them first. An `<attached>` block before the question lists the files by name, inside the block because a name is the file's own, then holds what was read from them: each document's passages, numbered first and named after their file, and the text local OCR read from a photo. The Library's passages follow in `<passages>`, numbered after them. A document with no text says so in the list, so the model asks instead of guessing. `ATTACHED_TOTAL` (12) passages are shared evenly among the message's documents, so each of the 8 files a message can carry gets at least one: the best matches for the question, then the opening passages.

The Library is still searched, in the same places as any turn but without the message's own files, by two searches (`gatherWithFiles()` in `src/core/chat/turn.ts`). Both use the question's topic words, which leave out the words that only point at the files or make the request, in Italian and English ("questo", "sto studiando", "puoi riassumere", "can you summarize this": `POINTING`): one adds the opening of the files' text (1,000 characters), the other is those words alone, when there are any. Only the hits that pass the relevance bar of their search come along, and the two rankings are merged before the 12 places are filled, with the first place kept for the question's own best passage, so the files' topic cannot crowd out the passage the question asks about. So a file on another subject than the chat's gets no unrelated Library passages, a file on the chat's subject brings the Library's passages on the same topic, and a specific question still gets the passage that answers it. The line above the reply counts only what the reply cites.

### The subject Pyxis picks

A chat with no subject, which the student has not set either, gets one from its first search of the whole material that finds something. The rule works on the search's own scores, so it needs no model call (`pickSubject()` in `src/core/chat/subject.ts`):

1. Count only the passages that pass the search's relevance bar, the same one `covered` is made of: a lexical match that holds at least 40% of the question's words, or a vector at L2 distance 0.6 or less (0.64 for a file [in another language than the question](#a-question-in-another-language-than-the-material)).
2. Give each passage the subject of its file: the Library subject, or else the subject of the exams that study it when they all have one subject. A file with neither counts in the total and for no subject.
3. The subject with the most passages wins when it has at least 2 and at least two thirds of all of them. So 4 against 2 picks, 3 against 2 picks nothing, a single relevant passage picks nothing, and passages mostly from files without a subject pick nothing.

A chat that already has an answer citing the student's files gets a subject only when the files its latest such answer cites belong to that subject too (`lastCitedSubjects()`). A chat about a book with no subject therefore does not move because one search matched another subject's files, and a real change of topic is followed from its second question on: the first is answered from the new subject's files, and the second files the chat there. A subject picked for a question is also dropped when the finished answer cites only files outside it, since the search then matched words and not the topic.

The subject is stored with the reply only when the reply is saved whole: a turn that fails or is stopped leaves the chat as it was. `scope_json` then records `subjectBy: "pyxis"`. A message that names a file, in a chat whose subject the student has not set, files the chat under that file's subject, as naming the subject does. The student can change the subject from the chip in the chat's header at any time, or choose the whole Library, which sets `subjectBy: "student"`; Pyxis never changes a subject the student set. On a new chat's first page the chip offers the same choice before anything is sent, and the first question carries it. A chat saved with a subject before `subjectBy` existed counts as the student's.

An older chat whose sources were picked by hand keeps answering from them, and its chip shows how many. Choosing a subject or the whole Library from the chip replaces them; the chat's attachments stay.

### How a chat answers

A chat has one way of answering, written in the one chat template, `chat.tutor`. The model reads what the student wants from the message and the conversation, and answers that, with no switch between modes and no word list in core that guesses it:

- A question that asks only for one fact, such as a date, a place or a unit, gets one sentence. The follow-ups offer the rest.
- A topic to explain gets the full explanation, with definitions, laws, derivations and a worked example.
- An exercise or a question to solve is solved completely, step by step, with the result at the end. This is the default whenever the message does not say otherwise.
- The student's own attempt, "I'm stuck", a hint, "don't tell me the answer" or "guide me" is not solved for them. The model says what is right, points at the first step that goes wrong and why, explains the idea the next step rests on, and ends with one question that has them take that step.
- While it guides, it says whether the answer to a step is right and goes on. When the student says they are stuck on a step ("sono bloccato"), it does not solve it: it gives a more concrete hint for that same step, either the first move written out or the formula to use, and asks for the step again. It gives the complete worked solution at once when the student asks for it, when they say they are still stuck on that step after the concrete hint, or when they reach the last step.
- A check of the student's result says whether it is right and shows the correct working where it is not.
- The three follow-up suggestions are written as the student would say them. After a guiding step one of them asks for the complete solution, and after a complete solution one asks for a similar exercise to try.

`tests/fixtures/chat-conversations.json` holds fourteen short conversations in Italian and English, each with the rule its reply must follow (an attempt with a wrong step gets no final result, "dammi la soluzione" gets the result in the same reply, "sono bloccato" after one guiding question gets a more concrete hint and no full solution, three useful figures get two figures and no named limit, and so on) and the parts of it a script can check. `node scripts/judge-chat.mjs <tool> [fast|mid] [ids]` sends them to a real tool with the chat's own system prompt and context block and says which replies break their rule. It makes real calls on the student's subscriptions, so it runs by hand and is no part of the tests or CI. Run it after every change of `chat.tutor`.

The maths checks (`check` blocks) and the figures are available in every answer. The figure instruction for every kind is in the system prompt, with its limit of two figures a reply: the model draws the two that teach most and describes or offers the rest, and it never names the limit or writes figure code outside a figure block. The context block of each message lists the kinds that can be drawn. The reply stores the template id in `messages.prompt_template` and its version in `messages.prompt_version`; a reply saved before this stored `chat.solver`, `chat.general` or `chat.socratic`, and nothing reads the difference any more.

## Chat sessions and prompt caching

A chat on Claude Code, Codex or Antigravity is one session in that tool, so one Pyxis chat is one chat in the student's Claude, ChatGPT or Gemini history. Core stores the session in `tool_sessions` (one open row per owner: the tool's session id, the provider, the folder it was keyed by, the model and effort of the last turn, the hash of the context block the session last received, and how many characters went into it) and continues it by id. The owner of a chat's session is the chat's id; a lesson and a quiz hand-in have one too, see [Lessons and hand-ins in one session](#lessons-and-hand-ins-in-one-session). `src/core/chat/sessions.ts` reads and writes the rows, `turn.ts` builds the messages and `funnel.ts` runs the turn. `chats.read` returns how many sessions the chat opened (`sessions`, every row counts, the ended ones included), which is 1 for a chat that stayed on one tool.

| Tool                     | How a session is continued                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Claude Code, Codex       | A live CLI process while the chat is open, else a new process that resumes by id (`--resume`, `thread/resume`) |
| Antigravity              | A live `agy acp` process while the chat is open, else a new one that resumes by id (`session/resume`)          |
| Anthropic and OpenAI API | The conversation history in core's memory, sent with `sessionId`, lost when the app quits                      |
| Ollama                   | The same history in memory                                                                                     |

A resume needs the same folder the session started in, because Claude Code keys its sessions by it. Antigravity keeps its conversations by id and takes the session over from whichever folder runs `agy acp`. Pyxis runs every tool in the workspace's `scratch` folder, and a row remembers it. A turn that finds a different folder starts a new session.

### What a turn sends

The chat's system prompt (`chat.tutor`) is the same for the whole chat. What changes from turn to turn sits in a context block that opens the message: the language, the language of flashcards made from a text or a file the student gave when it is another one (`cardsLanguage`, as for cards made from a selection), the exam and subject, the profile lines, whether to end with follow-ups, the pinned context, and the figure kinds that can be drawn. A session is sent the block only when its hash differs from the one the session last received, so a chat that gets a subject after its first reply tells its session once and goes on. The parts of a prompt that stay the same come first, so a provider's prompt cache keeps the start.

- **Continuing a session in step.** The message is the context block when it changed, then this question's passages (numbered from P1 again) and the question. A regenerated reply adds a line that the question is asked again and the earlier answer discarded. A session out of step gets the full block and a replay first, see [When a session is out of step](#when-a-session-is-out-of-step).
- **A new session.** The message is the context block, the earlier conversation and the question. The earlier conversation is every message of the chat, newest first and whole, up to 200,000 characters (`HANDOVER_CHARS`). The smallest window among the tools' models today is 200,000 tokens (Claude Haiku), and 200,000 characters are about 55,000 tokens, a quarter of it, which leaves room for the system prompt, twelve passages, the question and a long answer. A local model has a 16,384-token window, of which the system prompt, the passages and the answer take most, so it gets 12,000 characters. Messages that do not fit are replaced by one line that counts them. The budget follows the engine that answers: an automatic choice that moves to another engine inside `generate()` gets the conversation built again for it (`promptFor`).

Antigravity takes `system` in its session's system slot (`_meta.antigravity.systemPrompt.append`), which cli-funnel fills on every call, so Pyxis sends it every turn, as it does for Claude Code and Codex.

A session goes on answering by the system prompt it was opened under. Each of Claude Code, Codex and Antigravity was run on 2026-11-20 with a rule in the first system prompt and another rule in the system prompt of a resumed call, and all three kept to the first. So a chat whose session was opened under another system prompt than the chat's has now (a template edited since) is told the current instructions in the message (see [When a session is out of step](#when-a-session-is-out-of-step)), and a lesson's part at another level, whose rules a message cannot replace, opens a session of its own. Whether the instructions travel in the message is decided apart from whether a resumed call also sends the `system` field, which it always does (`keepsFirstSystemPrompt()` in `funnel.ts`).

### When a new session starts

Only when:

- the turn runs on another tool than the stored session's (the student changed the engine, the automatic choice moved on after a limit, or "Answer again with the strongest model" is another tool). Core ends the old row with the reason `tool` and opens a new one;
- the tool no longer holds the stored session. Claude Code says "No conversation found", Codex "no rollout found" and Antigravity "was not found", and `funnel.ts` then sends the same turn again with the whole prompt. The old row ends with `gone`. Any tool that reports another session id than the one it was given is treated the same way, and the turn is sent again with the whole prompt;
- the session belongs to a lesson's part asked under other rules, such as another level (see [Lessons and hand-ins in one session](#lessons-and-hand-ins-in-one-session)). The old row ends with `instructions`.

No session is started over for its size. Claude Code, Codex and Antigravity compact a long session on their own. For Antigravity this was read in the program (agy has a trajectory compaction with its own trigger and a "Conversation was not compacted" message) and no session was run to its limit.

A change of model or effort on the same tool continues the session. This was run on every tool in one session each (Claude Haiku 5.5 to Haiku 4.5, Codex Luna to Terra, Gemini Flash to Gemini 4 Argon): each answered with a word it had been given before the change. The closing of a live process never ends a session. The process closes when the chat is left or deleted, after 10 minutes without a question (`CONVERSATION_IDLE_MS`), when the student changes an engine choice or the app quits, and the next turn resumes by id.

### When a session is out of step

One rule covers everything that can leave a tool's session and the chat on screen apart. A session is **in step** when its last reply was both completed by the model and kept on screen. A turn marks the chat's open sessions out of step when it starts, and one function (`keepSession`) makes a session in step again, once the reply is saved and stays. So a stop, a failure, a regenerate that was not kept (a replacement stopped while its figures were drawn, or an answer that was not stored), a turn that another tool or an API provider answered in its place, a turn that ended with the app, and a session the tool lost all leave it out of step, with no case of their own. What each tool keeps of a stopped turn (Claude Code the question and a stub, Codex the question, Antigravity the question and the start of the reply) does not matter for what is sent next.

The next turn sent to a session that is out of step carries, once, the full context block (whatever hash was stored) and a replay of every message the student sees since the last message the session holds in full (`tool_sessions.synced_to`): the questions, the replies, and a stopped reply as its visible text, marked "stopped, the student saw only this", with one line saying that this, and not anything the model remembers differently, is the conversation. The replay is bounded by the same budget as a handover, newest messages first. Replaying what the tool already holds is harmless.

- A regenerate that fails or is stopped leaves the earlier answer on screen, so the session's `synced_to` goes back to the last reply that completed normally before that question (never to one the student saw cut off, and never forward), and the next turn replays the question and the answer the student sees.
- A chat that Chiedi opens from a seed (a subject, a context) is stored when it is seeded, as any chat, so a file, a subject, a title or a session works on it at once. A chat with no message is not part of any list (`listChats`, `searchChats`), and it is removed when the student leaves it unsent (`chats.leave` with `draft` false, `removeEmptyChat` in `turn.ts`) and at start after the held files are swept (`removeEmptyChats`). It stays when it has a message, when a turn is answering it, when a file is attached in its composer, when a pick is still being attached in the window (`composerHolds`) or when the composer holds text. A pick that reaches core after the chat was removed is refused with `chat-missing` and what it stored goes (`chats.attach`). A question stopped before any text of the answer arrived, in a chat that already existed, is taken back (`takeBackQuestion` in `turn.ts`): its message and file rows go, only the documents it added leave the chat's scope (one the scope already held stays, and so does one an earlier question names), a copy of a photo nothing else names is removed (a file the system will not remove stays for the sweep, and the stop still reaches the window), and its files go back to the composer, which gets the text back, never both. The tool's session may still hold the question, so the session stays out of step and the next turn that resumes it carries one line saying the question was withdrawn and to disregard it and its files (`withdrawQuestion`, kept in `settings` as `chat-withdrawn:<session id>` for each session open at the time, until that session completes a reply or the chat is deleted; a reply from another provider does not clear it). A new chat whose first question was stopped is not stored.
- A new session starts with `synced_to` at the message before the question, so a first turn that is stopped replays the rest later.
- The follow-up and the whole prompt are built in `generate()` for the provider of each attempt (`followUpFor`, `promptFor`), because an automatic choice can move a turn to another tool: whether the instructions travel in the prompt and the size of the replay or handover follow the tool that answers, and the session row records its model.
- A session keeps the instructions it was opened under (`tool_sessions.instructions`, a hash of the chat's system prompt). When the template has changed since, the session is out of step, and on every subscription tool the turn delivers the current instructions in the message, with a line that they replace the earlier ones, and the session's hash is updated by that turn. A session opened before the hash was kept (none stored) is taken to hold the current prompt. API providers and Ollama drop their conversation when the system prompt changes.
- When an API provider or Ollama answers a turn for a chat with an open CLI session, the session stays open and out of step, and when the CLI answers again it is told the exchange.

A message is stored at its turn's start and its reply one millisecond later, and a turn never starts earlier than the last message of its chat, so two turns in one millisecond or a clock that steps back keep their order.

A session is stored the moment the tool names it, so a first turn the student stops leaves a session to continue, for Claude Code, Codex and Antigravity. If a stored session turns out to be lost, the lost-session rule above applies: over ACP agy answers a resume of a conversation it does not hold with "Conversation <id> was not found.", which the same pattern recognises. The whole prompt of a fresh session is built only when it is sent, and a turn that resumes sends the follow-up alone. A caller that stores no session, such as the agent lesson's tool rounds, goes on in the session this process tracked for its key.

### Lessons and hand-ins in one session

A topic's lesson and a quiz hand-in are one session each too, in the same `tool_sessions` store, with the owner `lesson:<topic id>` or `quiz:<attempt id>` (`withSession()` in `src/core/engine/session-call.ts`). The outline is planned in a call of its own, because a session keeps the system prompt it was opened under and the outline's differs from the parts'. The parts of a lesson then go one after the other into the topic's session, and the open answers of a hand-in into the attempt's, so the instructions and the tool's own overhead are paid once and read from its cache for the rest. Only the subscription tools keep these sessions (`cliOnly`); an API or local provider answers each call with the whole message.

The rule is the chat's: a session is in step only with text the tool really received and whose result the app really kept. Every call marks it out of step as it goes out, and the caller makes it in step again (`keep`) only once its result is saved, so a stop, a failure, a reply that was not saved, or a grade that another check saved first leaves it out of step. A part or an answer asked while another is being written in the same session runs beside it as a one-shot call with the whole message, keeps nothing, and leaves the session behind.

- **A lesson's parts.** The state a session is kept at lists, for each written part, the hash of the text the session received, or `summary` for a part it was told about only by its headings and summary (a part another writer saved, or one written before this session). A session holding every part's current text gets only the next part's place and material; any other is told what the lesson holds, with the line that this, and not what it remembers, is right (`partRequest()` in `src/core/study/parts.ts`). A part asked under other rules, such as another level, opens a session of its own and the old row ends with `instructions`.
- **A hand-in's open answers.** Each message stands alone: it holds the question, the reference, the rubric and the answer, and says that earlier answers and grades in the conversation do not count. A lost session or a failed grade needs nothing handed over (`gradeOpen()` in `src/core/study/quizGrading.ts`).

### Other conversations

API providers and Ollama keep their conversation in core's memory. It ends when the chat is left or deleted, has been idle for 10 minutes, carried more than 150,000 characters, when a stopped or failed turn leaves it in an unknown state, or when an API key changes. The next turn starts a new conversation with the whole context. Runs outside a chat that are not saved, such as plans, close their CLI process as soon as they end. A repair of a structured answer outside a conversation sends the whole prompt again, and one inside a conversation continues its session.

Chat turns ask for prompt caching (`cache: true`) on providers that take it, today the Anthropic API. It marks the system prompt and the newest turn, so the next question reads everything before it from the cache. OpenAI, and the CLIs, cache a prompt with the same start on their own.

## Replies in Ask

- **Answer again with the strongest model.** The reply's menu sends `chats.regenerate` with `engine: "strong"`. That turn runs on the plan task's engine, which uses the strong tier, at `high` effort or the nearest level its model lists (`strongestSelection()` in `src/core/engine/selection.ts`). The new reply replaces the old one only once it is saved.
- **A reply cut short.** When the student stops a reply, or the engine fails mid-answer (a dropped connection, a usage limit, a stream that closed early, which CLI Funnel 0.5.0 reports as `stream-truncated`), the text that arrived is saved as a stopped reply, with the failure's message key in `messages.error` when an engine failure cut it (a reply the student stopped has none). A stopped reply also records every passage it was given, with its P-number, in `messages.passages_json`. Both show Continue under the reply, which sends `chats.regenerate` with `resume: true`: the prompt carries those same passages in the same numbering, without a new retrieval, and the saved text, and asks the model to go on from where it stops. The new reply is the saved text plus what it adds, so the citations in the saved part still point to the passages they named. If Continue fails again, the longer text is kept the same way. If it adds nothing, the reply stays as it was. A regenerated reply that fails keeps the earlier reply. Quitting saves it the same way: core keeps every reply being written before it closes the database (`keepUnfinishedReplies` in `src/core/chat/turn.ts`), and a question being answered again gets its earlier reply and cards back. A crash leaves no time for that, so while a reply streams core also keeps a copy of it in the `settings` row `chat-unfinished:<chat id>`, at most every 400 ms, and the next core turns the copy into the same stopped reply when it starts (`recoverUnfinishedReplies`). A crash therefore costs at most the last 400 ms of text. A question being answered again keeps what it needs to put its earlier reply back in `chat-answering-again:<chat id>`. Both rows go when the turn ends.
- **The math check runs after the reply is saved.** The chat template asks for `check` blocks inline after each maths step it states, so most answers carry their own claims. The separate call (`chat.checks`, `solverChecks()` in `src/core/chat/checks.ts`) runs only when the answer states an equation or an integral and has no check block. The engine is looked up only when a check is needed, so a reply saved while no engine is assigned is returned as it is. The call is a model call of its own that the tool does not keep (`persist: false`, except on Antigravity, which cannot), and it runs on the cheapest ready subscription tool for a call that stands alone (`checkSelection()` in `checks.ts`), not necessarily the chat's when the chat is automatic (a chat the student pinned keeps its check on the pinned tool): Claude Code, then Codex, then Antigravity, which comes last because it cannot skip its history. The order follows the overhead each tool adds to a call. A check of two stated equations, with a 960-character system prompt, measured on 2026-11-20: Claude Code 2,191 input tokens (1,516 read from its cache), Antigravity 12,565, Codex 17,340. A chat on a local model or an API key keeps its check where it is, so its text goes to no other provider, and the check of a local model has no fallback, so a failure of the local model never moves the text to a cloud tool. The reply is saved once its figures are drawn (they change the stored text) and returns with `checking: true`. The call then runs in core on that text, tied to the message, and appends its claims to the stored body. Core broadcasts `chats.checks` when it ends, with or without badges. Stop in that chat stops a running check, Regenerate and Continue drop the check of the reply they replace, and deleting the chat stops it. A check that fails or times out (20 s) leaves the reply without badges. A claim the check cannot decide (`state` "none") shows no badge at all: the student sees the claim as written, not a label that says nothing.

## Token usage

`generate()` reports the tokens of every call that returns, schema repairs included, and core writes one `engine_usage` row per call. The row names the chat and message for a chat turn and its math check, and the job and its kind for a call inside a job step (an `AsyncLocalStorage` scope in `src/core/engine/usage.ts`). Calls that report no tokens are not stored. A turn the student stopped is stored when the tool reports tokens for it: Claude Code and Codex do, Antigravity reports none for a cancelled turn. Codex's figure for a stopped turn repeated the previous turn's in one of two stops we ran, so a stopped Codex turn can be over-counted. `inputTokens` includes the tokens read from and written to the prompt cache.

Settings, AI engines shows the tokens each engine sent and received since Monday (`engines.usage`), with the share of input tokens the prompt cache served. Ask shows the chat's total in its top bar (`usage` in `chats.read`), with the breakdown for screen readers and on hover. The number of sessions a chat opened is in `tool_sessions` and `chats.read`.

## Startup and provider detection

Core posts `core-ready` before it looks for any engine. The student's login-shell PATH, where nvm or Homebrew put the CLIs, is read in the background with `$SHELL -ilc` once per launch (`src/core/engine/shell-path.ts`), and CLI Funnel's own blocking lookup is turned off with `CLI_FUNNEL_NO_SHELL_PATH=1`. Detection waits for that PATH; nothing else does.

Main sends the stored API keys right after `core-ready`, and that starts the one provider scan of the launch. Callers that ask for `engines.overview` while a scan runs share it. New keys replace only the API providers, so the funnel keeps the CLI detection and model lists it cached (CLI Funnel caches them for a minute).

### An Antigravity program older than 1.5

cli-funnel 1.0 runs Antigravity over ACP, which `agy` serves from 1.5.0 (`AGY_MIN_VERSION` in `src/core/engine/agy-version.ts`). Pyxis does not run the one-process-per-turn transport it replaced, so an older program cannot be used. The scan reads the version `agy --version` reports and sets `outdated` on the row (`engines.overview`). An outdated tool is installed and may be signed in, but it is not ready: `isReady()` leaves it out of every plan, and `setOutdated()` in `bench.ts` makes `isBenched()` true for it, so an automatic job that chose it moves to the next tool without a call, as for a tool that is not installed. A task the student pinned to a Gemini model does not move, as for any pinned tool. Settings, AI tools lists it under "To connect" with the state "Needs an update" and the line "Gemini needs Antigravity 1.5 or newer. Update the program and Pyxis starts using it again.", with no sign-in button, and the setup step shows the same state and line on its card and in its list (both languages, `engines.state.outdated` and `engines.outdatedLine`). Pyxis never runs `agy update` itself. A version that is missing or unreadable is not taken as too old.

## Templates and schemas

Feature modules own their prompt templates, version constants and Zod output schemas. Lessons include their prompt version in cache identity. Generated content saves provider/model/template/version/grounding provenance. Maps request validated operations rather than evaluating arbitrary patch code; simulation grading saves the actual grading model with checkpoints.

A model call that fails reaches the screen through `generate()`, which turns the failure into an `IpcError` with an `engines.errors.*` message key (signed out, usage limit, not available, invalid choice, CLI error) and the engine's own text as detail. Ask, lessons, quizzes, cards, grading and plans all show that message, and the notice has a Details control. A background job keeps the bare code as its error. Only failures of the engine itself are mapped: CLI Funnel's errors and a lost connection. A reply that cannot be used (`invalid-output`), a cancelled call, any other `IpcError` and a bug in Pyxis pass through unchanged, so each feature keeps its own message for those.

Model capability hints come from the `capabilities` of the [model file](#the-model-file); unknown capabilities show a warning. Hints cannot guarantee runtime access or valid output. Authentication failures map to `engines.errors.refused`; quota, usage or spend limits map to `engines.errors.quota`. The limit CLI Funnel attaches to a failed run decides first; error text is read only for a stated HTTP status (`HTTP 401`, `OpenAI 429: ...`) or whole words, never for bare digits. Settings, Test stops after 90 seconds with `engines.errors.timeout`. The automatic choice compares model versions without the snapshot date, and keeps the current choices when the first scan after a working one finds no signed-in engine, since a sign-in probe that times out reads as signed out. Keep error detail free of credentials and source passages.

The GPT rows are a conservative list checked against the [official vision guide](https://developers.openai.com/api/docs/guides/images-vision) on 2026-10-04 and extended to the 5.x and 6.x families, including dated snapshots. Text-only, audio and unknown model IDs do not receive photo attachments. A chat with a photo whose model the student pinned never moves: a photo that model cannot read is read by local OCR and its text is sent. An automatic chat runs on the model of the same tool that the automatic choice makes for photos, or on the photo task's engine on another tool (never from a local model to a cloud tool), and uses local OCR only when no available tool has one. A provider whose CLI Funnel adapter reports `capabilities.images` false gets no photos either, whatever its model ids look like: the automatic choice never gives it the photo task, and a chat on it reads photos as text. No tool does today: cli-funnel 1.0 takes images over ACP, so Antigravity reads photos. A new family needs a row in the model file's `capabilities`; a new version of a family that a row already matches needs none. The context-size hints are metadata and are not used to budget requests.

To add a feature key:

1. Add it to the feature list in `engine/handlers.ts`, shared IPC validation/types and engine-setting labels in both languages.
2. Give it a tier and weight in `resources/model-tiers.json` and add it to `autoFeatures` in `engine/auto.ts`.
3. Call `selectionFor(db, key)` in the feature and send all turns through `generate()`.
4. Define and validate a schema for structured output. Save prompt version and actual result model in provenance.
5. Add recorded checks for success, repair, rejection and cancellation. Use a durable job when the operation needs restart/retry checkpoints.

CLI-provider login belongs to the installed CLI. API usage is billed by the chosen provider. Do not claim offline model generation just because the database and search index are local.

## Engine and model names on screen

Students never see an engine id or a model id. `useEngineNames()` (`src/renderer/src/lib/useEngineNames.ts`) gives every screen the same label as the model picker, such as "Gemini · Gemini 4 Argon": the engine's display name, then the model's name as the CLI lists it. Core answers `engines.names` from the model lists it already read (`src/core/engine/efforts.ts`), so asking starts no CLI. A model core has not listed yet, such as one on an old quiz result, is shown with `readableModel()` (`src/shared/model-names.ts`), which turns `claude-sonnet-4-6` into "Claude Sonnet 4.6".
