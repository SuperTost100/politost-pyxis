import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon";
import { Logo } from "./Logo";
import type { ReaderNoteKind } from "./sourcePanel";
import "./SourceRow.css";

const FOLD_MS = 240;
type Shown = { kind: ReaderNoteKind; passages: number; problem: string | null };

/**
 * The fixed line between the reader's head and its text, for a shared exam's file that is not all here. It is outside the
 * text that scrolls, so it is in view wherever a citation opened. When the rest of the text arrives it folds away, and
 * whatever moves the start of the text's area, the text being read stays where it is on the screen.
 */
export function ReaderNote({
  kind,
  passages,
  problem,
  scroller,
  onAdd,
}: {
  /** Null shows no line; the last one folds away. */
  kind: ReaderNoteKind | null;
  passages: number;
  /** Why the file just picked wasn't taken, as a message key. */
  problem: string | null;
  scroller: RefObject<HTMLElement | null>;
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Shown | null>(kind && { kind, passages, problem });
  if (kind && (shown?.kind !== kind || shown.passages !== passages || shown.problem !== problem)) setShown({ kind, passages, problem });
  const leaving = kind === null && shown !== null;
  useEffect(() => {
    const node = box.current;
    if (!leaving || !node) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setShown(null);
      return;
    }
    const fold = node.animate([{ gridTemplateRows: "1fr" }, { gridTemplateRows: "0fr" }], {
      duration: FOLD_MS,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards",
    });
    fold.onfinish = () => setShown(null);
    return () => fold.cancel();
  }, [leaving]);
  useEffect(() => {
    const page = scroller.current;
    if (!page) return;
    // Where the text's area starts in the reader. The row with "Apri il file" comes in above it with the file, too.
    const start = () => page.offsetTop - (page.parentElement?.offsetTop ?? 0);
    let from = start();
    const observer = new ResizeObserver(() => {
      const now = start();
      if (now !== from) page.scrollTop += now - from;
      from = now;
    });
    observer.observe(page);
    return () => observer.disconnect();
  }, [scroller]);
  return (
    <div ref={box} className="source-fixed-note" role="status">
      {shown ? (
        <div>
          <div className="source-fixed-note-line">
            {shown.kind === "arriving" ? <Logo working decorative size={18} /> : <Icon name="circle-dashed" size={18} />}
            <span className={shown.problem ? "is-problem" : undefined}>
              {shown.problem
                ? t(shown.problem)
                : shown.kind === "arriving"
                  ? t("sources.sharedFile.arrivingNote", { count: Math.max(1, shown.passages) })
                  : t(shown.kind === "missing" ? "sources.sharedFile.missingNote" : "sources.sharedFile.unreadNote")}
            </span>
            {shown.kind === "missing" ? (
              <button type="button" className="px-source-link" onClick={onAdd}>
                {t(shown.problem ? "sources.sharedFile.addAnother" : "sources.sharedFile.addLink")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
