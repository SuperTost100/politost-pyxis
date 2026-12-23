import type Database from "better-sqlite3";
import { foldText } from "../../shared/fold-text";
import { latestDocument } from "../sources/documents";
import { topicWords } from "../sources/retrieve";
import { REFERRING } from "./follow-up";

/** Who set a chat's subject. `student` covers a pick from the chip, "Whole Library" and a chat opened from an exam or lesson. */
export type SubjectBy = "pyxis" | "student";

/** A passage the search returned: the subject of its file (null for a file without one), whether it passed the bar, and the file. */
export type SubjectVote = { subject: string | null; relevant: boolean; source?: string };

/** Relevant passages a subject needs before Pyxis picks it. One passage is too little to name a chat after. */
export const PICK_MIN_PASSAGES = 2;
/** The share of the relevant passages the leading subject must hold: two thirds, so 4 against 2 picks and 3 against 2 does not. */
export const PICK_MIN_SHARE = 2 / 3;

/**
 * The subject Pyxis gives a chat after a search of the whole Library, or null. It counts only the passages that passed the
 * search's own relevance bar. The subject holding most of them is picked when it holds at least PICK_MIN_PASSAGES and at
 * least PICK_MIN_SHARE of all of them, files without a subject included in the total. Passages spread over subjects,
 * passages mostly from files without a subject, or a search with nothing relevant pick nothing.
 */
export function pickSubject(votes: readonly SubjectVote[]): string | null {
  const relevant = votes.filter((vote) => vote.relevant);
  const counts = new Map<string, number>();
  for (const vote of relevant) {
    if (vote.subject) counts.set(vote.subject, (counts.get(vote.subject) ?? 0) + 1);
  }
  let best: string | null = null;
  let most = 0;
  // Sorted by name, so equal counts (which never reach the share) still give one answer.
  for (const [subject, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    if (count > most) {
      best = subject;
      most = count;
    }
  }
  if (!best || most < PICK_MIN_PASSAGES || most < relevant.length * PICK_MIN_SHARE) return null;
  return best;
}

/**
 * The subject every relevant passage of a turn's search belongs to, or null: at least one passage passed the bar, and all
 * of them are files of that one subject. It is weaker than `pickSubject`, which names the chat, and only says where the
 * chat's tools put what this turn asks them to make (`place` in `turn.ts`) when the chat has no subject of its own.
 */
export function settledSubject(votes: readonly SubjectVote[]): string | null {
  const relevant = votes.filter((vote) => vote.relevant);
  const subjects = new Set(relevant.map((vote) => vote.subject));
  if (relevant.length === 0 || subjects.size !== 1) return null;
  return [...subjects][0] ?? null;
}

/**
 * How a chat tool came to file in a subject the chat did not have (`guessSubject`). `asked` is the subject the student's
 * own question names in full, as when they answer the question asking which one: their choice, not Pyxis's guess.
 */
export type SubjectGuess =
  | { subject: string; by: "only" | "asked" | "passages" | "named" }
  | { subject: null; candidates: string[] };

/** Words of a subject's name too common to say which subject a question means. */
const COMMON_WORDS = new Set([
  "della", "delle", "dello", "degli", "dell", "nella", "nelle", "sulla", "sulle", "alla", "alle", "agli", "con",
  "corso", "course", "modulo", "parte", "introduzione", "introduction", "elementi", "fondamenti", "principi",
  "principles", "teoria", "theory", "laboratorio", "generale", "generali", "applicata", "applicate", "applied",
  "esame", "exam", "with", "from",
]);

export const wordsOf = (text: string) => foldText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The words of a subject's name that can tell it from others: four letters or more, and not a common word. */
export const telling = (name: string) => wordsOf(name).filter((word) => word.length >= 4 && !COMMON_WORDS.has(word));

const ROMAN = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];

/** A numeral as courses are numbered, 1 to 10 in digits or roman ("2", "ii"), or null. */
const numeral = (word: string): number | null => (/^\d{1,2}$/.test(word) ? Number(word) : ROMAN.indexOf(word) + 1 || null);

/** Words that join numerals into a list, as in "Analisi I e II" or "analisi 1 o 2". */
const JOINS = new Set(["e", "ed", "o", "oppure", "and", "or"]);

/** A word of a text as written (`raw`), folded (`word`), and what stands between it and the word before (`gap`). */
export type Token = { word: string; raw: string; gap: string };

export function tokensOf(text: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    tokens.push({ word: foldText(match[0]), raw: match[0], gap: text.slice(last, match.index) });
    last = match.index + match[0].length;
  }
  return tokens;
}

/** Words after a number that make it a count, as in "ripeti fisica 2 volte". */
const COUNTED = new Set(["volta", "volte", "time", "times"]);

/**
 * Whether one numeral on its own, right after a subject's words, is a numeral and not an ordinary word: a digit that
 * counts nothing ("fisica 2", not "fisica 2 volte"), a roman numeral written in capitals ("Fisica I", "ANALISI II"), or
 * one in lower case that is no word ("analisi ii"). A lower case "i", "v", "x" or "vi" is an article, a letter or a
 * pronoun ("fisica i principi", "vi chiedo") far more often, and a wrong match moves the student's cards, so it names
 * nothing and the other clues decide.
 */
function plainNumeral(token: Token, after: Token | undefined): boolean {
  if (/^\d+$/.test(token.word)) return !(after && COUNTED.has(after.word) && /^[ \t]+$/.test(after.gap));
  if (token.raw === token.raw.toUpperCase()) return true;
  return token.word.length > 1 && token.word !== "vi";
}

/**
 * The numerals right after a subject's words, from `start`: the first one separated from the words by spaces only, so
 * "fisica: I need" names nothing, then any more in a list ("I e II", "I/II", "1, 2"). A list is a numeral by its shape,
 * a lower case "i" in it too; a single one must be `plainNumeral`.
 */
function numeralsAfter(tokens: readonly Token[], start: number): number[] {
  const run: number[] = [];
  let at = start;
  while (at < tokens.length) {
    const token = tokens[at]!;
    const value = numeral(token.word);
    const spaced = /^[ \t]+$/.test(token.gap) || (run.length > 0 && /^[ \t]*[/,][ \t]*$/.test(token.gap));
    if (value === null || !spaced) break;
    run.push(value);
    const join = tokens[at + 1];
    at += join && JOINS.has(join.word) && /^[ \t]+$/.test(join.gap) && numeral(tokens[at + 2]?.word ?? "") !== null ? 2 : 1;
  }
  if (run.length === 1 && !plainNumeral(tokens[start]!, tokens[start + 1])) return [];
  return run;
}

/**
 * Whether a text names the subject exactly. A name without a numeral: its whole name in a row. A numbered name
 * ("Analisi matematica II"): the rest of its name in a row, or a telling word of it with any other words of it after,
 * then its numeral (`numeralsAfter`): "analisi 2", "Analisi II", and in a list "Analisi matematica I e II" names both.
 * A number elsewhere, as in "fammi 2 flashcard su analisi", does not count.
 */
function namesExactly(name: string, texts: readonly Token[][]): boolean {
  const own = wordsOf(name);
  const number = own.length > 1 ? numeral(own.at(-1)!) : null;
  if (number === null) return texts.some((tokens) => tokens.some((_, at) => own.every((part, i) => tokens[at + i]?.word === part)));
  const stem = own.slice(0, -1);
  const tells = new Set(telling(name));
  const inName = new Set(stem);
  return texts.some((tokens) =>
    tokens.some((token, at) => {
      if (stem.every((part, i) => tokens[at + i]?.word === part) && numeralsAfter(tokens, at + stem.length).includes(number)) return true;
      if (!tells.has(token.word)) return false;
      let next = at + 1;
      while (next < tokens.length && inName.has(tokens[next]!.word)) next += 1;
      return numeralsAfter(tokens, next).includes(number);
    }),
  );
}

/** Whether every word of `inner` stands in a row inside `outer`, which is longer: "Analisi matematica" in "Analisi matematica II". */
function contains(outer: readonly string[], inner: readonly string[]): boolean {
  return outer.length > inner.length && outer.some((_, at) => inner.every((word, i) => outer[at + i] === word));
}

/**
 * Whether the words of `short` at `at` are part of a naming of `long`, which contains them: its whole name in a row
 * around them, or `short` as its name without the numeral followed by that numeral ("Analisi matematica I e II").
 */
function partOf(tokens: Token[], at: number, short: readonly string[], long: readonly string[]): boolean {
  for (let offset = 0; offset + short.length <= long.length; offset += 1) {
    if (!short.every((word, i) => long[offset + i] === word)) continue;
    if (at >= offset && long.every((word, i) => tokens[at - offset + i]?.word === word)) return true;
  }
  const number = long.length > 1 ? numeral(long.at(-1)!) : null;
  return (
    number !== null &&
    short.length === long.length - 1 &&
    short.every((word, i) => long[i] === word) &&
    numeralsAfter(tokens, at + short.length).includes(number)
  );
}

/**
 * The subjects the texts name exactly. A name that fuller named ones contain goes when every place the texts name it is
 * part of one of them ("Analisi matematica" in "flashcard di Analisi matematica II", or in "Analisi matematica I e
 * Analisi matematica II"), and stays when it is also said on its own, its numeral written any way; two unrelated names
 * both stay, so the question names both.
 */
function exactlyNamed(subjects: readonly string[], texts: readonly string[]): string[] {
  const textTokens = texts.map(tokensOf);
  const exact = subjects.filter((name) => namesExactly(name, textTokens));
  return exact.filter((name) => {
    const short = wordsOf(name);
    const longer = exact.map(wordsOf).filter((other) => contains(other, short));
    if (longer.length === 0) return true;
    // Named when one mention is part of no longer named subject; mentions that each belong to one name nothing.
    return textTokens.some((tokens) => mentions(short, tokens).some((at) => !longer.some((long) => partOf(tokens, at, short, long))));
  });
}

/**
 * Where the texts' tokens name a subject of these words: its whole name in a row, or for a numbered name its name
 * without the numeral followed by that numeral written any way ("Analisi 1" for Analisi I).
 */
function mentions(own: readonly string[], tokens: Token[]): number[] {
  const number = own.length > 1 ? numeral(own.at(-1)!) : null;
  const stem = number === null ? own : own.slice(0, -1);
  return tokens.flatMap((_, at) =>
    own.every((word, i) => tokens[at + i]?.word === word) ||
    (number !== null && stem.every((word, i) => tokens[at + i]?.word === word) && numeralsAfter(tokens, at + stem.length).includes(number))
      ? [at]
      : [],
  );
}

/** The one subject the student's question names in full, numeral included, or null when it names none or several. */
export function askedSubject(subjects: readonly string[], question: string): string | null {
  const named = exactlyNamed(subjects, [question]);
  return named.length === 1 ? named[0]! : null;
}

/**
 * Where a chat tool files what it makes when the chat has neither exam nor subject, as the likeliest guess. `texts` are
 * the student's question first, then the words the tool was given (a topic, a title). In order: the only subject there
 * is; the one the question names exactly (`askedSubject`), which is the student's own choice; the one the texts name
 * exactly, numeral included (`namesExactly`); the subject most of this turn's relevant passages belong to, when one
 * leads; the one subject whose name the texts name with a telling word of it. Texts that name several subjects, exactly
 * or by a shared word ("analisi" for Analisi I and II), give no guess whatever the passages lean to: a guess there would
 * be a coin toss the student never sees. Nor do passages that tie, or nothing that names any. `candidates` are then the
 * subjects to ask about: those the clue pointed to, or all of them. Subjects come back in the spelling of `subjects`.
 */
export function guessSubject(subjects: readonly string[], votes: readonly SubjectVote[], texts: readonly string[]): SubjectGuess {
  if (subjects.length === 1) return { subject: subjects[0]!, by: "only" };
  const sorted = (names: readonly string[]) => [...names].sort((a, b) => a.localeCompare(b));
  const question = askedSubject(subjects, texts[0] ?? "");
  if (question) return { subject: question, by: "asked" };
  const exact = exactlyNamed(subjects, texts);
  if (exact.length === 1) return { subject: exact[0]!, by: "named" };
  if (exact.length > 1) return { subject: null, candidates: sorted(exact) };
  const said = new Set(texts.flatMap(wordsOf));
  const named = subjects.filter((name) => telling(name).some((word) => said.has(word)));
  if (named.length > 1) return { subject: null, candidates: sorted(named) };
  const byName = new Map(subjects.map((name) => [name.toLocaleLowerCase(), name]));
  const counts = new Map<string, number>();
  for (const vote of votes) {
    const name = vote.relevant && vote.subject ? byName.get(vote.subject.toLocaleLowerCase()) : undefined;
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const most = Math.max(0, ...counts.values());
  const leaders = [...counts].filter(([, count]) => count === most).map(([name]) => name);
  if (most > 0 && leaders.length === 1) return { subject: leaders[0]!, by: "passages" };
  if (named.length === 1) return { subject: named[0]!, by: "named" };
  return { subject: null, candidates: leaders.length > 1 ? sorted(leaders) : [...subjects] };
}

/**
 * A subject's name read again by the id it had: what a reply decided while it was written goes to the subject itself, so
 * a rename meanwhile is followed and a deletion meanwhile leaves nothing to file under. A name that matches no subject
 * reads null.
 */
export function liveSubjectName(db: Database.Database, name: string | null): () => string | null {
  if (name === null) return () => null;
  const id = db.prepare("SELECT id FROM subjects WHERE name = ? COLLATE NOCASE").pluck().get(name) as string | undefined;
  return () => (id === undefined ? null : ((db.prepare("SELECT name FROM subjects WHERE id = ?").pluck().get(id) as string | undefined) ?? null));
}

/**
 * The subject each source belongs to, by name: the Library file's own subject, or else the subject of the exams that study
 * it when they all have the same one. A chat attachment, or a file with neither, has none.
 */
export function sourceSubjects(db: Database.Database, sourceIds: readonly string[]): Map<string, string | null> {
  const ids = [...new Set(sourceIds)];
  const result = new Map<string, string | null>();
  if (ids.length === 0) return result;
  const rows = db
    .prepare(
      `SELECT s.id,
              own.name AS own,
              (SELECT CASE WHEN COUNT(DISTINCT p.subject_id) = 1 THEN MIN(sub.name) END
                 FROM plan_sources ps
                 JOIN plans p ON p.id = ps.plan_id
                 JOIN subjects sub ON sub.id = p.subject_id
                WHERE ps.source_id = s.id AND ps.role = 'material') AS planned
         FROM sources s
         LEFT JOIN subjects own ON own.id = s.subject_id
        WHERE s.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string; own: string | null; planned: string | null }>;
  for (const row of rows) result.set(row.id, row.own ?? row.planned ?? null);
  return result;
}

/**
 * The subjects of the files the chat's latest answer from the student's material cites, null for a file without one. An
 * answer that cites nothing leaves the one before it in charge, and a chat's attachment is not the Library's material.
 * `except` is an answer being replaced.
 */
export function lastCitedSubjects(db: Database.Database, chatId: string, except: string): Array<string | null> {
  const files = db
    .prepare(
      `WITH cited AS (
         SELECT m.id, m.created_at, m.rowid AS seq, p.source_id
           FROM messages m
           JOIN message_passages mp ON mp.message_id = m.id
           JOIN passages p ON p.id = mp.passage_id
           JOIN sources s ON s.id = p.source_id
          WHERE m.chat_id = ? AND m.role = 'assistant' AND m.id <> ?
            AND (s.library = 1 OR EXISTS (SELECT 1 FROM plan_sources ps WHERE ps.source_id = s.id AND ps.role = 'material')))
       SELECT DISTINCT source_id FROM cited WHERE id = (SELECT id FROM cited ORDER BY created_at DESC, seq DESC LIMIT 1)`,
    )
    .pluck()
    .all(chatId, except) as string[];
  return [...new Set(sourceSubjects(db, files).values())];
}

/** A Library file with no subject. */
export type LooseFile = { id: string; title: string };

/** The words of a text that name its topic, folded, without their last letter from five on: "energia" finds "energie". */
export const topicStems = (text: string) =>
  [...new Set(topicWords(text, REFERRING).map(foldText))].slice(0, 8).map((word) => (word.length >= 5 ? word.slice(0, -1) : word));

/** Whether every word of `title` stands in a row in the text. A title with no telling word ("Cap. 1") names nothing. */
function namesTitle(title: string, text: string): boolean {
  const own = wordsOf(title);
  const said = wordsOf(text);
  return telling(title).length > 0 && said.some((_, at) => own.every((word, i) => said[at + i] === word));
}

/**
 * The files without a subject (`LooseFile`) that what a tool is asked to make is about, when the place it would go in is
 * not where that material is. `filed` is that place, `question` the student's message, `words` what the tool was given.
 *
 * A loose file is what the words are about when they name its title, or when one of its passages, or its title, holds
 * more of the topic's words than any passage of the place's own files does. When neither holds more, as with no topic at
 * all, the turn's search decides: most of its relevant passages come from loose files. A subject the student chose has
 * the last word on that, so `votes` is then empty.
 */
export function looseMaterial(
  db: Database.Database,
  filed: { planId: string | null; subject: string | null },
  question: string,
  words: readonly string[],
  votes: readonly SubjectVote[],
): LooseFile[] {
  const loose = db
    .prepare(
      `SELECT id, title FROM sources s WHERE library = 1 AND status = 'ready' AND subject_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM plan_sources ps WHERE ps.source_id = s.id AND ps.role = 'material')
       ORDER BY title COLLATE NOCASE, id`,
    )
    .all() as LooseFile[];
  if (loose.length === 0) return [];
  const exam = filed.planId
    ? (db.prepare("SELECT s.name FROM plans p JOIN subjects s ON s.id = p.subject_id WHERE p.id = ?").pluck().get(filed.planId) as string | undefined)
    : undefined;
  const subject = exam ?? filed.subject;
  // A file named like the subject it could go in ("Analisi 2") is not told from it by its title.
  const named = loose.filter(
    (file) => [question, ...words].some((text) => namesTitle(file.title, text)) && !(subject && namesTitle(file.title, subject)),
  );
  if (named.length > 0) return named;
  const stems = topicStems(words.join(" "));
  const own = [
    ...(subject ? subjectSourceIds(db, subject) : []),
    ...(filed.planId
      ? (db.prepare("SELECT source_id FROM plan_sources WHERE plan_id = ? AND role = 'material'").pluck().all(filed.planId) as string[])
      : []),
  ];
  const held = stemsHeld(db, stems, [...own, ...loose.map((file) => file.id)]);
  const inTitle = (title: string) => stems.filter((stem) => wordsOf(title).some((word) => word.startsWith(stem))).length;
  const ofPlace = Math.max(subject ? inTitle(subject) : 0, ...own.map((id) => held.get(id) ?? 0));
  const scored = loose.map((file) => ({ file, score: Math.max(held.get(file.id) ?? 0, inTitle(file.title)) }));
  const best = Math.max(...scored.map(({ score }) => score));
  if (best > ofPlace) return scored.filter(({ score }) => score === best).map(({ file }) => file);
  if (best < ofPlace) return [];
  const relevant = votes.filter((vote) => vote.relevant);
  const ofLoose = relevant.filter((vote) => vote.subject === null && loose.some((file) => file.id === vote.source));
  if (ofLoose.length * 2 <= relevant.length) return [];
  return loose.filter((file) => ofLoose.some((vote) => vote.source === file.id));
}

/** How many of the stems the fullest passage of each file holds, at the file's newest version. */
function stemsHeld(db: Database.Database, stems: readonly string[], files: readonly string[]): Map<string, number> {
  const best = new Map<string, number>();
  const counts = new Map<string, number>();
  const holding = db.prepare(
    `SELECT p.id, p.source_id AS source FROM passages_fts f JOIN passages p ON p.rowid = f.rowid
      WHERE passages_fts MATCH ? AND p.source_id IN (SELECT value FROM json_each(?))
        AND p.document_id = ${latestDocument("p.source_id")}`,
  );
  for (const stem of stems)
    for (const { id, source } of holding.all(`"${stem}"*`, JSON.stringify(files)) as Array<{ id: string; source: string }>) {
      const count = (counts.get(id) ?? 0) + 1;
      counts.set(id, count);
      best.set(source, Math.max(best.get(source) ?? 0, count));
    }
  return best;
}

/** The Library files of a subject, by its name: those filed under it and those its exams study. */
export function subjectSourceIds(db: Database.Database, subject: string): string[] {
  return (
    db
      .prepare(
        `SELECT s.id FROM sources s JOIN subjects sub ON sub.id = s.subject_id
          WHERE sub.name = ? COLLATE NOCASE AND s.library = 1
         UNION
         SELECT ps.source_id FROM plan_sources ps
           JOIN plans p ON p.id = ps.plan_id
           JOIN subjects sub ON sub.id = p.subject_id
          WHERE sub.name = ? COLLATE NOCASE AND ps.role = 'material'`,
      )
      .all(subject, subject) as Array<{ id: string }>
  ).map((row) => row.id);
}

/**
 * The Library's own spelling of a subject a chat names, or null when no subject has that name any more. A chat keeps its
 * subject as text, so this is how a stale name (a deleted subject, or one stored in another case) is told from a live one.
 */
export function liveSubject(db: Database.Database, name: string | null | undefined): string | null {
  if (!name) return null;
  const row = db.prepare("SELECT name FROM subjects WHERE name = ? COLLATE NOCASE").get(name.trim()) as
    | { name: string }
    | undefined;
  return row?.name ?? null;
}
