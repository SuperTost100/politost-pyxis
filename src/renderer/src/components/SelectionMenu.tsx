import { Button } from "antd";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CHAT_SEED_BODY_MAX } from "@shared/limits";
import { invoke } from "../lib/ipc";
import { selectedText } from "../lib/selectionText";
import { openMakeCards } from "./MakeCardsDialog";
import "./SelectionMenu.css";

/**
 * Where a selection can be seen: the first of its lines that is on screen, cut to what its scrolling ancestors and the
 * window leave of it, or nothing when `owner` has no line of it on show. `start` says whether it is the selection's own
 * first line, whole at its top. Text under a dialog or a page's bar is not on show, so each line is looked up on the page.
 */
function shownLine(range: Range, owner: HTMLElement): { top: number; left: number; start: boolean } | null {
  const area = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const from = range.commonAncestorContainer;
  for (let box = from instanceof Element ? from : from.parentElement; box && box !== document.body; box = box.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(box);
    if (!/auto|scroll/.test(`${overflowX} ${overflowY}`)) continue;
    const edge = box.getBoundingClientRect();
    area.left = Math.max(area.left, edge.left);
    area.top = Math.max(area.top, edge.top);
    area.right = Math.min(area.right, edge.right);
    area.bottom = Math.min(area.bottom, edge.bottom);
  }
  const lines = [...range.getClientRects()].filter((line) => line.width > 0 && line.height > 0);
  for (const line of lines) {
    const [left, top] = [Math.max(line.left, area.left), Math.max(line.top, area.top)];
    const [right, bottom] = [Math.min(line.right, area.right), Math.min(line.bottom, area.bottom)];
    if (right <= left || bottom <= top) continue;
    if (owner.contains(document.elementFromPoint((left + right) / 2, top + Math.min(4, (bottom - top) / 2))))
      return { top, left: area.left, start: line === lines[0] && top === line.top };
  }
  return null;
}

/** Selection actions shared by lessons and source chapters. */
export function SelectionMenu({ children, sourceIds = [], planId, topicId, passageIds, onAsk }: {
  children: ReactNode;
  sourceIds?: string[];
  planId?: string;
  /** The lesson's topic: flashcards made from a selection go there. */
  topicId?: string;
  /** The passages the shown text comes from; the flashcards link to them. */
  passageIds?: string[];
  onAsk: (chatId: string) => void;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ text: string; x: number; y: number } | null>(null);
  const selected = useRef(selection);
  selected.current = selection;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"quiz.actionFailed" | "errors.inputTooLong" | null>(null);
  useEffect(() => {
    // The press of a pointer that is down: whether it has changed the selection, and scrolled the text while it did.
    let press: { selects: boolean; scrolls: boolean } | null = null;
    let frame = 0;
    const update = () => {
      if (press) press.selects = true;
      // A drag past the edge keeps scrolling the text, so the menu waits for it to end (see `release`).
      if (press?.scrolls) return setSelection(null);
      if (menu.current?.contains(document.activeElement)) return;
      const current = window.getSelection();
      if (!current?.rangeCount || current.isCollapsed || !root.current) return setSelection(null);
      const range = current.getRangeAt(0);
      if (!root.current.contains(range.startContainer) || !root.current.contains(range.endContainer)) return setSelection(null);
      // Text covered by a dialog (the flashcard maker over a lesson) gets no menu, which would float above the dialog.
      // A source opened over that dialog is on top, so its text does.
      const shown = shownLine(range, root.current);
      if (!shown) return setSelection(null);
      const text = selectedText(range);
      if (!text) return setSelection(null);
      const rect = range.getBoundingClientRect();
      setFailed(null);
      // Over the first line, or on the first line that shows when the selection starts further up, out of sight.
      const y = shown.start ? rect.top - 48 : shown.top + 8;
      setSelection({
        text,
        x: Math.max(12, Math.min(Math.max(rect.left, shown.left), window.innerWidth - 392)),
        y: Math.max(12, Math.min(y, window.innerHeight - 60)),
      });
    };
    const hide = () => setSelection(null);
    const scroll = () => {
      if (press) press.scrolls = true;
      hide();
    };
    const down = () => {
      cancelAnimationFrame(frame);
      press = { selects: false, scrolls: false };
    };
    const release = () => {
      const dragged = press?.selects && press.scrolls;
      press = null;
      // The drag's last scroll is reported with the next frame, before this runs.
      if (dragged) frame = requestAnimationFrame(update);
    };
    const escape = (event: KeyboardEvent) => {
      // An Escape in a dialog over the page is the dialog's, which closes alone.
      if (event.key === "Escape" && selected.current && !(event.target instanceof Element && event.target.closest(".px-dialog"))) {
        event.preventDefault();
        event.stopPropagation();
        hide();
      }
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("resize", hide);
    window.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("scroll", scroll, true);
      cancelAnimationFrame(frame);
    };
  }, []);
  async function act(action: "ask" | "copy" | "cards") {
    if (!selection || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      if (action === "copy") await navigator.clipboard.writeText(selection.text);
      else if (action === "cards") openMakeCards({ text: selection.text, origin: "selection", planId, topicId, passageIds });
      else {
        const { chatId } = await invoke("chats.seed", { kind: "passage", title: selection.text.slice(0, 80), body: selection.text, sourceIds, planId });
        onAsk(chatId);
      }
      setSelection(null);
    } catch (err) {
      const tooLong = typeof err === "object" && err !== null && "messageKey" in err && err.messageKey === "errors.inputTooLong";
      setFailed(tooLong ? "errors.inputTooLong" : "quiz.actionFailed");
    }
    finally { setBusy(false); }
  }
  return <div ref={root}>
    {children}
    {selection ? <div ref={menu} className="px-selection-menu" style={{ left: selection.x, top: selection.y }} role="group" aria-label={t("ask.askTutor")} onMouseDown={(event) => event.preventDefault()}>
      <Button type="text" disabled={busy} onClick={() => void act("ask")}>{t("ask.askTutor")}</Button>
      <Button type="text" disabled={busy} onClick={() => void act("cards")}>{t("makeCards.action")}</Button>
      <Button type="text" disabled={busy} onClick={() => void act("copy")}>{t("sources.copySelection")}</Button>
      {failed ? <span className="small" role="alert">{t(failed, { max: CHAT_SEED_BODY_MAX })}</span> : null}
    </div> : null}
  </div>;
}
