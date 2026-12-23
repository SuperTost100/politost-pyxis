import type { TFunction } from "i18next";
import { daysBetween } from "../../../shared/local-day";
import { dateFormat } from "./dates";
import type { RequestOutput } from "../../../shared/ipc";

type Tool = RequestOutput<"engines.overview">[number];

/** The fields of an `engines.overview` row that decide where a tool sits in Settings. */
type ToolRow = {
  id: string;
  kind: "cli" | "api";
  installed: boolean;
  loggedIn: boolean;
  disabled: boolean;
  /** The installed program is older than Pyxis can run: not usable until it is updated. */
  outdated?: boolean;
};

/** Signed in and usable: the tools the student can put in order. */
export function isConnected(row: ToolRow): boolean {
  return row.kind === "cli" && row.installed && row.loggedIn && !row.disabled && !row.outdated;
}

/**
 * The connected tools as the list shows them: in the order the student saved, then any tool that order does not name
 * (one connected since) in the order Pyxis found them. Without a saved order, as Pyxis found them.
 */
export function shownOrder<T extends { id: string }>(
  connected: readonly T[],
  order: readonly string[] | null,
): T[] {
  if (!order) return [...connected];
  const place = (row: T) => order.indexOf(row.id) + 1 || order.length + 1;
  // Array.prototype.sort is stable, so the tools the order leaves out keep their sequence.
  return [...connected].sort((a, b) => place(a) - place(b));
}

/**
 * The order to save after the tool at `from` moved to `to` in the shown list. Tools the old order named that are not
 * connected now keep a place after the connected ones, so signing in again puts them back in the list, not ahead of it.
 */
export function movedOrder(
  shown: readonly string[],
  from: number,
  to: number,
  saved: readonly string[] | null,
): string[] {
  const next = [...shown];
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return [...shown];
  next.splice(Math.max(0, Math.min(to, next.length)), 0, moved);
  return [...next, ...(saved ?? []).filter((id) => !next.includes(id))];
}

/**
 * The tools Pyxis may use after `id` is turned off or on again. `ready` are the tools that work now: the connected
 * ones and each API provider with a saved key. Null means every tool, also one connected later: turning back on the
 * last of the ready tools that was off returns to it. Turning a tool off is refused (undefined) when no ready tool
 * would be left in use. Turning one on never is, also when it does not work yet: a tool is turned on as it is
 * connected, before its sign-in.
 */
export function toggledUse(
  allowed: readonly string[] | null,
  ready: readonly string[],
  id: string,
  use: boolean,
): string[] | null | undefined {
  const current = allowed ?? ready;
  const next = use ? [...new Set([...current, id])] : current.filter((item) => item !== id);
  if (!use && !ready.some((item) => next.includes(item))) return undefined;
  const everyTool = use ? [...new Set([...ready, id])] : ready;
  return everyTool.every((item) => next.includes(item)) ? null : next;
}

/** How to say when a tool has requests again: later today, tomorrow, or on another day. */
export function limitWhen(
  until: number,
  now: number,
): "today" | "tomorrow" | "later" {
  const days = daysBetween(now, until);
  return days <= 0 ? "today" : days === 1 ? "tomorrow" : "later";
}

/**
 * When a tool that is out of requests has them again, as its row in Settings says it: at a time today, tomorrow at a
 * time, or on a day for a limit that lasts longer, such as a weekly one. A limit that came without a reset has only
 * the wait Pyxis guessed, which is no time to tell the student, so the row says the requests come back later.
 */
export function limitText(t: TFunction, language: string, until: number, now = Date.now(), guessed = false): string {
  if (guessed) return t("engines.limit.unknown");
  const when = limitWhen(until, now);
  const time = dateFormat(language, { hour: "2-digit", minute: "2-digit" })(until);
  if (when !== "later") return t(`engines.limit.${when}`, { time });
  return t("engines.limit.later", {
    day: dateFormat(language, { weekday: "long", day: "numeric", month: "long" })(until),
  });
}

/**
 * When a tool that is out of requests has them again, said after a sentence that names it: `text` is "Tornano domani
 * alle 06:00.", `at` is "domani alle 06:00", to follow a verb. When the provider gave no reset, `until` is only when
 * Pyxis tries again: `text` then says the tool did not say when, and `at` is that try, for a sentence about it.
 */
export function limitBack(t: TFunction, language: string, until: number, now = Date.now(), guessed = false) {
  const when = limitWhen(until, now);
  const time = dateFormat(language, { hour: "2-digit", minute: "2-digit" })(until);
  const day = dateFormat(language, { weekday: "long", day: "numeric", month: "long" })(until);
  return {
    when,
    time,
    day,
    guessed,
    text: guessed ? t("jobs.out.backUnknown") : t(`jobs.out.back.${when}`, { time, day }),
    at: t(`jobs.out.at.${when}`, { time, day }),
  };
}

/** When each tool that is out of requests has them again, in ms since the epoch. A tool with requests left is not in it. */
export function limitsOf(
  rows: readonly Pick<Tool, "id" | "limitedUntil">[],
  now: number,
): Map<string, number> {
  return new Map(
    rows.flatMap((row) =>
      row.limitedUntil && row.limitedUntil > now
        ? [[row.id, row.limitedUntil] as const]
        : [],
    ),
  );
}

/** The longest wait a timer holds: a longer one fires at once. About 24.8 days. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Calls `fire` a second after `until`. A wait longer than a timer holds is made in stretches: the timer that ends one
 * looks at the clock again and waits for the rest. Returns how to stop.
 */
export function callAfter(until: number, fire: () => void, clock: () => number = Date.now): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const wait = Math.max(until - clock(), 0) + 1000;
    timer = setTimeout(wait > LONGEST_TIMER_MS ? arm : fire, Math.min(wait, LONGEST_TIMER_MS));
  };
  arm();
  return () => clearTimeout(timer);
}

/**
 * The tool a stopped job can go on with: the first connected tool of the student's order, other than `failed`, that is
 * in use and has requests left. Without an order, the tools in the order Pyxis found them.
 */
export function nextTool(
  rows: readonly Tool[],
  order: readonly string[] | null,
  failed: string | undefined,
  now: number,
): Tool | undefined {
  return shownOrder(rows.filter(isConnected), order).find(
    (row) =>
      row.id !== failed &&
      row.allowed &&
      !(row.limitedUntil && row.limitedUntil > now),
  );
}
