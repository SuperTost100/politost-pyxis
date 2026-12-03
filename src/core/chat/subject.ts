import type Database from "better-sqlite3";
import { foldText } from "../../shared/fold-text";

/** Who set a chat's subject. `student` covers a pick from the chip, "Whole Library" and a chat opened from an exam or lesson. */
export type SubjectBy = "pyxis" | "student";

/** A passage the search returned: the subject of its file (null for a file without one) and whether it passed the bar. */
export type SubjectVote = { subject: string | null; relevant: boolean };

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

const wordsOf = (text: string) => foldText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The words of a subject's name that can tell it from others: four letters or more, and not a common word. */
const telling = (name: string) => wordsOf(name).filter((word) => word.length >= 4 && !COMMON_WORDS.has(word));

const ROMAN = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];

/** A numeral as courses are numbered, 1 to 10 in digits or roman ("2", "ii"), or null. */
const numeral = (word: string): number | null => (/^\d{1,2}$/.test(word) ? Number(word) : ROMAN.indexOf(word) + 1 || null);

/** Words that join numerals into a list, as in "Analisi I e II" or "analisi 1 o 2". */
const JOINS = new Set(["e", "ed", "o", "oppure", "and", "or"]);

/**
 * Whether a text names the subject exactly: its whole name in a row ("analisi matematica ii"), or a telling word of the
 * name, with any other words of it after, followed by the subject's own numeral ("analisi 2", "Analisi II"), alone or in
 * a list of numerals ("Analisi matematica I e II" and "Analisi I/II" name both). A number elsewhere, as in "fammi 2 flashcard su analisi",
 * does not count.
 */
function namesExactly(name: string, texts: readonly string[][]): boolean {
  const own = wordsOf(name);
  const number = own.length > 1 ? numeral(own.at(-1)!) : null;
  const tells = new Set(telling(name));
  const inName = new Set(own);
  return texts.some((words) =>
    words.some((word, at) => {
      if (own.every((part, i) => words[at + i] === part)) return true;
      if (number === null || !tells.has(word)) return false;
      let next = at + 1;
      while (next < words.length && inName.has(words[next]!) && numeral(words[next]!) === null) next += 1;
      // The numerals after the name: one, or several in a row ("i e ii", "I/II").
      while (next < words.length && numeral(words[next]!) !== null) {
        if (numeral(words[next]!) === number) return true;
        next += JOINS.has(words[next + 1] ?? "") ? 2 : 1;
      }
      return false;
    }),
  );
}

/** The subjects the texts name exactly, keeping only the fullest names: "Analisi matematica II" over "Analisi matematica". */
function exactlyNamed(subjects: readonly string[], texts: readonly string[]): string[] {
  const textWords = texts.map(wordsOf);
  const exact = subjects.filter((name) => namesExactly(name, textWords));
  const longest = Math.max(0, ...exact.map((name) => wordsOf(name).length));
  return exact.filter((name) => wordsOf(name).length === longest);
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
