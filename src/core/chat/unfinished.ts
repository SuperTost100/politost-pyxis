import type Database from "better-sqlite3";
import { putSetting } from "../settings";

/**
 * What core needs to go on from a crash with the replies it was writing. A quit gives core the time to save them
 * (`keepUnfinishedReplies`), a crash does not, so the text that has arrived is kept beside the chat while it grows, and
 * the next start saves it as a reply that was stopped (`recoverUnfinishedReplies`). Both rows go when the turn ends.
 */
const replyKey = (chatId: string) => `chat-unfinished:${chatId}`;
/** A question answered again: the earlier answer, which only the end of the new one replaces. */
const againKey = (chatId: string) => `chat-answering-again:${chatId}`;

/**
 * How often the text is kept while it streams: a crash loses at most this much of it. Each write stores the whole text,
 * which takes well under a millisecond for a long answer, and WAL with `synchronous = NORMAL` waits for no disk.
 */
export const KEEP_EVERY_MS = 400;

export type ReplyKeeper = {
  /** The reply has changed: it is written now, or when the last write is old enough. */
  changed(): void;
  /** Writes nothing more. What was written stays until `forgetUnfinished`. */
  stop(): void;
};

/** Keeps the reply being written in `chatId`. `record` is what to store, or null while nothing has arrived. */
export function keepReply(db: Database.Database, chatId: string, record: () => unknown): ReplyKeeper {
  let last = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failed = false;
  const write = () => {
    timer = undefined;
    if (stopped) return;
    last = performance.now();
    try {
      const value = record();
      if (value) putSetting(db, replyKey(chatId), value);
    } catch (err) {
      // The reply goes on: a full disk stops it when it is saved, with a message of its own.
      if (!failed) console.error("pyxis-core: reply being written not kept", err instanceof Error ? err.message : "unknown");
      failed = true;
    }
  };
  return {
    changed() {
      if (stopped || timer) return;
      const wait = last + KEEP_EVERY_MS - performance.now();
      if (wait <= 0) write();
      else {
        timer = setTimeout(write, wait);
        timer.unref();
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

export function keepAnsweringAgain(db: Database.Database, chatId: string, value: unknown): void {
  putSetting(db, againKey(chatId), value);
}

export function forgetUnfinished(db: Database.Database, chatId: string): void {
  db.prepare(`DELETE FROM settings WHERE key IN (?, ?)`).run(replyKey(chatId), againKey(chatId));
}

/** The chats a crash cut off, each with the two values kept for it. */
export function unfinishedChats<Reply, Again>(db: Database.Database): Array<{ chatId: string; reply: Reply | null; again: Again | null }> {
  const kept = new Map<string, { reply: Reply | null; again: Again | null }>();
  const rows = db
    .prepare(`SELECT key, value_json AS value FROM settings WHERE key LIKE 'chat-unfinished:%' OR key LIKE 'chat-answering-again:%'`)
    .all() as Array<{ key: string; value: string }>;
  for (const { key, value } of rows) {
    const chatId = key.slice(key.indexOf(":") + 1);
    const entry = kept.get(chatId) ?? { reply: null, again: null };
    if (key === replyKey(chatId)) entry.reply = JSON.parse(value) as Reply;
    else entry.again = JSON.parse(value) as Again;
    kept.set(chatId, entry);
  }
  return [...kept].map(([chatId, entry]) => ({ chatId, ...entry }));
}
