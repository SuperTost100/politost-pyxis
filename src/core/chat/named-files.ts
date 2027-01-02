import type Database from "better-sqlite3";
import { latestDocument } from "../sources/documents";
import { hitOf, retrieveWithModel, topicWords, type Embedder, type PassageHit, type PassageRow } from "../sources/retrieve";
import { readingOrder } from "../sources/smartbook";
import { filePassages, spread } from "../maps/subject-sources";
import { REFERRING, refersBack } from "./follow-up";
import { sourceSubjects, telling, tokensOf, topicStems, wordsOf, type Token } from "./subject";

/** A file of the student's material, by the name they see and the subject it belongs to. */
export type NamedFile = { id: string; title: string; subject: string | null };

/** What the words of a message say about the student's files. */
export type FilesNamed = {
  /** The files the message names as files: "nel file X", "«X»", "X.pdf". */
  files: NamedFile[];
  /** The files a name fits when it fits several and nothing says which: the reply asks. */
  unclear: NamedFile[];
  /** Files whose whole title of two words or more is in the message, which may only be its topic ("la conduzione elettrica"). */
  said: NamedFile[];
  /** The message without the names of `files`, so what it asks about them is left. */
  rest: string;
};

/** Words that say a file is meant, and may be followed by the start of its title or a part of it. */
const FILE_WORDS = new Set(["file", "files", "documento", "documenti", "document", "documents", "pdf", "docx", "pptx"]);
/** Words that say a file is meant only when a whole title follows: "il libro di fisica" can be any book. */
const BOOK_WORDS = new Set([
  "libro", "libri", "dispensa", "dispense", "slide", "slides", "appunti", "lezione", "word", "powerpoint", "presentazione",
  "book", "notes", "handout", "lecture", "presentation",
]);
/** Words that may stand between those and the title: "il file della lezione", "the file called". */
const BETWEEN = new Set([
  "di", "del", "dello", "della", "dell", "dei", "degli", "delle", "su", "sul", "sullo", "sulla", "sull", "sui", "sugli", "sulle", "il", "lo",
  "la", "l", "i", "gli", "le", "che", "si", "chiama", "chiamato", "chiamata", "intitolato", "intitolata", "nome", "of", "on",
  "about", "the", "called", "named", "titled",
]);
const JOINS = new Set(["e", "ed", "o", "and", "or"]);
const EXTENSION = /\.(pdf|docx?|pptx?|md|txt|epub|html?|odt|rtf)$/i;
/** What may stand between a file word and a title: spaces, a quote, a colon or an apostrophe, never the end of a clause. */
const CLOSE = /^[\s"“”«»:'’([-]*$/;

/** A title said in the message, or a part of one after "file": the tokens it covers, and the files it fits. */
type Mention = { from: number; to: number; files: NamedFile[]; marked: boolean };

const titleWords = (title: string) => wordsOf(title.replace(EXTENSION, ""));
/** Where the words stand in a row. */
const places = (words: readonly string[], within: readonly string[]) =>
  words.length ? within.flatMap((_, at) => (words.every((word, i) => within[at + i] === word) ? [at] : [])) : [];

/** The files a question can name: the Library's, and those only an exam holds. The same file held twice counts once. */
function nameable(db: Database.Database): NamedFile[] {
  const rows = db
    .prepare(
      `SELECT id, title, blob_sha AS sha FROM sources s
        WHERE status = 'ready' AND (library = 1 OR EXISTS (SELECT 1 FROM plan_sources ps WHERE ps.source_id = s.id AND ps.role = 'material'))
        ORDER BY library DESC, title COLLATE NOCASE, id`,
    )
    .all() as Array<{ id: string; title: string; sha: string | null }>;
  const shas = new Set<string>();
  const files = rows.filter(({ sha }) => sha === null || (!shas.has(sha) && shas.add(sha)));
  const subjects = sourceSubjects(db, files.map((file) => file.id));
  return files.map(({ id, title }) => ({ id, title, subject: subjects.get(id) ?? null }));
}

/** The place of the file word a title starting at `from` belongs to, or -1. */
function fileWordBefore(tokens: readonly Token[], from: number, words: (word: string) => boolean): number {
  for (let at = from; at > 0 && from - at <= 4; at -= 1) {
    if (!CLOSE.test(tokens[at]!.gap)) return -1;
    if (words(tokens[at - 1]!.word)) return at - 1;
    if (!BETWEEN.has(tokens[at - 1]!.word)) return -1;
  }
  return -1;
}

/**
 * The files a message names. A whole title counts wherever it is said, and one inside a longer title said there does not
 * ("Conduzione" in "Conduzione del calore"). It names the file, rather than a topic, after a word such as "file" or
 * "libro", between quotes, with its extension or after another named file ("X e Y"). After "file" of a title is enough, and
 * may fit several. `here` are the files of the chat's own subject or exam: when a name fits files in and out of them, it
 * means the ones in.
 */
export function namedFiles(db: Database.Database, text: string, here: readonly string[] = [], files = nameable(db)): FilesNamed {
  const tokens = tokensOf(text);
  const words = tokens.map((token) => token.word);
  const titles = files.map((file) => ({ file, words: titleWords(file.title) }));
  const found = new Map<string, Mention>();
  for (const { file, words: title } of titles)
    for (const from of places(title, words)) {
      const key = `${from}-${from + title.length}`;
      const mention = found.get(key) ?? { from, to: from + title.length, files: [], marked: false };
      mention.files.push(file);
      found.set(key, mention);
    }
  const inside = (a: { from: number; to: number }, b: { from: number; to: number }) => b.from <= a.from && a.to <= b.to && b.to - b.from > a.to - a.from;
  const mentions = [...found.values()].filter((one) => ![...found.values()].some((other) => inside(one, other))).sort((a, b) => a.from - b.from);
  const covers = (at: number) => mentions.some((one) => one.from <= at && at < one.to);
  const starts: number[] = [];
  for (const [n, one] of mentions.entries()) {
    const word = fileWordBefore(tokens, one.from, (word) => FILE_WORDS.has(word) || BOOK_WORDS.has(word));
    const after = tokens[one.to];
    const before = mentions[n - 1];
    const joined = before?.marked && before.to < one.from && tokens.slice(before.to, one.from).every((token) => JOINS.has(token.word) || BETWEEN.has(token.word));
    one.marked =
      word >= 0 ||
      (/["“«]\s*$/.test(tokens[one.from]!.gap) && /^\s*["”»]/.test(after ? after.gap : text.slice(endOf(text, tokens)))) ||
      (after !== undefined && after.gap === "." && EXTENSION.test(`.${after.word}`)) ||
      Boolean(joined);
    starts.push(word);
  }
  // "file" followed by a part of a title: the longest run of words after it that some titles hold.
  for (const [at, word] of words.entries()) {
    if (!FILE_WORDS.has(word) || covers(at) || starts.includes(at)) continue;
    let from = at + 1;
    while (from < tokens.length && BETWEEN.has(words[from]!) && CLOSE.test(tokens[from]!.gap)) from += 1;
    let to = from;
    while (to < tokens.length && to - from < 6 && (to === from ? CLOSE.test(tokens[to]!.gap) : /^[\s'’-]+$/.test(tokens[to]!.gap))) to += 1;
    for (; to > from; to -= 1) {
      const run = words.slice(from, to);
      if (telling(run.join(" ")).length === 0) continue;
      const fits = titles.filter((title) => places(run, title.words).length > 0).map((title) => title.file);
      if (fits.length === 0) continue;
      mentions.push({ from, to, files: fits, marked: true });
      starts.push(at);
      break;
    }
  }
  const named: NamedFile[] = [];
  const unclear: NamedFile[] = [];
  const said: NamedFile[] = [];
  const subjectNames = (db.prepare("SELECT name FROM subjects").pluck().all() as string[]).map(wordsOf);
  for (const one of mentions) {
    const own = one.files.filter((file) => here.includes(file.id));
    const fits = own.length > 0 ? own : one.files;
    // Files of one title in one subject cannot be told apart by asking, so they are read together.
    const clear = new Set(fits.map((file) => JSON.stringify([titleWords(file.title), file.subject]))).size === 1;
    if (one.marked) (clear ? named : unclear).push(...fits);
    else {
      const title = words.slice(one.from, one.to);
      // A title that is a subject's name, or a part of it, names the subject.
      if (clear && title.length > 1 && telling(title.join(" ")).length > 0 && !subjectNames.some((name) => places(title, name).length > 0)) said.push(...fits);
    }
  }
  const cut = mentions.flatMap((one, n) => (one.marked ? [{ from: starts[n]! >= 0 ? starts[n]! : one.from, to: one.to }] : []));
  const rest = tokens.map((token, at) => token.gap + (cut.some((one) => one.from <= at && at < one.to) ? "" : token.raw)).join("") + text.slice(endOf(text, tokens));
  const unique = (list: NamedFile[]) => [...new Map(list.map((file) => [file.id, file])).values()];
  return { files: unique(named), unclear: unique(unclear), said: unique(said), rest };
}

/** Where the last token of the text ends. */
function endOf(text: string, tokens: readonly Token[]): number {
  return tokens.reduce((at, token) => at + token.gap.length + token.raw.length, 0);
}

/** What a message is about, among the student's files: see `filesOfTurn`. */
export type TurnFiles = {
  ids: string[];
  /** The student's message names them; otherwise the conversation is about them. */
  named: boolean;
  /** No message ever named them: they are only what the answers cite. */
  cited?: boolean;
  /** The files a name in the message fits, when nothing says which: the reply asks, and nothing is made. */
  unclear: NamedFile[];
  said: string[];
  /** The message that asks: this one, or the question before it when this one only says which file it meant. */
  request: string;
  /** That message without the files' names. */
  rest: string;
};

/**
 * The files a message is about. The ones it names; or else the ones the conversation is about: those the latest
 * question that named any named, until an answer cites only other files, and in a chat with no subject (`loose`) the
 * one file its answers cite when none was named. A message that brought its own files ends that, since the chat is
 * about those from then on. An answer to "which file?" picks among the files the question before it fitted, and one
 * that names no file and no topic ("quali sono?") leaves that question open.
 */
export function filesOfTurn(
  db: Database.Database,
  chatId: string,
  text: string,
  chat: { here: readonly string[]; loose: boolean; except: readonly string[] },
): TurnFiles {
  const files = nameable(db);
  const now = namedFiles(db, text, chat.here, files);
  const about = (files: readonly NamedFile[], named: boolean) => ({ ids: files.map((file) => file.id), named, unclear: [], said: now.said.map((file) => file.id), request: text, rest: now.rest });
  if (now.unclear.length > 0) return { ...about([], false), unclear: now.unclear };
  if (now.files.length > 0) return about(now.files, true);
  const rows = db
    .prepare(
      `SELECT id, role, body, EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id) AS files FROM messages m
        WHERE chat_id = ? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, rowid DESC`,
    )
    .iterate(chatId, JSON.stringify(chat.except)) as IterableIterator<{ id: string; role: string; body: string; files: number }>;
  const cites = db.prepare(
    `SELECT DISTINCT p.source_id FROM message_passages mp JOIN passages p ON p.id = mp.passage_id JOIN sources s ON s.id = p.source_id
      WHERE mp.message_id = ? AND (s.library = 1 OR EXISTS (SELECT 1 FROM plan_sources ps WHERE ps.source_id = s.id AND ps.role = 'material'))`,
  );
  // The files the latest citing answer rests on, narrowed by the ones before it while it cites more than one.
  let cited: string[] = [];
  let latest: string[] | undefined;
  let open = true;
  const replies: string[] = [];
  for (const row of rows) {
    if (row.role === "assistant") {
      const ids = cites.pluck().all(row.id) as string[];
      if (ids.length === 0) continue;
      latest ??= ids;
      const both = cited.filter((id) => ids.includes(id));
      cited = cited.length === 0 ? ids : cited.length > 1 && both.length > 0 ? both : cited;
      continue;
    }
    if (row.files) break;
    const before = namedFiles(db, row.body, chat.here, files);
    let theirs = before.files;
    if (before.unclear.length > 0) {
      const picked = open ? pickedOf(before.unclear, text) : [];
      if (picked.length > 0) return { ...about(picked, true), request: row.body, rest: before.rest };
      theirs = chosenOf(before.unclear, replies);
      if (theirs.length === 0 && open && refersBack(text)) return { ...about([], false), unclear: before.unclear };
    }
    replies.unshift(row.body);
    open &&= refersBack(row.body);
    if (theirs.length === 0) continue;
    if (latest && !latest.some((id) => theirs.some((file) => file.id === id))) break;
    return about(theirs, false);
  }
  return chat.loose && cited.length === 1 ? { ...about([], false), ids: cited, cited: true } : about([], false);
}

/** The file the replies after a "which one?" settled on, oldest first: the last one picked before a reply about something else. */
function chosenOf(files: readonly NamedFile[], replies: readonly string[]): NamedFile[] {
  let chosen: NamedFile[] = [];
  for (const reply of replies) {
    const picked = pickedOf(files, reply);
    if (picked.length > 0) chosen = picked;
    if (!refersBack(reply)) break;
  }
  return chosen;
}

/** The files an answer to "which one?" means: those of the one title and subject that hold the most of its words. */
function pickedOf(files: readonly NamedFile[], answer: string): NamedFile[] {
  const said = new Set(wordsOf(answer));
  const stems = topicStems(answer);
  const holds = (word: string) => said.has(word) || stems.some((stem) => word.startsWith(stem));
  const score = (file: NamedFile) => new Set([...titleWords(file.title), ...wordsOf(file.subject ?? "")].filter(holds)).size;
  const best = Math.max(...files.map(score));
  const picked = best > 0 ? files.filter((file) => score(file) === best) : [];
  return new Set(picked.map((file) => JSON.stringify([titleWords(file.title), file.subject]))).size === 1 ? picked : [];
}

/**
 * Whether a message that names no file still asks about the chat's files (`ids`): it names no topic, or its topic's
 * words are in them. When only some are, another file the chat would search (`others`, null for all of them) must hold a
 * missing one for the message to be about something else; when none is, any file of the student's that holds one is enough.
 * Files the student never named (`cited`) need one of its words: a topic no file holds is then a question of its own.
 */
export function staysOnFiles(db: Database.Database, ids: readonly string[], text: string, others: readonly string[] | null, cited = false): boolean {
  if (refersBack(text)) return true;
  const holders = db.prepare(
    `SELECT DISTINCT p.source_id FROM passages_fts f JOIN passages p ON p.rowid = f.rowid JOIN sources s ON s.id = p.source_id
      WHERE passages_fts MATCH ? AND s.status = 'ready' AND p.document_id = ${latestDocument("p.source_id")}`,
  );
  const known = nameable(db);
  const holding = (stem: string) => [
    ...(holders.pluck().all(`"${stem}"*`) as string[]),
    ...known.filter((file) => titleWords(file.title).some((word) => word.startsWith(stem))).map((file) => file.id),
  ];
  const material = new Set(known.map((file) => file.id));
  const holdersOf = topicStems(text).map((stem) => holding(stem).filter((id) => material.has(id)));
  const missing = holdersOf.filter((files) => !files.some((id) => ids.includes(id)));
  if (cited && missing.length === holdersOf.length) return false;
  const elsewhere = missing.length === holdersOf.length || !others ? material : new Set(others);
  return !missing.some((files) => files.some((id) => elsewhere.has(id)));
}

/** Characters of the files sent with a question that names them: about what twelve passages hold, so a short file goes whole. */
export const FILE_CHARS = 18_000;
/** A request to make something, or for the whole of a file, needs its sections rather than the passages nearest its words. */
const WHOLE = /\b(flash ?cards?|card|mapp[ae]|maps?|quiz|test|domande|questions|riassu\w*|sintesi|sintetizza\w*|summar\w*|schema|schemi|scheda|panoramica|overview|outline)\b/i;

/**
 * The passages of the files a turn is about, in the order the files have them. A message that names the files, or asks
 * to make something from them, gets them whole when they fit in `FILE_CHARS`; longer files give the passages nearest the
 * question or, for something made from them, the ones that name its topic and the openings of sections from the first to
 * the last (`filePassages`). `query` is what the question asks, without the files' names, or empty for all of them.
 */
export async function passagesOfFiles(
  db: Database.Database,
  ids: readonly string[],
  ask: { text: string; query: string; named: boolean; limit: number; most?: number; embed?: Embedder | null },
): Promise<PassageHit[]> {
  const making = WHOLE.test(ask.text);
  const rows = db
    .prepare(
      `SELECT p.id, p.source_id, p.text, p.section_path, p.locator_json FROM passages p
        WHERE p.source_id IN (SELECT value FROM json_each(?)) AND p.document_id = ${latestDocument("p.source_id")}
        ORDER BY p.source_id, ${readingOrder("p")}`,
    )
    .all(JSON.stringify(ids)) as PassageRow[];
  if ((ask.named || making) && rows.reduce((sum, row) => sum + row.text.length, 0) <= FILE_CHARS) return rows.map(hitOf);
  const query = topicWords(ask.query, REFERRING).length > 0 ? ask.query : "";
  const taken = new Set(
    making || !query
      ? spread(filePassages(db, ids, query || undefined), ask.most ?? Infinity).map((passage) => passage.id)
      : (await retrieveWithModel(db, query, { sourceIds: [...ids], limit: ask.limit, embed: ask.embed })).hits.map((hit) => hit.id),
  );
  return rows.filter((row) => taken.has(row.id)).map(hitOf);
}

/**
 * What the model is told about the files its passages come from: how much of each it reads, and which ones the message or
 * the chat is about. Without it a passage or two read as the whole file.
 */
export function filesRead(db: Database.Database, hits: readonly PassageHit[], about: readonly string[]): string {
  const total = db.prepare(`SELECT count(*) FROM passages p WHERE p.source_id = ? AND p.document_id = ${latestDocument("p.source_id")}`).pluck();
  const title = db.prepare("SELECT title FROM sources WHERE id = ?").pluck();
  const line = (id: string) => {
    const sent = hits.filter((hit) => hit.sourceId === id).length;
    const all = total.get(id) as number;
    return `- "${String(title.get(id) ?? "").replace(/\s+/g, " ").trim()}"${about.includes(id) ? " (the file this is about)" : ""}: ${sent >= all ? "whole" : `extract, ${sent} of its ${all} passages`}`;
  };
  return `Files these passages come from:\n${[...new Set(hits.map((hit) => hit.sourceId))].filter(Boolean).map(line).join("\n")}`;
}
