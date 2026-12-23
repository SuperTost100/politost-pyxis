import { useQueryClient } from "@tanstack/react-query";
import { App } from "antd";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMatch, useNavigate } from "react-router";
import { useConfirm } from "../../components/Dialog";
import { invoke } from "../../lib/ipc";
import { saveErrorKey } from "../../lib/saveError";
import { textBase64 } from "../share/ExportButton";
import { draftKey } from "./attachments";
import { attachQueue, drafts } from "./draftSession";
import { runsIn, turns } from "./turns";

export type ChatRef = { id: string; title: string | null };

/**
 * A chat's actions wherever a chat is listed: rename in place, export as Markdown or PDF, delete after asking. The
 * menu is the system's own context menu, from a right-click on the row or its "…" button.
 */
export function useChatActions() {
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const confirm = useConfirm();
  const client = useQueryClient();
  const navigate = useNavigate();
  const open = useMatch("/ask/:chatId")?.params.chatId;
  const [renaming, setRenamingState] = useState<{ id: string; title: string } | null>(null);
  // Enter and the blur it causes both save. Each reads the draft here and empties it, so only the first one saves.
  const draft = useRef<{ id: string; title: string } | null>(null);
  const setRenaming = (next: { id: string; title: string } | null) => {
    draft.current = next;
    setRenamingState(next);
  };
  const exporting = useRef(false);
  const nameOf = (chat: ChatRef) => chat.title?.trim() || t("ask.untitled");

  async function saveRename(previous: string | null) {
    const current = draft.current;
    setRenaming(null);
    if (!current) return;
    const title = current.title.trim();
    if (!title || title === previous) return;
    try {
      await invoke("chats.rename", { chatId: current.id, title });
    } catch {
      void message.error(t("ask.renameFailed"));
    }
    void client.invalidateQueries({ queryKey: ["chats"] });
  }

  async function exportChat(id: string, format: "markdown" | "pdf") {
    if (exporting.current) return;
    exporting.current = true;
    const key = "ask-export";
    void message.open({ key, type: "loading", content: t("ask.exporting"), duration: 0 });
    try {
      const file = await invoke("chats.export", {
        chatId: id,
        language: i18n.language === "en" ? "en" : "it",
        // The printed chat draws its charts; a Markdown file has each chart's data as a table.
        charts: format === "pdf" ? "drawn" : "table",
      });
      const result =
        format === "pdf"
          ? await window.pyxis.exportPdf({
              filename: file.filename.replace(/\.md$/i, ".pdf"),
              markdown: file.markdown,
            })
          : await window.pyxis.saveArtifact({
              filename: file.filename,
              base64: textBase64(file.markdown),
            });
      if (result === "saved") void message.success({ key, content: t("export.saved") });
      else message.destroy(key);
    } catch (error) {
      void message.error({ key, content: t(saveErrorKey(error, "export.failed")) });
    } finally {
      exporting.current = false;
    }
  }

  /** Opens the chat's menu, at the pointer or at `at` when a key asked, and acts on the pick, which it returns. */
  async function openMenu(chat: ChatRef, at?: { x: number; y: number }): Promise<string | null> {
    const picked = await window.pyxis.contextMenu(
      [
        { id: "rename", label: t("ask.rename") },
        { id: "markdown", label: t("ask.exportMarkdown") },
        { id: "pdf", label: t("ask.exportPdf") },
        null,
        { id: "delete", label: t("ask.delete") },
      ],
      at,
    );
    if (picked === "rename") setRenaming({ id: chat.id, title: chat.title ?? "" });
    if (picked === "markdown" || picked === "pdf") void exportChat(chat.id, picked);
    // Deleting asks first, in Pyxis's own dialog: a system menu can't mark the item red.
    if (picked === "delete") void confirmDelete(chat);
    return picked;
  }

  /** Asks, then deletes while the dialog stays, busy. A failed delete is said in a message and the chat stays. */
  async function confirmDelete(chat: ChatRef) {
    await confirm({
      title: t("ask.deleteTitle"),
      body: t("ask.deleteBody", { title: nameOf(chat) }),
      confirm: t("ask.deleteConfirm"),
      tone: "danger",
      run: async () => {
        try {
          await invoke("chats.delete", { chatId: chat.id });
          // A reply still being written for it stops, and its saved draft and files go with it.
          sessionStorage.removeItem(draftKey(chat.id));
          // Files still being picked for it are not attached, and the ones held go with the chat.
          attachQueue.cancel(chat.id);
          drafts.files.set(chat.id, []);
          const running = turns.get();
          if (running && runsIn(running, chat.id)) {
            running.dropped = true;
            running.stop();
          }
          if (chat.id === open) navigate("/ask");
        } catch {
          void message.error(t("ask.deleteFailed"));
        } finally {
          void client.invalidateQueries({ queryKey: ["chats"] });
        }
      },
    });
  }

  return {
    nameOf,
    openMenu,
    /** The row being renamed and its field's props, or null. */
    editing: (chat: ChatRef) =>
      renaming?.id === chat.id
        ? {
            value: renaming.title,
            onChange: (title: string) => setRenaming({ id: chat.id, title }),
            save: () => void saveRename(chat.title),
            cancel: () => setRenaming(null),
          }
        : null,
  };
}

export type ChatActions = ReturnType<typeof useChatActions>;

/** The field a chat row turns into while it is renamed. Enter or leaving it saves, Esc cancels. */
export function RenameField({
  edit,
  label,
}: {
  edit: NonNullable<ReturnType<ChatActions["editing"]>>;
  label: string;
}) {
  return (
    <input
      autoFocus
      className="px-rename"
      aria-label={label}
      maxLength={80}
      value={edit.value}
      onFocus={(event) => event.target.select()}
      onChange={(event) => edit.onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") edit.save();
        if (event.key === "Escape") {
          event.stopPropagation();
          edit.cancel();
        }
      }}
      onBlur={() => edit.save()}
    />
  );
}
