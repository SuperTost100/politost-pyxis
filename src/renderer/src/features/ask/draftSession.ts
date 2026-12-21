import { useSyncExternalStore } from "react";
import { sectionNavigation } from "../../app/sections";
import { invoke } from "../../lib/ipc";
import { createAttachQueue, createDraftFiles, newChatDrafts, syncFiles } from "./draftFiles";

/** The composer drafts of this window's session, and the queue that attaches files to them. */
export const drafts = createDraftFiles(sessionStorage);
export const attachQueue = createAttachQueue(drafts, (path, draft) =>
  invoke("chats.attach", draft ? { path, draft } : { path }),
  (id) => void invoke("chats.detach", { id }).catch(() => undefined),
);

/** The files of one draft ("" for a new chat's), following every change to it. */
export function useDraftFiles(draft: string) {
  return useSyncExternalStore(drafts.files.subscribe, () => drafts.files.get(draft));
}
export function useFileViews() {
  return useSyncExternalStore(drafts.views.subscribe, drafts.views.get);
}
export function useFilePreviews() {
  return useSyncExternalStore(drafts.previews.subscribe, drafts.previews.get);
}

/** Asks core which of a draft's files it still holds, and drops the rest (see `syncFiles`). */
export const syncDraftFiles = syncFiles(drafts, (ids) => invoke("chats.attachments", { ids }));

/** The new chat page's draft as history entries keep it when another new chat opens over it (see `newChatDrafts`). */
export const newChatDraft = newChatDrafts(drafts, sessionStorage, () => attachQueue.busy(""));

/**
 * How the new chat command (the sidebar's Nuova chat, the menu's) opens the new chat page from `here`: as a sidebar row
 * does, except over a new chat whose composer holds a draft. There the draft stays with this history entry and a new
 * entry opens with an empty composer, so Back finds the draft again.
 */
export function newChatNavigation(here: { pathname: string; search: string; key: string }) {
  const navigation = sectionNavigation("/ask", here);
  if (!navigation.replace || !newChatDraft.holds()) return navigation;
  newChatDraft.park(here.key);
  // `own`: the entry opens with a draft of its own, empty, which it gets back on a return (`newChatDrafts`).
  return { replace: false, state: { ...navigation.state, own: true } };
}

/** Whether a history entry of the new chat page was opened over a draft, with an empty one of its own. */
export const ownsDraft = (state: unknown): boolean => (state as { own?: unknown } | null)?.own === true;
