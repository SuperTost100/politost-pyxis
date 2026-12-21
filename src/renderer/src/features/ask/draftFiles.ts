import type { AttachmentView } from "../../../../shared/ipc";
import { MAX_ATTACHED_FILES } from "../../../../shared/source-types";
import {
  attachFailure,
  draftKey,
  fileName,
  isLocalFile,
  LOCAL_PREFIX,
  readPendingFiles,
  refusedFile,
  SUBJECT_KEY,
  writePendingFiles,
  type PickedFile,
} from "./attachments";

/** An image staged for the next message, shown in its attachment chip. A pasted one is named for what it is. */
export type Preview = { src: string; alt: string; name?: string };

type Listener = () => void;

/** A small observable value for `useSyncExternalStore`: `get` returns the same object until `set` changes it. */
function observable<T>(initial: T) {
  let value = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * The files of each composer draft (a chat's, or "" for a new chat's), what core says of each file and the previews of the
 * images staged for them. They live outside the page, so an attach that finishes while another chat is on screen, or while
 * Chiedi is not mounted, still lands in the draft that started it. A draft's files are kept in the session by core's ids.
 */
export function createDraftFiles(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const drafts = new Map<string, PickedFile[]>();
  const listeners = new Set<Listener>();
  const files = {
    get(draft: string): PickedFile[] {
      let list = drafts.get(draft);
      if (!list) {
        list = readPendingFiles(storage, draft || undefined);
        drafts.set(draft, list);
      }
      return list;
    },
    set(draft: string, next: PickedFile[] | ((current: PickedFile[]) => PickedFile[])) {
      const value = typeof next === "function" ? next(files.get(draft)) : next;
      drafts.set(draft, value);
      writePendingFiles(storage, draft || undefined, value);
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const views = observable<Record<string, AttachmentView>>({});
  const previews = observable<Record<string, Preview>>({});
  return {
    files,
    views: {
      ...views,
      put(...list: AttachmentView[]) {
        views.set({ ...views.get(), ...Object.fromEntries(list.map((view) => [view.id, view])) });
      },
    },
    previews: {
      ...previews,
      put(id: string, preview: Preview) {
        previews.set({ ...previews.get(), [id]: preview });
      },
      drop(ids: string[]) {
        previews.set(Object.fromEntries(Object.entries(previews.get()).filter(([id]) => !ids.includes(id))));
      },
    },
  };
}

export type DraftFiles = ReturnType<typeof createDraftFiles>;

/** The history entry whose new chat page the new chat's draft was last shown on, kept in the session. */
const DRAFT_ENTRY = "pyxis-draft-entry";
/** The draft name a new chat's draft is kept under once another new chat opened over it: its history entry's. */
const parkedAt = (entry: string) => `new@${entry}`;

/**
 * The new chat's draft (its text, files and subject choice) when the student asks for another new chat while one holds a
 * draft. The new chat page has one draft, which follows the student wherever they open the page from. Asked for again
 * over a draft, the page opens a new history entry with an empty composer, and the draft stays with the entry it was
 * written at (`park`), so going back there finds it again (`show`). `attaching` says whether files are still being
 * attached to the new chat's draft.
 */
export function newChatDrafts(
  drafts: DraftFiles,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  attaching: () => boolean,
) {
  const subjectKey = (name: string) => (name ? `${SUBJECT_KEY}:${name}` : SUBJECT_KEY);
  const holdsDraft = (name: string) => Boolean(storage.getItem(draftKey(name || undefined))) || drafts.files.get(name).length > 0;
  const moveKey = (from: string, to: string) => {
    const value = storage.getItem(from);
    storage.removeItem(from);
    if (value === null) storage.removeItem(to);
    else storage.setItem(to, value);
  };
  /** Moves a whole draft, "" being the new chat page's own. */
  const move = (from: string, to: string) => {
    moveKey(draftKey(from || undefined), draftKey(to || undefined));
    moveKey(subjectKey(from), subjectKey(to));
    const files = drafts.files.get(from);
    drafts.files.set(from, []);
    drafts.files.set(to, files);
  };
  return {
    /** Whether the new chat's composer holds text or files, or files on their way. */
    holds: () => attaching() || holdsDraft(""),
    /** Before another new chat opens over the one at history entry `entry`: its draft stays with that entry. */
    park(entry: string) {
      if (holdsDraft("")) move("", parkedAt(entry));
    },
    /**
     * The new chat page shows at history entry `entry`, which is `own` when another new chat opened it over a draft. An
     * entry with a draft of its own, parked there or none for an `own` one, gets it back, and the draft the composer held
     * goes to the entry it was shown at. Any other entry keeps what the composer holds, as the page always did.
     */
    show(entry: string, own = false) {
      const owner = storage.getItem(DRAFT_ENTRY);
      const parked = holdsDraft(parkedAt(entry));
      if ((own || parked) && holdsDraft("") && owner && owner !== entry) move("", parkedAt(owner));
      // A draft with no entry to go to stays where it is, and the parked one waits.
      if (parked && !holdsDraft("")) move(parkedAt(entry), "");
      storage.setItem(DRAFT_ENTRY, entry);
    },
  };
}

/** Two lists of a draft's files in one, each file once: a question's files put back beside the ones dropped meanwhile. */
export function mergeFiles(first: PickedFile[], second: PickedFile[]): PickedFile[] {
  return [...first, ...second.filter((file) => !first.some((item) => item.id === file.id))];
}

/**
 * Asks core which of a draft's files it still holds and drops the ones it no longer does: files kept for a chat that was
 * left, and the ones a question's answer (a Try again) let go. Only the files the question named can be dropped, so one
 * attached while it was on its way stays.
 */
export function syncFiles(drafts: DraftFiles, ask: (ids: string[]) => Promise<AttachmentView[]>) {
  return async (draft: string): Promise<void> => {
    const ids = drafts.files.get(draft).map((file) => file.id).filter((id) => !id.startsWith(LOCAL_PREFIX));
    if (ids.length === 0) return;
    const list = await ask(ids);
    drafts.views.put(...list);
    const known = new Set(list.map((view) => view.id));
    drafts.files.set(draft, (now) => now.filter((file) => !ids.includes(file.id) || known.has(file.id)));
  };
}

/**
 * Attaches files to a draft. Each draft has its own queue: its batches run one after the other, so the count against the
 * most a message carries is always the draft's own, and a file picked past it is marked as over the limit when it is
 * picked. The result of each file is applied to the draft that asked for it, whatever is on screen. A send waits for the
 * draft's queue (`idle`) before it reads the draft's files.
 */
export function createAttachQueue(
  drafts: DraftFiles,
  /** Asks core to attach one file to a draft; rejects with the request's error when core refuses it. */
  attachInCore: (path: string, draft: string) => Promise<AttachmentView>,
  /** Takes a file off in core: one that was registered after its draft's picks were cancelled. */
  detachInCore: (id: string) => void = () => undefined,
) {
  const tails = new Map<string, Promise<void>>();
  /** Counts the times a draft's picks were cancelled, so a batch can tell it was one of them. */
  const cancelled = new Map<string, number>();
  const refuse = (draft: string, path: string, error: Parameters<typeof refusedFile>[2]) => {
    const id = `${LOCAL_PREFIX}${crypto.randomUUID()}`;
    drafts.views.put(refusedFile(id, path, error));
    drafts.files.set(draft, (now) => [...now, { id, name: fileName(path), path }]);
  };
  async function run(draft: string, generation: number, paths: string[], preview?: Preview) {
    for (const path of paths) {
      if ((cancelled.get(draft) ?? 0) !== generation) return;
      const now = drafts.files.get(draft);
      // Pending files survive leaving the chat, so picking a file that is already waiting must not attach it twice. A fresh
      // pick takes the place of a chip that was refused before, which has nothing to wait for.
      const same = now.find((file) => file.path === path);
      if (same && !isLocalFile(same)) continue;
      if (same) drafts.files.set(draft, (list) => list.filter((file) => file.id !== same.id));
      // Only files core holds count: a chip refused before core knew it is never sent.
      if (now.filter((file) => !isLocalFile(file)).length >= MAX_ATTACHED_FILES) {
        refuse(draft, path, "too-many");
        continue;
      }
      try {
        const view = await attachInCore(path, draft);
        // The draft's picks were cancelled while core registered this one (its chat was deleted): it is not wanted.
        if ((cancelled.get(draft) ?? 0) !== generation) {
          detachInCore(view.id);
          return;
        }
        // Core announces every change of a file (`chats.attachment`), and a small photo is fitted before its answer to the
        // attach has left core: the announcement is then here first, and the answer, made earlier, must not replace it.
        if (!drafts.views.get()[view.id]) drafts.views.put(view);
        drafts.files.set(draft, (list) => (list.some((file) => file.id === view.id) ? list : [...list, { id: view.id, name: view.name, path }]));
        if (preview) drafts.previews.put(view.id, preview);
      } catch (error) {
        refuse(draft, path, attachFailure(error));
      }
    }
  }
  return {
    /** Queues the files for the draft. Resolves when they have all been attached or refused. */
    attach(draft: string, paths: string[], preview?: Preview): Promise<void> {
      // The batch is of the generation the draft is in when it is queued: a cancel after that cancels it, started or not.
      const generation = cancelled.get(draft) ?? 0;
      const tail = (tails.get(draft) ?? Promise.resolve()).then(() => run(draft, generation, paths, preview));
      const next = tail.catch(() => undefined);
      tails.set(draft, next);
      void next.then(() => {
        if (tails.get(draft) === next) tails.delete(draft);
      });
      return tail;
    },
    /** Stops the draft's pending picks, as when its chat is deleted: the files still to come are not attached. */
    cancel(draft: string): void {
      cancelled.set(draft, (cancelled.get(draft) ?? 0) + 1);
    },
    /** Whether the draft still has files being attached. */
    busy: (draft: string): boolean => tails.has(draft),
    /** Resolves once everything queued for the draft so far has been applied. */
    idle: async (draft: string): Promise<void> => {
      while (tails.has(draft)) await tails.get(draft);
    },
  };
}
