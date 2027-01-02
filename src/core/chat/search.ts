import type Database from "better-sqlite3";
import { bookBoxes } from "../../shared/book-boxes";
import { readerParts } from "../../shared/markdown-text";
import { hasProse, lineFormula, mathSpans, normalizeMathDelimiters } from "../../shared/math-delimiters";
import { codeRanges } from "../../shared/outside-code";
import { plainTitle } from "../../shared/spoken-math";
import { visibleText } from "./visible";

export type ChatSnippet = { text: string; start: number; end: number };
export type ChatSearchHit = {
  id: string;
  title: string | null;
  updatedAt: number;
  /** The matching text when the match is in a message and not in the title. `start`..`end` marks the first term found. */
  snippet: ChatSnippet | null;
};

export type ChatSearchResult = { hits: ChatSearchHit[]; capped: boolean };

export const MAX_HITS = 50;
const CONTEXT = 48;
/** Characters of folded message text kept per database. Past this the cache starts over, so it cannot grow without bound. */
const CACHE_CHARS = 8_000_000;

/** Lower case with accents removed, plus where each folded character came from in the original. */
function fold(text: string): { folded: string; origin: number[] } {
  let folded = "";
  const origin: number[] = [];
  let at = 0;
  for (const char of text) {
    // Plain ASCII is most of what is searched, and it needs no normalising.
    if (char.charCodeAt(0) < 0x80) {
      folded += char.toLowerCase();
      origin.push(at);
      at += 1;
      continue;
    }
    const plain = char
      .normalize("NFD")
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "");
    for (let i = 0; i < plain.length; i += 1) origin.push(at);
    folded += plain;
    at += char.length;
  }
  return { folded, origin };
}

export function foldText(text: string): string {
  return fold(text).folded;
}

/** The first place every term occurs in the text, or null. Terms may sit in any order. */
function find(
  text: string,
  terms: string[],
): { start: number; end: number } | null {
  const { folded, origin } = fold(text);
  let first: { start: number; end: number } | null = null;
  for (const term of terms) {
    const index = folded.indexOf(term);
    if (index === -1) return null;
    const start = origin[index]!;
    const last = origin[index + term.length - 1]!;
    const end = last + (text.codePointAt(last)! > 0xffff ? 2 : 1);
    if (!first || start < first.start) first = { start, end };
  }
  return first;
}

/** Where the formulas of a message are, in any of the delimiters the app draws. The dollar signs of code are not theirs. */
function formulaSpans(message: string): Array<[number, number]> {
  let text = message;
  if (/[$\\]/.test(message))
    for (const [from, to] of codeRanges(message))
      text = text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, "x") + text.slice(to);
  const dollars = mathSpans(text);
  const others = [...text.matchAll(/\\\([^\n]+?\\\)|\\\[[\s\S]+?\\\]/g)]
    .map((match): [number, number] => [match.index, match.index + match[0].length])
    .filter(([start, end]) => !dollars.some(([from, to]) => start < to && from < end));
  return [...dollars, ...others].sort((a, b) => a[0] - b[0]);
}

/**
 * A reply as the plain text a reader sees (`readerParts`), with no Markdown marks, and where its formulas are, each one
 * between dollar signs. A dollar sign of the words or of code is not a formula's, so the places are told, not looked for.
 */
function asRead(reply: string): { text: string; formulas: Array<[number, number]> } {
  let text = "";
  const formulas: Array<[number, number]> = [];
  for (const part of readerParts(normalizeMathDelimiters(bookBoxes(reply)))) {
    // A `$$` that nothing closes takes in the words after it, which are still words.
    if (part.kind === "text") text += part.text;
    else if (part.open && hasProse(part.latex)) text += part.latex.replace(/\s+/g, " ");
    else if (part.latex) {
      const formula = `$$${part.latex.replace(/(?<!\\)\$/g, "\\$")}$$`;
      formulas.push([text.length, text.length + formula.length]);
      text += formula;
    }
  }
  return { text, formulas };
}

/**
 * The words around the match on one line, its formulas between single dollar signs for the screen to draw. No formula is
 * cut: a match inside one marks all of it, one at the edge is left out, and "…" stands for one too tall for the line.
 * Any other dollar sign is escaped, so the screen does not take it for a formula's.
 */
function snippetOf(
  text: string,
  formulas: Array<[number, number]>,
  found: { start: number; end: number },
): ChatSnippet {
  const at = { ...found };
  for (const [open, close] of formulas) {
    if (open >= found.end || close <= found.start) continue;
    at.start = Math.min(at.start, open);
    at.end = Math.max(at.end, close);
  }
  let from = Math.max(0, at.start - CONTEXT);
  let to = Math.min(text.length, at.end + CONTEXT);
  for (const [open, close] of formulas) {
    if (open < from && from < close) from = close;
    if (open < to && to < close) to = open;
  }
  const words = (start: number, end: number) => text.slice(start, end).replace(/(?<!\\)\$/g, "\\$");
  const line = (start: number, end: number) => {
    let out = "";
    let done = start;
    for (const [open, close] of formulas) {
      if (open < start || close > end) continue;
      const width = text[open] === "$" && text[open + 1] !== "$" ? 1 : 2;
      const latex = lineFormula(text.slice(open + width, close - width));
      out += words(done, open) + (latex === null ? "…" : `$${latex}$`);
      done = close;
    }
    return (out + words(done, end)).replace(/\s+/g, " ");
  };
  const before = `${from > 0 ? "…" : ""}${line(from, at.start).trimStart()}`;
  const match = line(at.start, at.end);
  const after = `${line(at.end, to).trimEnd()}${to < text.length ? "…" : ""}`;
  return {
    text: `${before}${match}${after}`,
    start: before.length,
    end: before.length + match.length,
  };
}

/**
 * The folded text of each message already searched, so a keystroke does not read and fold every chat again. A message
 * changes only when a stopped reply is continued, which lengthens it, so its size in bytes tells a stale entry.
 */
const foldedCache = new WeakMap<Database.Database, { chars: number; text: Map<string, { bytes: number; folded: string }> }>();

function foldedMessage(
  db: Database.Database,
  row: { id: string; role: string; bytes: number },
  body: () => string,
): string {
  let cache = foldedCache.get(db);
  if (!cache || cache.chars > CACHE_CHARS) {
    cache = { chars: 0, text: new Map() };
    foldedCache.set(db, cache);
  }
  const known = cache.text.get(row.id);
  if (known && known.bytes === row.bytes) return known.folded;
  const text = foldText(visibleText(row.role, body()));
  cache.text.set(row.id, { bytes: row.bytes, folded: text });
  cache.chars += text.length;
  return text;
}

/**
 * Chats whose title or message text contains every word of the query, ignoring case and accents ("perche" finds
 * "perché"). Newest chats first, at most MAX_HITS; `capped` says there were more. With a subject, only its chats are
 * searched, so the cap does not hide them behind newer chats of other subjects. Only the text a student sees is
 * searched, not the stored followups, checks or citation markers. A title match shows no snippet; otherwise the
 * snippet comes from the first message that matches. Each message is folded once and kept, so only the first search
 * after start pays for reading every chat; a later keystroke reads only message sizes and the body of a match, and
 * looks for the words in text already folded.
 */
export function searchChats(
  db: Database.Database,
  query: string,
  subject?: string,
): ChatSearchResult {
  const terms = foldText(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return { hits: [], capped: false };
  const chats = db
    .prepare(
      `SELECT id, title, updated_at FROM chats WHERE (? IS NULL OR subject = ?) AND EXISTS (SELECT 1 FROM messages WHERE messages.chat_id = chats.id) ORDER BY updated_at DESC`,
    )
    .all(subject ?? null, subject ?? null) as Array<{ id: string; title: string | null; updated_at: number }>;
  const messages = db.prepare(
    `SELECT id, role, octet_length(body) AS bytes FROM messages
     WHERE chat_id = ? AND role IN ('user', 'assistant') ORDER BY created_at`,
  );
  const bodyOf = db.prepare(`SELECT body FROM messages WHERE id = ?`).pluck();
  const hits: ChatSearchHit[] = [];
  for (const chat of chats) {
    // One more than the cap tells the student the list was cut.
    if (hits.length > MAX_HITS) break;
    const title = chat.title?.includes("$") ? plainTitle(chat.title, 200) : chat.title;
    const hit = { id: chat.id, title, updatedAt: chat.updated_at };
    if (title && find(title, terms)) {
      hits.push({ ...hit, snippet: null });
      continue;
    }
    for (const row of messages.all(chat.id) as Array<{ id: string; role: string; bytes: number }>) {
      const body = () => bodyOf.get(row.id) as string;
      const text = foldedMessage(db, row, body);
      if (!terms.every((term) => text.includes(term))) continue;
      // The student's own words are shown as typed; only a reply is drawn as Markdown.
      const read = visibleText(row.role, body());
      const shown = row.role === "assistant" ? asRead(read) : { text: read, formulas: formulaSpans(read) };
      const at = find(shown.text, terms);
      if (!at) continue;
      hits.push({ ...hit, snippet: snippetOf(shown.text, shown.formulas, at) });
      break;
    }
  }
  return { hits: hits.slice(0, MAX_HITS), capped: hits.length > MAX_HITS };
}
