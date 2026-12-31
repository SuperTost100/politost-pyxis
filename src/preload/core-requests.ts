import type { CorePause } from "../shared/bridge";

/** After these the data is another one, so a change asked for before them must not reach it. */
const replacesData = (pause: CorePause) => pause === "restore" || pause === "wipe";

type Message = { kind: string; id?: string; name?: string; input?: unknown };
type Port = { postMessage(message: unknown): void };
type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void; message: Message };

const failure = (code: string, messageKey: string) => ({ code, messageKey, params: {}, detail: "" });
const coreRestarted = failure("core-restarted", "errors.coreRestarted");
const corePaused = failure("core-paused", "errors.corePaused");
const aborted = failure("aborted", "errors.aborted");

/**
 * The window's requests to core, across the cores that come and go. `reads` may be sent again to a new core, and nothing
 * else may: a write that was sent to a core that is gone could run twice.
 *
 * A core that ended by itself fails the writes it had not answered with `core-restarted`. Before main stops core on
 * purpose it calls `pause`, and from then on every request waits here for the next core. None of them has been sent, so
 * writes wait too. Only what the old core left half done fails then, with an error that says so.
 */
export function coreRequests(reads: (message: Message) => boolean) {
  let port: Port | null = null;
  let paused: CorePause | null = null;
  const pending = new Map<string, Pending>();
  let queued: Message[] = [];
  const canceled = new Set<string>();
  const streams = new Map<string, (event: unknown) => void>();
  const waiting = new Set<(pause: CorePause | null) => void>();
  let told: CorePause | null = null;

  /** Tells the page while something waits for a paused core. */
  function tellWaiting(): void {
    const now = paused && pending.size > 0 ? paused : null;
    if (now === told) return;
    told = now;
    for (const listener of waiting) listener(now);
  }

  function drop(id: string): Pending | undefined {
    const item = pending.get(id);
    pending.delete(id);
    canceled.delete(id);
    streams.delete(id);
    tellWaiting();
    return item;
  }

  function post(message: Message): void {
    if (port && !paused) port.postMessage(message);
    else queued.push(message);
  }

  function send(name: string, input: unknown, onEvent?: (event: unknown) => void): { id: string; result: Promise<unknown> } {
    const id = crypto.randomUUID();
    if (onEvent) streams.set(id, onEvent);
    const message = { kind: "req", id, name, input };
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, message });
    });
    post(message);
    tellWaiting();
    return { id, result };
  }

  return {
    send,
    cancel(id: string): void {
      if (!pending.has(id)) return;
      canceled.add(id);
      post({ kind: "cancel", id });
    },
    stream: (id: string, event: unknown) => streams.get(id)?.(event),
    end: (id: string) => drop(id)?.resolve(undefined),
    answer(id: string, ok: boolean | undefined, value: unknown, error: unknown): void {
      const item = drop(id);
      if (ok) item?.resolve(value);
      else item?.reject(error);
    },
    /** Core is about to be stopped on purpose: nothing more goes to it. */
    pause(why: CorePause): void {
      paused = why;
      tellWaiting();
    },
    /** Core was not stopped after all, and goes on with what waited. */
    resume(): void {
      if (!paused) return;
      paused = null;
      const held = queued;
      if (port) {
        queued = [];
        for (const message of held) port.postMessage(message);
      }
      tellWaiting();
    },
    /** A new core is there. True when it ended a request of a core that died by itself. */
    connect(next: Port): boolean {
      const why = paused;
      const unsent = new Set(queued.flatMap((message) => (message.kind === "req" && message.id ? [message.id] : [])));
      const again: Message[] = [];
      let died = false;
      for (const [id, item] of [...pending]) {
        if (canceled.has(id)) drop(id)?.reject(aborted);
        else if (unsent.has(id)) {
          if (why && replacesData(why) && !reads(item.message)) drop(id)?.reject(corePaused);
        } else if (reads(item.message)) again.push(item.message);
        else {
          drop(id)?.reject(why ? corePaused : coreRestarted);
          if (!why) died = true;
        }
      }
      port = next;
      paused = null;
      const held = queued.filter((message) => message.kind === "req" && pending.has(message.id ?? ""));
      queued = [];
      for (const message of [...held, ...again]) next.postMessage(message);
      tellWaiting();
      return died;
    },
    /** Core could not start. What waits fails, and none of it may run once a later core does. */
    unavailable(): void {
      paused = null;
      queued = [];
      for (const id of [...pending.keys()]) drop(id)?.reject(coreRestarted);
    },
    /** Hears why core is paused while a request waits for it, and null once none does. */
    onWaiting(listener: (pause: CorePause | null) => void): () => void {
      waiting.add(listener);
      listener(told);
      return () => {
        waiting.delete(listener);
      };
    },
  };
}
