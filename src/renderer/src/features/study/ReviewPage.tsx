import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "antd";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { Notice } from "../../components/Notice";
import { isEngineMissing, useEngineError } from "../../lib/engineError";
import { invoke } from "../../lib/ipc";
import { ActivityChoice, ActivityIntro, type ActivityFact } from "./ActivityIntro";
import { ReviewProgress, useReviewSession } from "./ReviewProgress";
import { cardOffer } from "./reviewOffer";
import { useBackToday } from "./useBackToday";
import { barLine } from "./barLines";
import { StudyLayout } from "./StudyBar";
import { usePlan, useRecommend } from "../../lib/queries";
import { usePlace } from "../../app/usePlace";

const COUNTS = [5, 10, 20];

/** What the review says about a drill job that has not delivered, and the job control that recovers it. */
const DRILL_STATES: Record<
  string,
  {
    key: string;
    tone: "info" | "warning" | "danger";
    action?: "jobs.cancel" | "jobs.retry" | "jobs.resume";
    /** A drill that can still block the finish offers going on without it. */
    skip?: boolean;
  }
> = {
  queued: { key: "Building", tone: "info", action: "jobs.cancel" },
  running: { key: "Building", tone: "info", action: "jobs.cancel" },
  interrupted: { key: "Interrupted", tone: "warning", action: "jobs.resume", skip: true },
  failed: { key: "Failed", tone: "danger", action: "jobs.retry", skip: true },
  cancelled: { key: "Cancelled", tone: "info", action: "jobs.retry" },
  skipped: { key: "Skipped", tone: "info" },
};

/**
 * LES-13. The core stores one mixed review (its cards, its question attempt and a gap drill
 * job per empty gap). Starting resumes the unfinished review instead of building another; the
 * card screen and the quiz screen read the same session, so reloads never change the queue.
 * A finished drill's questions join the same attempt, so the review stays one queue.
 */
export function ReviewPage() {
  const { t } = useTranslation();
  const { planId = "" } = useParams();
  const navigate = useNavigate();
  const describeEngineError = useEngineError(navigate);
  const client = useQueryClient();
  const [count, setCount] = useState(20);
  // `?from=<attempt>`: the student came from a quiz's results to go over its mistakes.
  const from = useSearchParams()[0].get("from") ?? undefined;
  const saved = useReviewSession(planId);
  const plan = usePlan(planId);
  const back = usePlace({ parent: plan.data ? { name: { text: plan.data.title } } : undefined });
  const guide = useRecommend(planId);
  const start = useMutation({
    mutationFn: () => invoke("study.review", { planId, count, fromAttemptId: from }),
    onSuccess: (session) => {
      void client.invalidateQueries({ queryKey: ["review-session", planId] });
      if (session.next !== "done") go(session);
    },
  });
  // Recovery for a gap drill uses the job's own cancel, retry and resume.
  const control = useMutation({
    mutationFn: async (job: { action: "jobs.cancel" | "jobs.retry" | "jobs.resume" | "skip"; jobId: string }) => {
      if (job.action === "skip") await invoke("study.reviewSkipDrill", { planId, jobId: job.jobId });
      else await invoke(job.action, { jobId: job.jobId });
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["review-session", planId] }),
  });
  const discard = useMutation({
    mutationFn: () => invoke("study.reviewDiscard", { planId }),
    onSuccess: () => {
      start.reset();
      return client.invalidateQueries({ queryKey: ["review-session", planId] });
    },
  });
  function go(session: { next: "cards" | "questions" | "waiting" | "done"; attemptId: string }) {
    if (session.next === "cards") navigate(`/plans/${planId}/review/cards`);
    else if (session.next === "questions")
      navigate(
        `/plans/${planId}/review/questions?attempt=${encodeURIComponent(session.attemptId)}`,
      );
  }
  // An unfinished review of something else is not the one this quiz asked for; starting replaces it.
  const active = saved.data && (!from || saved.data.fromAttemptId === from) ? saved.data : null;
  const shown = active ?? start.data;
  const drilling = Boolean(active?.drills.some((drill) => ["queued", "running"].includes(drill.state)));
  // A review that begins from a quiz's mistakes is called by what it does.
  const heading = t(from || active?.fromAttemptId ? "results.targeted" : "cards.reviewTitle");
  const empty =
    start.isSuccess && start.data.next === "done" && !start.data.drills.length;
  // What a new review draws on: the flashcards due and the topics with open gaps. A review in progress counts its own.
  // The plan's due cards, as the review picks them: also cards an imported plan keeps without a topic.
  const dueCards = useQuery({
    queryKey: ["review-due", planId],
    queryFn: () => invoke("study.cards", { planId }),
    enabled: Boolean(planId),
  });
  // With none due now, the time the next one comes back today is part of the answer, so both are said at once.
  const backToday = useBackToday({ planId }, dueCards.data?.length === 0, ["review-due", planId]);
  const offer = cardOffer(dueCards.isSuccess && backToday !== undefined ? dueCards.data.length : undefined);
  const due = dueCards.data?.length ?? 0;
  const gapTopics = guide.data?.topics.filter((topic) => topic.gaps > 0).length ?? 0;
  const questions = active ? active.progress.questionsTotal + active.progress.questionsPending : 0;
  const facts: ActivityFact[] = from && !active
    ? []
    : active
    ? [
        ...(active.progress.cardsTotal
          ? [
              {
                icon: "layers" as const,
                label: t("cards.factCards", { count: active.progress.cardsTotal }),
              },
            ]
          : []),
        ...(questions
          ? [{ icon: "list-checks" as const, label: t("quiz.factQuestions", { count: questions }) }]
          : []),
      ]
    : [
        ...(due ? [{ icon: "layers" as const, label: t("cards.factDue", { count: due }) }] : []),
        ...(gapTopics
          ? [{ icon: "target" as const, label: t("cards.factGaps", { count: gapTopics }) }]
          : []),
      ];
  return (
    <StudyLayout
      back={back}
      title={plan.data?.title ?? heading}
      subtitle={barLine([heading, plan.data?.subject])}
    >
      <ActivityIntro
        eyebrow={plan.data?.title ?? heading}
        title={heading}
        sentence={t(
          from && !active
            ? "cards.reviewIntroMistakes"
            : !active && offer.noneDue
              ? backToday
                ? "cards.reviewIntroNoneNow"
                : "cards.reviewIntroNoCards"
              : "cards.reviewIntro",
          { time: backToday },
        )}
        facts={facts}
        options={
          // How many flashcards to take is a choice unless the plan is known to have none due.
          active || from || !offer.choice ? undefined : (
            <ActivityChoice
              label={t("cards.reviewCount")}
              value={count}
              choices={COUNTS.map((value) => ({ value, label: String(value) }))}
              disabled={start.isPending}
              onChange={setCount}
            />
          )
        }
        startLabel={t(active ? "cards.reviewContinue" : "cards.reviewStart")}
        starting={start.isPending}
        disabled={active?.next === "waiting"}
        reason={
          active?.next !== "waiting"
            ? undefined
            : drilling
              ? { text: t("cards.reviewWaiting"), working: true }
              : { text: t("cards.reviewWaitingStopped") }
        }
        onStart={() => (active ? go(active) : start.mutate())}
      >
        {start.isError ? <Notice tone="danger">{t("cards.reviewFailed")}</Notice> : null}
        {empty ? <Notice tone="info">{t("cards.reviewEmpty")}</Notice> : null}
        {active ? (
          <div className="px-review-resume">
            <p className="body">{t("cards.reviewResume")}</p>
            <ReviewProgress progress={active.progress} />
            <Button
              size="small"
              shape="round"
              className="px-review-discard"
              loading={discard.isPending}
              onClick={() => discard.mutate()}
            >
              {t("cards.reviewDiscard")}
            </Button>
          </div>
        ) : null}
        {(shown?.drills ?? []).map((drill) => {
          const recovery = DRILL_STATES[drill.state] ?? DRILL_STATES.failed!;
          // A drill that failed for want of an AI tool says so and offers to connect one, since Riprova cannot work yet.
          // A drill that failed for want of a tool: with none connected now the way to Settings, and once one is the
          // drill's own Riprova, each with the shared sentence.
          const toolView = drill.state === "failed" && isEngineMissing(drill.error ?? "")
            ? describeEngineError("engines.errors.engine-missing")
            : undefined;
          const missing = toolView?.missing ? toolView : undefined;
          const said = t(`cards.reviewDrill${recovery.key}`, { topic: drill.title, count: drill.want });
          return (
            <Notice
              key={drill.jobId}
              tone={missing ? "warning" : recovery.tone}
              action={
                missing
                  ? missing.action
                  : recovery.action
                  ? {
                      label: t(`cards.reviewDrill${recovery.key}Action`),
                      onClick: () => control.mutate({ action: recovery.action!, jobId: drill.jobId }),
                    }
                  : undefined
              }
              secondary={
                recovery.skip
                  ? {
                      label: t("cards.reviewDrillSkip"),
                      onClick: () => control.mutate({ action: "skip", jobId: drill.jobId }),
                    }
                  : undefined
              }
            >
              {toolView ? `${said} ${toolView.text}` : said}
            </Notice>
          );
        })}
      </ActivityIntro>
    </StudyLayout>
  );
}
