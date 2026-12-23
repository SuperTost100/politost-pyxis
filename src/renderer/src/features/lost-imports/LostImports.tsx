import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { formatBytes } from "@shared/format-bytes";
import { Button } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { Logo } from "../../components/Logo";
import { holdDone, useLostImports, type Lost, type LostRun } from "./store";
import type { LostOffer } from "./offer";
import "./LostImports.css";

/** The list names this many files; the rest are counted. */
const NAMED = 100;
/** And this many of the ones that made it, which are only there for the student to recognise the import. */
const ADDED_NAMED = 5;

/** How long the line takes to leave (`--duration-large` when it goes to Attività), after which it is off the page. */
const LEAVE_MS = 360;

/** The files of the offer: the missing ones, the ones that failed by themselves, and the ones already in. */
function OfferList({ offer }: { offer: LostOffer }) {
  const { t, i18n } = useTranslation();
  const rest = offer.waiting.length - NAMED;
  const more = offer.added.length - ADDED_NAMED;
  return (
    <ul>
      {offer.waiting.slice(0, NAMED).map((file) => (
        <li key={file.id}>
          <span className="px-lost-name" title={file.name}>
            {file.name}
          </span>
          <small>{file.bytes === null ? t("sources.lost.missing") : formatBytes(file.bytes, i18n.language)}</small>
        </li>
      ))}
      {rest > 0 ? <li className="is-quiet">{t("sources.lost.more", { count: rest })}</li> : null}
      {offer.failed.map((file, index) => (
        <li key={index} className="is-quiet">
          <span className="px-lost-name" title={file.name}>
            {file.name}
          </span>
          <small>{t(file.key)}</small>
        </li>
      ))}
      {offer.added.length ? (
        <li className="is-quiet">
          {t(more > 0 ? "sources.lost.alreadyMore" : "sources.lost.already", {
            names: offer.added.slice(0, ADDED_NAMED).join(", "),
            count: Math.max(more, 1),
          })}
        </li>
      ) : null}
    </ul>
  );
}

function ProblemList({ run }: { run: Extract<LostRun, { phase: "done" }> }) {
  const { t } = useTranslation();
  return (
    <ul>
      {run.problems.map((file, index) => (
        <li key={index}>
          <span className="px-lost-name" title={file.name}>
            {file.name}
          </span>
          <small>{t(file.key)}</small>
        </li>
      ))}
    </ul>
  );
}

/** A list that opens in place under its line, its height first. */
function Fold({ id, open, children }: { id: string; open: boolean; children: ReactNode }) {
  return (
    <div className={open ? "px-lost-fold is-open" : "px-lost-fold"} id={id} inert={!open}>
      <div>{children}</div>
    </div>
  );
}

/** What a run that is over says: how many are in, how many were there already, how many are not. */
function useOutcome() {
  const { t } = useTranslation();
  return (run: Extract<LostRun, { phase: "done" }>) =>
    [
      run.added > 0 && t("sources.lost.added", { count: run.added }),
      run.reused > 0 && t(run.added > 0 ? "sources.lost.reusedToo" : "sources.lost.reused", { count: run.reused }),
      run.problems.length > 0 && t("sources.lost.notAdded", { count: run.problems.length }),
    ]
      .filter(Boolean)
      .join(" ");
}

/** The actions beside the line or under the row, for each thing it can show. The two places differ in the last one. */
function Actions({
  lost,
  open,
  onToggle,
  listId,
  last,
}: {
  lost: Lost;
  open: boolean;
  onToggle: () => void;
  listId: string;
  /** What ends the offer in this place: "Non ora" on the first screen, "Chiudi" in Attività. */
  last: ReactNode;
}) {
  const { t } = useTranslation();
  const { offer, run } = lost;
  if (run?.phase === "adding")
    return (
      <Button size="sm" variant="ghost" disabled={run.stopping} onClick={lost.stop}>
        {t("jobs.stop")}
      </Button>
    );
  if (run?.phase === "done")
    return run.left.length ? (
      <Button size="sm" variant="secondary" onClick={lost.add}>
        {t("jobs.retry")}
      </Button>
    ) : null;
  if (!offer) return null;
  return (
    <>
      <Button size="sm" variant="secondary" disabled={lost.busy} onClick={lost.add}>
        {offer.gone ? t("jobs.retry") : t("sources.lost.again")}
      </Button>
      <Button size="sm" variant="ghost" expanded={open} controls={listId} onClick={onToggle}>
        {open ? t("sources.lost.hide") : t("sources.lost.show", { count: offer.waiting.length })}
      </Button>
      {last}
    </>
  );
}

function ProgressBar({ run }: { run: Extract<LostRun, { phase: "adding" }> }) {
  const { t } = useTranslation();
  // The file being read counts as half, so the bar moves from the first one on.
  const percent = Math.round(((run.done + 0.5) / run.total) * 100);
  return (
    <span
      className="px-jobs-bar px-lost-bar"
      role="progressbar"
      aria-label={t("sources.lost.progress")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <i style={{ width: `${percent}%` }} />
    </span>
  );
}

const progressText = (run: Extract<LostRun, { phase: "adding" }>) => ({
  current: run.done + 1,
  total: run.total,
  name: run.name,
});

/**
 * Keeps the keyboard where it was when the button it was on gives way to the next state's, and keeps what is shown there
 * while the pointer or the keyboard is on it.
 */
function useKept(state: string) {
  const box = useRef<HTMLDivElement>(null);
  const inside = useRef(false);
  useEffect(() => {
    // Only a focus that went with its button: a student who is writing in the chat by now keeps it there.
    if (inside.current && (document.activeElement ?? document.body) === document.body)
      box.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    // The pointer that was on it before the run was over does not enter it again.
    if (box.current?.matches(":hover")) holdDone(true);
  }, [state]);
  // Taken off the page under the pointer or the focus, it never hears them leave.
  useEffect(() => () => holdDone(false), []);
  return {
    ref: box,
    onFocus: () => {
      inside.current = true;
      holdDone(true);
    },
    onBlur: (event: React.FocusEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node)) return;
      // A button that is taken away blurs to nothing; the focus is still ours to place.
      if (event.relatedTarget) inside.current = false;
      if (!event.currentTarget.matches(":hover")) holdDone(false);
    },
    onMouseEnter: () => holdDone(true),
    onMouseLeave: (event: React.MouseEvent) => {
      if (!event.currentTarget.contains(document.activeElement)) holdDone(false);
    },
  };
}

/**
 * The line at the top of the first screen after Pyxis closed in the middle of an import: how many files are missing, and
 * the way to add them again without picking them. The progress takes its place, and it leaves once the files are in.
 */
export function LostImportsLine() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const lost = useLostImports("start");
  const outcome = useOutcome();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const { offer, run } = lost;
  const shown = Boolean(offer || run);
  const kept = useKept(run?.phase ?? "offer");
  const card = useRef<HTMLDivElement>(null);
  // The line that was on the page from the start does not move in; one whose answer came later grows in.
  const [late] = useState(!lost.ready);
  // Set aside, it goes to Attività's button. The distance is measured as it leaves.
  const [aside, setAside] = useState<{ x: number; y: number } | null>(null);
  const [gone, setGone] = useState(!shown);
  const last = useRef<ReactNode>(null);
  useEffect(() => {
    if (shown) {
      setGone(false);
      setAside(null);
      return;
    }
    const timer = setTimeout(() => {
      setGone(true);
      setOpen(false);
    }, LEAVE_MS);
    return () => clearTimeout(timer);
  }, [shown]);

  function putAside() {
    const from = card.current?.getBoundingClientRect();
    const button = document.querySelector<HTMLElement>(".px-jobs-button");
    const to = button?.getBoundingClientRect();
    if (from && to) setAside({ x: to.left + to.width / 2 - from.right, y: to.top + to.height / 2 - from.top });
    // The keyboard follows the offer to where it went.
    button?.focus();
    void lost.setAside();
  }

  if (!shown && gone) return null;
  const content = !shown ? (
    last.current
  ) : (
    <>
      <div className="px-lost-line">
        {run?.phase === "adding" ? (
          <Logo size={18} working decorative />
        ) : run?.phase === "done" && !run.problems.length ? (
          <Icon name="circle-check" size={18} className="px-lost-mark is-done" />
        ) : (
          <Icon name="triangle-alert" size={18} className="px-lost-mark" />
        )}
        <p role="status">
          {run?.phase === "adding" ? (
            t("sources.importing", progressText(run))
          ) : run ? (
            outcome(run)
          ) : offer ? (
            <>
              <Trans
                i18nKey={offer.total === 1 ? "sources.lost.single" : "sources.lost.text"}
                values={{ total: offer.total }}
                count={offer.waiting.length}
                components={{ b: <strong /> }}
              />
              {offer.gone ? ` ${t("sources.lost.gone", { count: offer.waiting.length })}` : null}
            </>
          ) : null}
        </p>
        <div className="px-lost-acts">
          <Actions
            lost={lost}
            open={open}
            onToggle={() => setOpen((value) => !value)}
            listId={listId}
            last={
              offer?.gone ? (
                <Button size="sm" variant="ghost" onClick={() => void lost.close()}>
                  {t("jobs.dismiss")}
                </Button>
              ) : (
                <Button size="sm" variant="ghost" onClick={putAside}>
                  {t("sources.lost.later")}
                </Button>
              )
            }
          />
          {run?.phase === "done" ? (
            <>
              {run.added + run.reused > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => void navigate("/exams/library")}>
                  {t("sources.lost.openLibrary")}
                </Button>
              ) : null}
              <IconButton icon="x" size="sm" variant="ghost" label={t("jobs.dismiss")} onClick={() => void lost.close()} />
            </>
          ) : null}
        </div>
      </div>
      {run?.phase === "adding" ? <ProgressBar run={run} /> : null}
      {offer ? (
        <Fold id={listId} open={open}>
          <OfferList offer={offer} />
        </Fold>
      ) : null}
      {run?.phase === "done" && run.problems.length ? (
        <Fold id={listId} open>
          <ProblemList run={run} />
        </Fold>
      ) : null}
    </>
  );
  last.current = content;
  return (
    <div
      className={["px-lost", late && "is-late", !shown && "is-leaving", aside && "is-aside"].filter(Boolean).join(" ")}
      style={aside ? ({ "--to-x": `${aside.x}px`, "--to-y": `${aside.y}px` } as React.CSSProperties) : undefined}
      inert={!shown}
    >
      <div className="px-lost-clip">
        <div
          className="px-lost-card"
          {...kept}
          ref={(node) => {
            card.current = node;
            kept.ref.current = node;
          }}
        >
          {content}
        </div>
      </div>
    </div>
  );
}

/** The same offer in Attività, under "C'è bisogno di te", once the student set it aside. */
export function LostImportsRow({ lost }: { lost: Lost }) {
  const { t } = useTranslation();
  const outcome = useOutcome();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const { offer, run } = lost;
  const kept = useKept(run?.phase ?? "offer");
  return (
    <li className="px-jobs-problem px-lost-row">
      {run?.phase === "adding" ? (
        <span className="px-jobs-problem-mark">
          <Logo size={20} working decorative />
        </span>
      ) : run?.phase === "done" && !run.problems.length ? (
        <Icon name="circle-check" size={20} className="px-jobs-problem-mark px-lost-mark is-done" />
      ) : (
        <Icon name="triangle-alert" size={20} className="px-jobs-problem-mark px-lost-mark" />
      )}
      <div {...kept}>
        <p className="px-jobs-what" role="status">
          {run?.phase === "adding"
            ? t("sources.importing", progressText(run))
            : run
              ? outcome(run)
              : t("sources.lost.title", { count: offer?.waiting.length ?? 0 })}
        </p>
        {offer ? (
          <p className="px-jobs-why">
            {[
              t("sources.lost.why", { count: offer.waiting.length }),
              offer.gone && t("sources.lost.gone", { count: offer.waiting.length }),
            ]
              .filter(Boolean)
              .join(" ")}
          </p>
        ) : null}
        {run?.phase === "adding" ? <ProgressBar run={run} /> : null}
        <div className="px-jobs-acts">
          <Actions
            lost={lost}
            open={open}
            onToggle={() => setOpen((value) => !value)}
            listId={listId}
            last={
              <Button size="sm" variant="ghost" disabled={lost.busy} onClick={() => void lost.close()}>
                {t("jobs.dismiss")}
              </Button>
            }
          />
          {run?.phase === "done" ? (
            <Button size="sm" variant="ghost" onClick={() => void lost.close()}>
              {t("jobs.dismiss")}
            </Button>
          ) : null}
        </div>
        {offer ? (
          <Fold id={listId} open={open}>
            <OfferList offer={offer} />
          </Fold>
        ) : null}
        {run?.phase === "done" && run.problems.length ? (
          <Fold id={listId} open>
            <ProblemList run={run} />
          </Fold>
        ) : null}
      </div>
    </li>
  );
}
