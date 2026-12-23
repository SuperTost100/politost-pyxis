import type Database from "better-sqlite3";
import initSql from "./migrations/0001_init.sql?raw";

/** The columns of `tool_sessions`, in the order the copy lists them; `owner` is `chat_sessions.chat_id`. */
const TOOL_SESSION_COLUMNS = [
  "id",
  "owner",
  "provider",
  "session_id",
  "model",
  "effort",
  "cwd",
  "told",
  "chars",
  "in_step",
  "synced_to",
  "seen",
  "turns",
  "opened_at",
  "last_used_at",
  "ended_at",
  "ended_reason",
  "instructions",
];

/**
 * Migration 37's check that `tool_sessions` holds exactly what `chat_sessions` held: as many rows, and no row of the
 * original without an identical one in the copy (a missing value equals a missing value). Throws otherwise, which rolls
 * the migration back before the old table is dropped.
 */
export function verifyToolSessionsCopy(db: Database.Database): void {
  const original = TOOL_SESSION_COLUMNS.map((column) => (column === "owner" ? "chat_id" : column)).join(", ");
  const copy = TOOL_SESSION_COLUMNS.join(", ");
  const before = db.prepare("SELECT COUNT(*) FROM chat_sessions").pluck().get() as number;
  const after = db.prepare("SELECT COUNT(*) FROM tool_sessions").pluck().get() as number;
  const missing = db
    .prepare(`SELECT COUNT(*) FROM (SELECT ${original} FROM chat_sessions EXCEPT SELECT ${copy} FROM tool_sessions)`)
    .pluck()
    .get() as number;
  if (before !== after || missing > 0) throw new Error("migrate-tool-sessions-copy");
}

const steps = [
  { version: 1, sql: initSql },
  {
    version: 2,
    sql: `ALTER TABLE chats ADD COLUMN scope_json TEXT NOT NULL DEFAULT '[]'`,
  },
  {
    version: 3,
    sql: `ALTER TABLE cards ADD COLUMN passage_id TEXT REFERENCES passages(id) ON DELETE SET NULL`,
  },
  {
    version: 4,
    sql: `ALTER TABLE plans ADD COLUMN exam_at INTEGER;
ALTER TABLE plans ADD COLUMN target REAL NOT NULL DEFAULT 0.75;
ALTER TABLE plans ADD COLUMN style TEXT NOT NULL DEFAULT 'decide';`,
  },
  {
    version: 5,
    sql: `ALTER TABLE messages ADD COLUMN reaction TEXT`,
  },
  {
    version: 6,
    sql: `ALTER TABLE cards ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0`,
  },
  {
    version: 7,
    sql: `ALTER TABLE cards ADD COLUMN seed_key TEXT;
ALTER TABLE cards ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;
UPDATE cards SET seed_key = TRIM(front) WHERE seed_key IS NULL AND grounding = 'sources';`,
  },
  {
    version: 8,
    sql: `ALTER TABLE sources ADD COLUMN origin_url TEXT;
ALTER TABLE sources ADD COLUMN fetched_at INTEGER;
ALTER TABLE item_passages ADD COLUMN stale INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 9,
    sql: `ALTER TABLE messages ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN subject TEXT;`,
  },
  {
    version: 10,
    sql: `ALTER TABLE chats ADD COLUMN context_json TEXT;
ALTER TABLE sources ADD COLUMN library INTEGER NOT NULL DEFAULT 1;`,
  },
  {
    version: 11,
    sql: `ALTER TABLE subjects ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
UPDATE subjects SET position = (SELECT COUNT(*) FROM subjects s WHERE s.name < subjects.name OR (s.name = subjects.name AND s.id < subjects.id));`,
  },
  { version: 12, sql: `ALTER TABLE topics ADD COLUMN tree_json TEXT CHECK (tree_json IS NULL OR json_valid(tree_json));
ALTER TABLE jobs ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0;` },
  // PLAN-13: a rebuild archives topics that match nothing instead of deleting them, so progress history stays attached.
  { version: 13, sql: `ALTER TABLE topics ADD COLUMN archived_at INTEGER;` },
  // PRO-02: one model analysis of a gap's grouped mistakes; both stay null until it lands.
  {
    version: 14,
    sql: `ALTER TABLE gaps ADD COLUMN misconception TEXT;
ALTER TABLE gaps ADD COLUMN severity TEXT CHECK (severity IS NULL OR severity IN ('severe', 'minor'));`,
  },
  // PRO-02 / PRO-08: a distinct misconception is its own gap. `origin` says how a gap opened, `comparison` is 'unchecked'
  // while it could not be compared with its siblings, `merged_into` names the gap that absorbed it, and `gap_answers`
  // links each wrong answer (attempt + question) to the gap it counts for, for ranking and closing.
  {
    version: 15,
    sql: `ALTER TABLE gaps ADD COLUMN origin TEXT NOT NULL DEFAULT 'answers' CHECK (origin IN ('answers', 'flag', 'misconception'));
ALTER TABLE gaps ADD COLUMN comparison TEXT CHECK (comparison IS NULL OR comparison = 'unchecked');
ALTER TABLE gaps ADD COLUMN merged_into TEXT REFERENCES gaps(id) ON DELETE SET NULL;
CREATE TABLE gap_answers (
  gap_id TEXT NOT NULL REFERENCES gaps(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  PRIMARY KEY (gap_id, attempt_id, question_id)
);
CREATE INDEX gap_answers_attempt ON gap_answers (attempt_id, question_id);`,
  },
  // A free PoliTost book remembers which catalog book and version it is, so a newer version can be offered in place.
  // Books imported before this are linked when the catalog is next read, by their package's SHA-256.
  {
    version: 16,
    sql: `ALTER TABLE sources ADD COLUMN catalog_id TEXT;
ALTER TABLE sources ADD COLUMN catalog_version TEXT;`,
  },
  // Indexes for the hot lookups (latest card review, events by topic or item) and for every foreign-key child column
  // that had none, so a delete or cascade finds its rows without scanning the child table.
  {
    version: 17,
    sql: `CREATE INDEX card_reviews_card ON card_reviews(card_id, reviewed_at);
CREATE INDEX learning_events_topic ON learning_events(topic_id, kind);
CREATE INDEX learning_events_item ON learning_events(item_id, kind);
CREATE INDEX passages_document ON passages(document_id);
CREATE INDEX attempt_answers_attempt ON attempt_answers(attempt_id);
CREATE INDEX cards_plan ON cards(plan_id, topic_id);
CREATE INDEX items_plan ON items(plan_id, kind);
CREATE INDEX topics_plan ON topics(plan_id, position);
CREATE INDEX jobs_kind ON jobs(kind);
CREATE INDEX sources_subject ON sources(subject_id);
CREATE INDEX exercises_smartbook ON exercises(smartbook_id);
CREATE INDEX exercises_passage ON exercises(passage_id);
CREATE INDEX plans_subject ON plans(subject_id);
CREATE INDEX plan_sources_source ON plan_sources(source_id);
CREATE INDEX topics_parent ON topics(parent_id);
CREATE INDEX topic_passages_passage ON topic_passages(passage_id);
CREATE INDEX path_nodes_plan ON path_nodes(plan_id);
CREATE INDEX path_nodes_topic ON path_nodes(topic_id);
CREATE INDEX items_topic ON items(topic_id);
CREATE INDEX item_passages_passage ON item_passages(passage_id);
CREATE INDEX cards_topic ON cards(topic_id);
CREATE INDEX cards_passage ON cards(passage_id);
CREATE INDEX attempts_plan ON attempts(plan_id);
CREATE INDEX attempts_item ON attempts(item_id);
CREATE INDEX gaps_plan ON gaps(plan_id);
CREATE INDEX gaps_topic ON gaps(topic_id);
CREATE INDEX gaps_merged_into ON gaps(merged_into);
CREATE INDEX gap_items_item ON gap_items(item_id);
CREATE INDEX maps_plan ON maps(plan_id);
CREATE INDEX maps_topic ON maps(topic_id);
CREATE INDEX message_passages_passage ON message_passages(passage_id);
CREATE INDEX attachments_message ON attachments(message_id);`,
  },
  // The card browser searches a folded copy of each card's text. Core fills it for rows where it is NULL: new cards,
  // cards whose front or back changed (the trigger clears it) and every card the first time after this migration.
  {
    version: 18,
    sql: `ALTER TABLE cards ADD COLUMN search_text TEXT;
CREATE INDEX cards_search_pending ON cards(id) WHERE search_text IS NULL;
CREATE TRIGGER cards_search_stale AFTER UPDATE OF front, back ON cards BEGIN
  UPDATE cards SET search_text = NULL WHERE id = new.id;
END;`,
  },
  // Images of the figures an answer drew in the Python sandbox, by figure key, as PNG data URLs.
  {
    version: 19,
    sql: `ALTER TABLE messages ADD COLUMN figures_json TEXT CHECK (figures_json IS NULL OR json_valid(figures_json));`,
  },
  // Past exams: a source can be attached to a plan as one of its past papers. `role` says which, and `paper_json` holds
  // what the model read from the paper (questions, types, points, duration). Everything that builds the plan from its
  // sources reads `role = 'material'` only, so a past paper never becomes a topic, a lesson or a citation.
  {
    version: 20,
    sql: `ALTER TABLE plan_sources ADD COLUMN role TEXT NOT NULL DEFAULT 'material' CHECK (role IN ('material', 'past_paper'));
ALTER TABLE plan_sources ADD COLUMN paper_json TEXT CHECK (paper_json IS NULL OR json_valid(paper_json));`,
  },
  // `messages.error` is the message key of the engine failure that cut a reply short, and `messages.passages_json` the
  // passages a stopped reply was written with, for Continue. `engine_usage` is one row per model
  // call with its tokens and the chat message or job it was for. The ids are plain text, so a deleted chat's or a
  // replaced reply's tokens still count in the week they were used.
  {
    version: 21,
    sql: `ALTER TABLE messages ADD COLUMN error TEXT;
ALTER TABLE messages ADD COLUMN passages_json TEXT CHECK (passages_json IS NULL OR json_valid(passages_json));
CREATE TABLE engine_usage (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  kind TEXT,
  chat_id TEXT,
  message_id TEXT,
  job_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX engine_usage_at ON engine_usage(at);
CREATE INDEX engine_usage_chat ON engine_usage(chat_id);
CREATE INDEX engine_usage_job ON engine_usage(job_id);`,
  },
  // A plan holds several exam sessions (a written and an oral part). plans.exam_at stays as the derived next exam date,
  // so countdowns, scheduling and the path keep reading one column. A plan's existing exam_at becomes its first session,
  // with the plan's id as the session id so the calendar event keeps its UID. A date after year 9999, which an older version accepted, is cut to the latest a session can hold. archived_at sets a finished exam aside.
  {
    version: 22,
    sql: `CREATE TABLE plan_sessions (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  date INTEGER NOT NULL,
  time TEXT CHECK (time IS NULL OR time GLOB '[0-2][0-9]:[0-5][0-9]'),
  place TEXT,
  label TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX plan_sessions_plan ON plan_sessions(plan_id, date);
INSERT INTO plan_sessions (id, plan_id, date, created_at)
  SELECT id, id, MIN(exam_at, 253402163999999), COALESCE(updated_at, created_at) FROM plans WHERE exam_at IS NOT NULL;
ALTER TABLE plans ADD COLUMN archived_at INTEGER;`,
  },
  // Which engine answered when the one Pyxis chose refused the call, so the jobs list can say so on the finished job.
  {
    version: 23,
    sql: `ALTER TABLE jobs ADD COLUMN fallback_json TEXT CHECK (fallback_json IS NULL OR json_valid(fallback_json));`,
  },
  // Linked folders, read in place. A folder is one of the student's own folders: in `root` mode each subfolder is a
  // subject, in `subject` mode the folder is one. `linked_subfolders` maps a first-level subfolder ('' for the folder
  // itself) to its subject, or marks it skipped. `linked_files` is one file Pyxis read from there, with the size, time
  // and SHA-256 (`content_hash`, which names no stored blob) it had then, and the source that holds its text. Its
  // source_id turns NULL when the source is deleted, so the file is not read again. Only new tables: nothing that
  // existed before changes.
  {
    version: 24,
    sql: `CREATE TABLE linked_folders (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK (mode IN ('root', 'subject')),
  detection TEXT CHECK (detection IS NULL OR detection IN ('ai', 'names')),
  cut_json TEXT CHECK (cut_json IS NULL OR json_valid(cut_json)),
  confirmed_at INTEGER,
  synced_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE linked_subfolders (
  folder_id TEXT NOT NULL REFERENCES linked_folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
  suggested TEXT,
  kinds_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(kinds_json)),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
  PRIMARY KEY (folder_id, name)
);
CREATE INDEX linked_subfolders_subject ON linked_subfolders(subject_id);
CREATE TABLE linked_files (
  folder_id TEXT NOT NULL REFERENCES linked_folders(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  subfolder TEXT NOT NULL,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  content_hash TEXT,
  missing_at INTEGER,
  PRIMARY KEY (folder_id, rel_path)
);
CREATE UNIQUE INDEX linked_files_source ON linked_files(source_id) WHERE source_id IS NOT NULL;`,
  },
  // Linked folders read in full. A file a look finds is recorded first and read later, a window at a time, so a folder
  // of tens of thousands of files never fills the job queue: `pending` is 1 for a file waiting for its first reading
  // (no source yet) and 2 for a changed file waiting to be read again. `sorted_at` is when the AI tool was asked which
  // subject a file lying loose at the top of a study folder belongs to. Rows that existed keep pending 0.
  {
    version: 25,
    sql: `ALTER TABLE linked_files ADD COLUMN pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1, 2));
ALTER TABLE linked_files ADD COLUMN sorted_at INTEGER;
CREATE INDEX linked_files_pending ON linked_files(folder_id) WHERE pending > 0;
CREATE INDEX linked_files_gone ON linked_files(size)
  WHERE missing_at IS NOT NULL AND source_id IS NOT NULL AND content_hash IS NOT NULL;`,
  },
  // A map belongs to a subject, and only optionally to an exam topic. `maps.plan_id` becomes nullable, which SQLite can
  // only do by rebuilding the table; nothing references `maps`, so the rows move as they are. Each row takes its
  // exam's subject (NULL when the exam has none). A row of a whole subject has no plan and no topic, and a subject
  // has at most one. The two triggers keep a topic map's subject equal to its exam's, whichever code writes either.
  {
    version: 26,
    sql: `CREATE TABLE maps_next (
  id TEXT PRIMARY KEY,
  subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
  plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  graph_json TEXT NOT NULL CHECK (json_valid(graph_json)),
  engine_provider TEXT,
  model_id TEXT,
  model_source TEXT CHECK (model_source IS NULL OR model_source IN ('reported', 'selected')),
  prompt_template TEXT,
  prompt_version TEXT,
  grounding TEXT CHECK (grounding IS NULL OR grounding IN ('sources', 'mixed', 'general')),
  created_at INTEGER NOT NULL
);
INSERT INTO maps_next (id, subject_id, plan_id, topic_id, graph_json, engine_provider, model_id, model_source,
    prompt_template, prompt_version, grounding, created_at)
  SELECT m.id, p.subject_id, m.plan_id, m.topic_id, m.graph_json, m.engine_provider, m.model_id, m.model_source,
    m.prompt_template, m.prompt_version, m.grounding, m.created_at
  FROM maps m LEFT JOIN plans p ON p.id = m.plan_id;
DROP TABLE maps;
ALTER TABLE maps_next RENAME TO maps;
CREATE INDEX maps_plan ON maps(plan_id);
CREATE INDEX maps_topic ON maps(topic_id);
CREATE INDEX maps_subject ON maps(subject_id);
CREATE UNIQUE INDEX maps_whole_subject ON maps(subject_id) WHERE plan_id IS NULL AND topic_id IS NULL;
CREATE TRIGGER maps_take_plan_subject AFTER INSERT ON maps WHEN new.plan_id IS NOT NULL BEGIN
  UPDATE maps SET subject_id = (SELECT subject_id FROM plans WHERE id = new.plan_id) WHERE id = new.id;
END;
CREATE TRIGGER plans_subject_to_maps AFTER UPDATE OF subject_id ON plans BEGIN
  UPDATE maps SET subject_id = new.subject_id WHERE plan_id = new.id;
END;`,
  },
  // Importing a file looks its hash up among the files a linked folder reads in place. A scan does it for up to 2,000
  // files in a row, so the lookup has its own index, narrowed to the rows that lookup reads.
  {
    version: 27,
    sql: `CREATE INDEX linked_files_hash ON linked_files(content_hash) WHERE content_hash IS NOT NULL AND missing_at IS NULL;`,
  },
  // A flashcard belongs to a subject, and only optionally to an exam. `cards.plan_id` becomes nullable, which needs a
  // rebuilt table. `card_reviews` references `cards`, so this step runs with foreign keys off (see `migrate`): with
  // them on, dropping the old table would delete every review through the cascade. Each row keeps its id, its rowid
  // (the tie-break of the review order) and every column; `subject_id` is its exam's subject, NULL when the exam has
  // none. A card with a topic has an exam. The triggers keep an exam's cards on the exam's subject, as for maps.
  {
    version: 28,
    foreignKeysOff: { check: ["cards", "card_reviews"] },
    sql: `CREATE TABLE cards_next (
  id TEXT PRIMARY KEY,
  plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  front TEXT NOT NULL,
  back TEXT NOT NULL,
  engine_provider TEXT,
  model_id TEXT,
  model_source TEXT CHECK (model_source IS NULL OR model_source IN ('reported', 'selected')),
  prompt_template TEXT,
  prompt_version TEXT,
  grounding TEXT CHECK (grounding IS NULL OR grounding IN ('sources', 'mixed', 'general')),
  created_at INTEGER NOT NULL,
  passage_id TEXT REFERENCES passages(id) ON DELETE SET NULL,
  suspended INTEGER NOT NULL DEFAULT 0,
  seed_key TEXT,
  removed INTEGER NOT NULL DEFAULT 0,
  search_text TEXT,
  subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
  CHECK (topic_id IS NULL OR plan_id IS NOT NULL)
);
INSERT INTO cards_next (rowid, id, plan_id, topic_id, front, back, engine_provider, model_id, model_source,
    prompt_template, prompt_version, grounding, created_at, passage_id, suspended, seed_key, removed, search_text,
    subject_id)
  SELECT c.rowid, c.id, c.plan_id, c.topic_id, c.front, c.back, c.engine_provider, c.model_id, c.model_source,
    c.prompt_template, c.prompt_version, c.grounding, c.created_at, c.passage_id, c.suspended, c.seed_key, c.removed,
    c.search_text, p.subject_id
  FROM cards c LEFT JOIN plans p ON p.id = c.plan_id;
DROP TABLE cards;
ALTER TABLE cards_next RENAME TO cards;
CREATE INDEX cards_plan ON cards(plan_id, topic_id);
CREATE INDEX cards_topic ON cards(topic_id);
CREATE INDEX cards_passage ON cards(passage_id);
CREATE INDEX cards_subject ON cards(subject_id, plan_id);
CREATE INDEX cards_search_pending ON cards(id) WHERE search_text IS NULL;
CREATE TRIGGER cards_search_stale AFTER UPDATE OF front, back ON cards BEGIN
  UPDATE cards SET search_text = NULL WHERE id = new.id;
END;
CREATE TRIGGER cards_take_plan_subject AFTER INSERT ON cards WHEN new.plan_id IS NOT NULL BEGIN
  UPDATE cards SET subject_id = (SELECT subject_id FROM plans WHERE id = new.plan_id) WHERE id = new.id;
END;
CREATE TRIGGER cards_follow_plan AFTER UPDATE OF plan_id ON cards WHEN new.plan_id IS NOT NULL BEGIN
  UPDATE cards SET subject_id = (SELECT subject_id FROM plans WHERE id = new.plan_id) WHERE id = new.id;
END;
CREATE TRIGGER plans_subject_to_cards AFTER UPDATE OF subject_id ON plans BEGIN
  UPDATE cards SET subject_id = new.subject_id WHERE plan_id = new.id;
END;`,
  },
  // Files added from the Library get a subject chosen by Pyxis, once (`sources.subject_sort`). NULL for every source
  // that existed before, so nothing already in the Library is sorted.
  {
    version: 29,
    sql: `ALTER TABLE sources ADD COLUMN subject_sort TEXT
  CHECK (subject_sort IS NULL OR subject_sort IN ('waiting', 'sorted', 'created', 'unsure', 'no-ai', 'manual'));
CREATE INDEX sources_subject_sort ON sources(subject_sort) WHERE subject_sort IN ('waiting', 'created', 'unsure', 'no-ai');`,
  },
  // Importing a file looks its hash up among the stored originals, once per file and up to 2,000 files in a scan, and
  // `sources.blob_sha` had no index, so each look read the whole table. Only rows that hold a stored original are
  // indexed: a link, a pasted text or a book read in place has none. The step only adds the index.
  {
    version: 30,
    sql: `CREATE INDEX sources_blob_sha ON sources(blob_sha) WHERE blob_sha IS NOT NULL;`,
  },
  // The kind of a file the student chose from its menu ("Tipo"), one of `FILE_KINDS` in src/shared/file-kind.ts. NULL
  // for every source, and for any file whose kind the rules decide: the computed kind is never stored. No CHECK, so a
  // later kind needs no rebuilt table; core reads a value it does not know as no choice.
  {
    version: 31,
    sql: `ALTER TABLE sources ADD COLUMN chosen_kind TEXT;`,
  },
  // A topic's lesson in short parts. `lesson_outlines` is the plan of a topic's parts, at most one live per topic
  // (`retired_at` NULL); `passage_key` is the SHA-256 of the topic's sorted passage ids when it was planned, and
  // `origin` says whether the model, the fallback in code or no planning at all ('single') cut it. `lesson_parts` is one
  // part in reading order, the recap last; its passages are JSON rather than a link table, because a plan of unwritten
  // parts must never stop a source from being removed. A written part is an ordinary `lesson` item named by `item_id`.
  // `write_failed_at` is when the part's last write failed or was cancelled, kept until a write succeeds or the student
  // asks again, so a part does not go back to being written in the background once its failed job is dismissed.
  // Only new tables: every lesson, event, card and plan that existed reads as before.
  {
    version: 32,
    sql: `CREATE TABLE lesson_outlines (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  passage_key TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('model', 'fallback', 'single')),
  wording TEXT CHECK (wording IS NULL OR wording IN ('simple', 'balanced', 'technical')),
  replaces_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  engine_provider TEXT,
  model_id TEXT,
  model_source TEXT CHECK (model_source IS NULL OR model_source IN ('reported', 'selected')),
  prompt_template TEXT,
  prompt_version TEXT,
  grounding TEXT CHECK (grounding IS NULL OR grounding IN ('sources', 'mixed', 'general')),
  created_at INTEGER NOT NULL,
  retired_at INTEGER
);
CREATE INDEX lesson_outlines_plan ON lesson_outlines(plan_id);
CREATE INDEX lesson_outlines_topic ON lesson_outlines(topic_id);
CREATE UNIQUE INDEX lesson_outlines_live ON lesson_outlines(topic_id) WHERE retired_at IS NULL;
CREATE INDEX lesson_outlines_replaces ON lesson_outlines(replaces_item_id) WHERE replaces_item_id IS NOT NULL;
CREATE TABLE lesson_parts (
  id TEXT PRIMARY KEY,
  outline_id TEXT NOT NULL REFERENCES lesson_outlines(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('part', 'recap')),
  title TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  passage_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(passage_ids_json)),
  minutes INTEGER NOT NULL CHECK (minutes BETWEEN 1 AND 30),
  item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  summary TEXT,
  done_at INTEGER,
  write_failed_at INTEGER CHECK (write_failed_at IS NULL OR typeof(write_failed_at) = 'integer'),
  UNIQUE (outline_id, position)
);
CREATE INDEX lesson_parts_item ON lesson_parts(item_id) WHERE item_id IS NOT NULL;`,
  },
  // The seconds a flashcard review took, so Oggi can count the day's flashcard time. NULL for every review made before
  // this step and for imported ones: they count as no minutes. The index serves "the reviews of today".
  {
    version: 33,
    sql: `ALTER TABLE card_reviews ADD COLUMN seconds INTEGER CHECK (seconds IS NULL OR seconds >= 0);
CREATE INDEX card_reviews_day ON card_reviews(reviewed_at);`,
  },
  // The tool session a chat continues, so one Pyxis chat stays one chat in the student's Claude, ChatGPT, Cursor or
  // Gemini history. A chat has at most one open row (`ended_at` null); a row ends when the chat moves to another tool or
  // the tool no longer knows the session, and the next turn opens a new one. `told` is the hash of the context block the
  // session last received, `chars` what has been sent into it, and `cwd` the folder the tool keyed the session by.
  // `in_step` is 1 after a turn that completed normally on the session and 0 from the start of any turn until one does, and `synced_to` is the last message the session holds in full, so a session out of step is told what the student sees since it. `seen` is 1 once Cursor's own folder was seen to hold the chat. The rows of a chat also count how many sessions it opened.
  {
    version: 34,
    sql: `CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  cwd TEXT NOT NULL,
  told TEXT,
  chars INTEGER NOT NULL DEFAULT 0,
  in_step INTEGER NOT NULL DEFAULT 1,
  synced_to TEXT,
  seen INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  ended_at INTEGER,
  ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('tool', 'gone', 'long'))
);
CREATE INDEX chat_sessions_chat ON chat_sessions(chat_id, opened_at);`,
  },
  // The hash of the chat's system prompt a tool session was opened under. Cursor Agent and Antigravity carry it inside the
  // first prompt, so a session keeps it for good, and a turn on a session with another hash delivers the current one.
  { version: 35, sql: `ALTER TABLE chat_sessions ADD COLUMN instructions TEXT` },
  // The files a message carried, shown with it. A row with a `kind` is one file: its name and size as picked, and for a
  // document the id of the hidden source that holds its text (no foreign key: a source that is gone reads as a file that can no longer be opened). `recognised` is the text local OCR read from a photo for a model
  // that cannot see images, kept apart from the message body. Rows made before this step have none of these and stay as
  // they are. `held_files` records every file attached in a composer and not yet sent, from the moment it is attached: its
  // draft (a chat id, or empty for a new chat), the hidden source or the stored photo, the extracted-text file of its
  // import and its state, so every cleanup can ask the database whether a source or a file is still wanted.
  {
    version: 36,
    sql: `ALTER TABLE attachments ADD COLUMN name TEXT;
ALTER TABLE attachments ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('photo', 'document'));
ALTER TABLE attachments ADD COLUMN size INTEGER;
ALTER TABLE attachments ADD COLUMN source_id TEXT;
ALTER TABLE attachments ADD COLUMN recognised TEXT;
CREATE TABLE held_files (
  id TEXT PRIMARY KEY,
  draft TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'document')),
  size INTEGER NOT NULL,
  ext TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'reading' CHECK (state IN ('reading', 'ready', 'failed', 'needs-data')),
  error TEXT,
  source_id TEXT,
  blob_sha TEXT,
  extracted_sha TEXT,
  /** The question that carries it, once that is stored: what finishes with the question, so Try again can let it go. */
  message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX held_files_draft ON held_files(draft);`,
  },
  // The tool session a chat continues is now also the session of a lesson's parts and of a quiz hand-in, so the table is
  // keyed by an owner that is not always a chat: a chat's id, `lesson:<topic id>` or `quiz:<attempt id>`. The rows of
  // `chat_sessions` are copied into `tool_sessions` (`chat_id` becomes `owner`), the copy is checked against the original
  // row by row and column by column (`verify`), and only then is the old table dropped (`then`), all in the migration's
  // one transaction, so a copy that is not the same rolls everything back with `chat_sessions` as it was. A trigger on each
  // owner's table takes the place of the chat's foreign key.
  {
    version: 37,
    sql: `CREATE TABLE tool_sessions (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  cwd TEXT NOT NULL,
  told TEXT,
  chars INTEGER NOT NULL DEFAULT 0,
  in_step INTEGER NOT NULL DEFAULT 1,
  synced_to TEXT,
  seen INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  ended_at INTEGER,
  ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('tool', 'gone', 'long', 'instructions')),
  instructions TEXT
);
INSERT INTO tool_sessions (${TOOL_SESSION_COLUMNS.join(", ")})
  SELECT ${TOOL_SESSION_COLUMNS.map((column) => (column === "owner" ? "chat_id" : column)).join(", ")} FROM chat_sessions;`,
    verify: verifyToolSessionsCopy,
    then: `DROP TABLE chat_sessions;
CREATE INDEX tool_sessions_owner ON tool_sessions(owner, opened_at);
CREATE TRIGGER chats_drop_sessions AFTER DELETE ON chats BEGIN
  DELETE FROM tool_sessions WHERE owner = OLD.id;
END;
CREATE TRIGGER topics_drop_sessions AFTER DELETE ON topics BEGIN
  DELETE FROM tool_sessions WHERE owner = 'lesson:' || OLD.id;
END;
CREATE TRIGGER attempts_drop_sessions AFTER DELETE ON attempts BEGIN
  DELETE FROM tool_sessions WHERE owner = 'quiz:' || OLD.id;
END;`,
  },
  // What a Pyxis tool did during a chat reply (`src/core/tools`), shown in the reply where the model called it. The reply
  // names the row in a ```pyxis-tool block; `message_id` is set once the reply is saved. `data_json` is the tool's own
  // record (for flashcards: the ids of the cards it created). `undone_json` lists what «Annulla» took away, so «Ripristina»
  // brings back exactly those; null while the result stands. The cards themselves stay in `cards`.
  // `tool_sessions.tools` says the session was opened with Pyxis's tools attached: a session that began without them does
  // not reliably use them (Antigravity never did), so it is not resumed once they attach (`chat/turn.ts`). Every session
  // stored before this step began without them.
  {
    version: 38,
    sql: `CREATE TABLE chat_tool_results (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id TEXT,
  tool TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  undone_json TEXT CHECK (undone_json IS NULL OR json_valid(undone_json)),
  created_at INTEGER NOT NULL
);
CREATE INDEX chat_tool_results_message ON chat_tool_results(chat_id, message_id);
ALTER TABLE tool_sessions ADD COLUMN tools INTEGER NOT NULL DEFAULT 0;`,
  },
  // The student's answer to a practice question in a chat reply (a ```pyxis-question block, `shared/chat-blocks.ts`), by
  // the question's id. It is the reply's own state, kept so the answer is there when the chat is opened again; nothing
  // that grades, counts or schedules study reads it.
  {
    version: 39,
    sql: `CREATE TABLE chat_question_answers (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  pick INTEGER NOT NULL CHECK (pick >= 0),
  answered_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, question_id)
);`,
  },
  // A reply whose turn read the student's own results (the chat's `read_progress` tool), so its text and its charts may
  // hold their grades. Such a reply is left out of the conversation handed to a tool the student has not confirmed the
  // notice naming results for (`chat/turn.ts`, `historyText`).
  { version: 40, sql: `ALTER TABLE messages ADD COLUMN results INTEGER NOT NULL DEFAULT 0;` },
  // The chat's proposal that removed a card (`tools/proposeDelete.ts`), so its «Annulla» brings back only the cards it
  // removed. Any later change of `removed` that does not name a proposal (a restore or a delete by hand) clears it.
  {
    version: 41,
    sql: `ALTER TABLE cards ADD COLUMN removed_by TEXT;
CREATE TRIGGER cards_removed_by_clear AFTER UPDATE OF removed ON cards
  WHEN old.removed_by IS NOT NULL AND new.removed_by IS old.removed_by BEGIN
  UPDATE cards SET removed_by = NULL WHERE id = new.id;
END;`,
  },
  // The files an import still has to add (`sources/lost-imports.ts`), written when it starts and ticked off one by one, so
  // a shutdown in the middle leaves the ones it lost. `path` is the file as it was picked and `real_path` where it led,
  // both checked by core before they are stored. `later` is set once the student moved the offer to Attività. A batch
  // goes with its last waiting file, so an import that ran to its end leaves nothing here.
  {
    version: 42,
    sql: `CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  folder TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  later INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE import_files (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  path TEXT NOT NULL,
  real_path TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'added', 'failed')),
  source_id TEXT,
  error TEXT
);
CREATE INDEX import_files_batch ON import_files(batch_id, position);`,
  },
  // The concrete case a lesson's parts return to, as its outline named it. NULL for every outline planned before it, and
  // for one cut by code or a reply that named none: its parts are written without one.
  { version: 43, sql: `ALTER TABLE lesson_outlines ADD COLUMN thread TEXT;` },
] satisfies Array<{
  version: number;
  sql: string;
  /** Runs after `sql` and before `then`, in the same transaction; throws to roll the whole migration back. */
  verify?: (db: Database.Database) => void;
  /** Runs after `verify`: what must not happen until the copy `sql` made is known to be whole. */
  then?: string;
  foreignKeysOff?: { check: string[] };
}>;

/** The newest schema version this build knows. */
export const SCHEMA_VERSION = steps.at(-1)!.version;

/** One broken reference as `foreign_key_check` reports it, named by the column that holds it. */
type Violation = { table: string; rowid: number | null; parent: string; column: string };

/**
 * The broken references of these tables. A reference is told apart by its table, row, parent table and column rather
 * than by the check's constraint index, which shifts when a rebuilt table gains a foreign key.
 */
function violationsOf(db: Database.Database, tables: string[]): Violation[] {
  return tables.flatMap((table) => {
    const columns = new Map(
      (db.pragma(`foreign_key_list(${table})`) as Array<{ id: number; from: string }>).map((key) => [key.id, key.from]),
    );
    return (
      db.pragma(`foreign_key_check(${table})`) as Array<{
        table: string;
        rowid: number | null;
        parent: string;
        fkid: number;
      }>
    ).map((row) => ({
      table: row.table,
      rowid: row.rowid,
      parent: row.parent,
      column: columns.get(row.fkid) ?? String(row.fkid),
    }));
  });
}

const violationKey = (v: Violation) => `${v.table}\n${v.rowid}\n${v.parent}\n${v.column}`;

/**
 * Brings the database up to `target` (the newest version by default; tests pass an older one to build a workspace as
 * an earlier release left it). All pending steps run in one transaction.
 *
 * A step that rebuilds a table other tables reference follows SQLite's procedure for it: foreign keys are switched off
 * before the transaction, since the pragma does nothing inside one and a DROP TABLE with them on runs the ON DELETE
 * actions of the referencing rows. The step names the tables whose references are checked before and after it. A
 * reference the rebuild broke rolls the whole migration back before foreign keys are switched on again. One that was
 * already broken stays as it is, because this upgrade did not cause it and refusing to start would lock the owner out of
 * their data; it is noted once in the log, with counts and no row content.
 */
export function migrate(db: Database.Database, target = SCHEMA_VERSION): void {
  const current = db.pragma("user_version", { simple: true });
  const version = typeof current === "number" ? current : 0;
  // A newer Pyxis wrote this workspace. Running on a schema this build does not know could damage it.
  if (version > SCHEMA_VERSION) throw new Error("workspace-newer");
  const pending = steps.filter((step) => step.version > version && step.version <= target);
  if (pending.length === 0) return;
  const keysOff = pending.some((step) => "foreignKeysOff" in step);
  const keysWereOn = db.pragma("foreign_keys", { simple: true }) === 1;
  if (keysOff && keysWereOn) {
    if (db.inTransaction) throw new Error("migrate-in-transaction");
    db.pragma("foreign_keys = OFF");
    if (db.pragma("foreign_keys", { simple: true }) !== 0) throw new Error("migrate-foreign-keys");
  }
  const old: Violation[] = [];
  try {
    const apply = db.transaction(() => {
      for (const step of pending) {
        const tables = "foreignKeysOff" in step && step.foreignKeysOff ? step.foreignKeysOff.check : [];
        const before = violationsOf(db, tables);
        db.exec(step.sql);
        if ("verify" in step) step.verify?.(db);
        if ("then" in step && step.then) db.exec(step.then);
        const known = new Set(before.map(violationKey));
        const added = violationsOf(db, tables).find((violation) => !known.has(violationKey(violation)));
        if (added) throw new Error(`migrate-broken-references:${added.table}`);
        old.push(...before);
        db.pragma(`user_version = ${step.version}`);
      }
    });
    apply();
  } finally {
    if (keysOff && keysWereOn) db.pragma("foreign_keys = ON");
  }
  if (old.length > 0) {
    const counts = new Map<string, number>();
    for (const violation of old) {
      const key = `${violation.table}.${violation.column} -> ${violation.parent}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    console.warn(
      `pyxis-core: the workspace already held ${old.length} broken reference(s) before this upgrade and they were left as they are (${[...counts].map(([key, count]) => `${key}: ${count}`).join(", ")})`,
    );
  }
}
