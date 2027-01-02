import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RequestOutput } from "@shared/ipc";
import { useConfirm } from "../../components/Dialog";
import { invoke } from "../../lib/ipc";
import { useStillHere } from "../../lib/useStillHere";
import "./deleteExam.css";

/**
 * The question before an exam is deleted, for its settings page and its card in Esami. It says what goes with the exam,
 * then runs `remove` while the dialog stays, busy. "Archivia invece", for an exam that can be archived, runs `archive`.
 * Nothing is asked if the student has left the page by the time the counts are read.
 * A failure is the caller's to show.
 */
export function useAskDeleteExam() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const confirm = useConfirm();
  const stillHere = useStillHere();
  const asking = useRef(false);
  return async (
    exam: { id: string; title: string; canArchive: boolean },
    actions: { remove: (keepFiles: boolean) => Promise<unknown>; archive: () => void; onClosed?: () => void },
  ) => {
    if (asking.current) return;
    asking.current = true;
    try {
      // Read now so the question can count what goes; without the counts it says what goes in general terms.
      const counts = await client
        .fetchQuery({ queryKey: ["plan-footprint", exam.id], queryFn: () => invoke("plans.footprint", { planId: exam.id }), staleTime: 0 })
        .catch(() => null);
      if (!stillHere()) return;
      // The files only this exam has stay in the Library unless the student says no.
      let keepFiles = true;
      const answer = await confirm({
        title: t("examSettings.deleteTitle", { title: exam.title }),
        body: <DeleteBody counts={counts} canArchive={exam.canArchive} onKeepFiles={(keep) => (keepFiles = keep)} />,
        confirm: t("plans.delete"),
        tone: "danger",
        extra: exam.canArchive ? t("examSettings.archiveInstead") : undefined,
        run: () => actions.remove(keepFiles),
        onClosed: actions.onClosed,
      });
      if (answer === "extra") actions.archive();
    } finally {
      asking.current = false;
    }
  };
}

/** What deleting the exam takes with it, as the dialog's body: its counts, or in general terms without them. */
function DeleteBody({
  counts,
  canArchive,
  onKeepFiles,
}: {
  counts: RequestOutput<"plans.footprint"> | null;
  canArchive: boolean;
  onKeepFiles: (keep: boolean) => void;
}) {
  const { t } = useTranslation();
  const [keep, setKeep] = useState(true);
  return (
    <>
      <p>{t("examSettings.deleteIntro")}</p>
      <ul>
        {counts ? (
          <>
            {counts.topics > 0 ? <li>{t("examSettings.lose.topics", { count: counts.topics })}</li> : null}
            {counts.lessons > 0 ? <li>{t("examSettings.lose.lessons", { count: counts.lessons })}</li> : null}
            {counts.quizzes > 0 ? <li>{t("examSettings.lose.quizzes", { count: counts.quizzes })}</li> : null}
            {counts.simulations > 0 ? <li>{t("examSettings.lose.simulations", { count: counts.simulations })}</li> : null}
            {counts.unfinished > 0 ? <li>{t("examSettings.lose.unfinished", { count: counts.unfinished })}</li> : null}
            {counts.exercises > 0 ? <li>{t("examSettings.lose.exercises", { count: counts.exercises })}</li> : null}
            {counts.cards > 0 ? <li>{t("examSettings.lose.cards", { count: counts.cards })}</li> : null}
            {counts.maps > 0 ? <li>{t("examSettings.lose.maps", { count: counts.maps })}</li> : null}
            {/* What goes with the exam includes its files only while they are not kept. */}
            {counts.files > 0 ? (
              <li className={keep ? "px-delete-files is-kept" : "px-delete-files"} aria-hidden={keep}>
                <div>
                  <span>{t("examSettings.lose.files", { count: counts.files })}</span>
                </div>
              </li>
            ) : null}
          </>
        ) : (
          <li>{t("examSettings.lose.all")}</li>
        )}
        <li>{t("examSettings.lose.mastery")}</li>
      </ul>
      <p>{canArchive ? `${t("examSettings.deleteKeep")} ${t("examSettings.deleteArchiveHint")}` : t("examSettings.deleteKeep")}</p>
      {counts && counts.files > 0 ? (
        <label className="px-delete-keep">
          <input
            type="checkbox"
            checked={keep}
            onChange={(event) => {
              setKeep(event.target.checked);
              onKeepFiles(event.target.checked);
            }}
          />
          <span>{t("examSettings.keepFiles", { count: counts.files })}</span>
        </label>
      ) : null}
    </>
  );
}
