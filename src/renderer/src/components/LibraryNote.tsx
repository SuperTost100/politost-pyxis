import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import "./SourceRow.css";

/**
 * What putting a file into the Library did: `added` with the way to undo it, `undone` with the way to do it again, and
 * `already` when the Library had the file, which leaves nothing to undo.
 */
export type LibraryNoteKind = "added" | "undone" | "already";

/** How long each one stays. It never goes while its link is under the pointer or has the focus. */
const STAYS: Record<LibraryNoteKind, number> = { added: 6000, undone: 5000, already: 6000 };
const HELD = 1500;

/** The words and the link. The same link says "Annulla" and then "Ripristina", so the focus stays on it. */
export function LibraryNote({
  kind,
  subject,
  onSwitch,
  onDone,
}: {
  kind: LibraryNoteKind;
  subject: string | null;
  /** Undoes it, or does it again. */
  onSwitch: () => void;
  /** Its time is over. Left out where it stays until the panel around it closes. */
  onDone?: () => void;
}) {
  const { t } = useTranslation();
  const link = useRef<HTMLButtonElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  const passes = onDone !== undefined;
  useEffect(() => {
    if (!passes) return;
    let timer: ReturnType<typeof setTimeout>;
    const over = () => {
      const button = link.current;
      if (button && (button.matches(":hover") || button === document.activeElement)) timer = setTimeout(over, HELD);
      else done.current?.();
    };
    timer = setTimeout(over, STAYS[kind]);
    return () => clearTimeout(timer);
  }, [kind, passes]);
  return (
    <>
      {kind === "already"
        ? t("sources.sharedFile.already")
        : kind === "undone"
          ? t("sources.sharedFile.outOfLibrary")
          : subject
            ? t("sources.sharedFile.inLibraryUnder", { subject })
            : t("sources.sharedFile.inLibrary")}
      {kind === "already" ? null : (
        <>
          {" "}
          <button ref={link} type="button" className="px-source-link" onClick={onSwitch}>
            {t(kind === "added" ? "sources.sharedFile.undo" : "sources.sharedFile.restore")}
          </button>
        </>
      )}
    </>
  );
}
