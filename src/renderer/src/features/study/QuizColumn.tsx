import { useEffect, useId, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ActivityNote, type Activity } from "../../components/ActivityNote";
import { Button } from "../../components/Button";
import { ButtonReason } from "../../components/ButtonReason";
import { Reveal } from "../../components/Controls";
import { Icon } from "../../components/Icon";
import type { Given } from "./quizSheet";
import "./QuizColumn.css";

/** One number of the Domande card. */
export type SheetItem = {
  id: string;
  given: Given;
  marked: boolean;
};

/** Where the Consegna confirmation opened from, so it grows out of that button and focus goes back to it. */
export type HandInFrom = "card" | "nav";

/**
 * The quiz in one column: the question on a white card, Indietro and Avanti
 * under it on its edges, and beside it the Domande card with every question's number and state and Consegna. The page
 * is the container the layout answers to, so when its own width is small (a narrow window, large text, zoom) the
 * Domande card becomes a strip over the question.
 */
export function QuizColumn({
  items,
  current,
  waiting = 0,
  writing = false,
  loading = false,
  onJump,
  handIn,
  confirm,
  before,
  card,
  nav,
  hint,
  busyActivity,
  stoppedLine,
}: {
  items: SheetItem[];
  current: number;
  /** Questions still being written: drawn as numbers that cannot be opened yet. */
  waiting?: number;
  /** Pyxis is writing them now, so they are said to be on their way; false once writing has stopped. */
  writing?: boolean;
  /** The attempt is being read from this computer: the numbers are drawn as their shapes. */
  loading?: boolean;
  onJump: (index: number) => void;
  handIn: {
    disabled: boolean;
    /** Why Consegna waits, under it; with the working mark when Pyxis is still writing what is missing. */
    note?: { text: string; working?: boolean };
    onRequest: (from: HandInFrom) => void;
  };
  /** The confirmation, open under the button that asked for it. */
  confirm?: { from: HandInFrom; content: ReactNode };
  /** Notices and errors about the whole quiz, above the question. */
  before?: ReactNode;
  card: ReactNode;
  nav?: ReactNode;
  hint?: string;
  /** What the tool is doing for the questions it is writing, with how long: under Consegna's reason, outside its live
   * region. */
  busyActivity?: Activity | null;
  /** A plain count of what is ready and what is still to come when writing stopped partway. */
  stoppedLine?: string;
}) {
  const { t } = useTranslation();
  const given = items.filter((item) => item.given !== "none").length;
  const total = items.length + waiting;
  const noteId = useId();
  return (
    <div className="px-qz-page">
      <div className="px-qz">
        {before ? <div className="px-qz-before">{before}</div> : null}
        <div className="px-qz-card">{card}</div>
        {nav ? <div className="px-qz-nav">{nav}</div> : null}
        {confirm?.from === "nav" ? (
          <div className="px-qz-nav-confirm">
            <Reveal>{confirm.content}</Reveal>
          </div>
        ) : null}
        {hint ? <p className="px-qz-hint">{hint}</p> : null}
        {/* Last in the page's order, so Tab goes from the answers to Avanti before the numbers; the grid draws it beside. */}
        <aside className="px-qz-side" aria-labelledby="px-qz-side-title">
          <div className="px-qz-side-head">
            <h2 id="px-qz-side-title">{t("quiz.sheet.title")}</h2>
            {loading ? null : (
              <span className="px-qz-count">
                {writing && waiting
                  ? items.length
                    ? t("quiz.sheet.givenComing", { count: given, total: items.length, coming: waiting })
                    : t("quiz.sheet.coming", { count: waiting })
                  : t("quiz.sheet.given", { count: given, total })}
              </span>
            )}
          </div>
          <nav className="px-qz-nums" aria-label={t("quiz.sheet.nav")}>
            {items.map((item, index) => (
              <SheetNumber
                key={item.id}
                item={item}
                number={index + 1}
                current={index === current}
                onClick={() => onJump(index)}
              />
            ))}
            {loading
              ? Array.from({ length: 8 }, (_, index) => (
                  <span key={`loading-${index}`} className="px-qz-num is-loading" aria-hidden />
                ))
              : null}
            {Array.from({ length: waiting }, (_, index) => (
              <span key={`waiting-${index}`} className={writing ? "px-qz-num is-waiting is-coming" : "px-qz-num is-waiting"} aria-hidden>
                {items.length + index + 1}
              </span>
            ))}
          </nav>
          {stoppedLine ? <p className="px-qz-busy">{stoppedLine}</p> : null}
          <div className="px-qz-handin">
            <Button
              variant="secondary"
              block
              disabled={handIn.disabled}
              expanded={confirm ? confirm.from === "card" : undefined}
              title={handIn.note?.text ?? t("quiz.sheet.blankNote")}
              describedBy={noteId}
              onClick={() => handIn.onRequest("card")}
            >
              {t("quiz.sheet.handIn")}
            </Button>
            {confirm?.from === "card" ? <Reveal>{confirm.content}</Reveal> : null}
          </div>
          {/* The reason Consegna waits shows in every layout; the narrow strip drops only the standing note. */}
          {handIn.note ? (
            <>
              <ButtonReason id={noteId} working={handIn.note.working} className="px-qz-reason">
                {handIn.note.text}
              </ButtonReason>
              {handIn.note.working ? <ActivityNote activity={busyActivity} className="px-qz-busy-note" /> : null}
            </>
          ) : (
            <p id={noteId} className="px-qz-note">
              {t("quiz.sheet.blankNote")}
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}

function SheetNumber({
  item,
  number,
  current,
  onClick,
}: {
  item: SheetItem;
  number: number;
  current: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const state = [
    item.given === "answer" ? t("quiz.sheet.answered") : item.given === "dontKnow" ? t("quiz.sheet.dontKnow") : "",
    item.marked ? t("quiz.sheet.marked") : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <button
      type="button"
      className={[
        "px-qz-num",
        item.given !== "none" && "is-given",
        item.marked && "is-marked",
        current && "is-current",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-current={current ? "step" : undefined}
      aria-label={state ? t("quiz.sheet.numberState", { number, state }) : t("quiz.sheet.number", { number })}
      onClick={onClick}
    >
      {number}
      {item.marked ? <Icon name="flag" size={15} strokeWidth={2.4} className="px-qz-flag" /> : null}
    </button>
  );
}

/**
 * What Consegna asks when something is blank or marked for later: how many, and that blank ones count as "Non lo so".
 * Focus starts on Consegna; Escape and "Torna alle domande" close it and give focus back to the button that opened it.
 */
export function HandInConfirm({
  blank,
  marked,
  busy,
  onConfirm,
  onCancel,
}: {
  blank: number;
  marked: number;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLButtonElement>(".px-btn-primary")?.focus();
  }, []);
  const parts = [
    blank ? t("quiz.sheet.confirmBlank", { count: blank }) : "",
    marked ? t("quiz.sheet.confirmMarked", { count: marked }) : "",
  ].filter(Boolean);
  return (
    <div
      ref={box}
      className="px-qz-confirm"
      role="group"
      aria-labelledby="px-qz-confirm-text"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onCancel();
      }}
    >
      <p id="px-qz-confirm-text">
        {t("quiz.sheet.confirm", { list: parts.join(t("quiz.sheet.confirmAnd")) })}
        {blank ? ` ${t("quiz.sheet.confirmBlankNote", { count: blank })}` : ""}
      </p>
      <div className="px-qz-confirm-actions">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t("quiz.sheet.keepGoing")}
        </Button>
        <Button size="sm" disabled={busy} onClick={onConfirm}>
          {t("quiz.sheet.handIn")}
        </Button>
      </div>
    </div>
  );
}
