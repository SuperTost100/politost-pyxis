import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "antd";
import { ListChecks } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { Icon } from "../../components/Icon";
import { MathInput } from "../../components/MathInput";
import { InlineMarkdown } from "../../components/InlineMarkdown";
import { MarkdownView } from "../../components/MarkdownView";
import { Notice } from "../../components/Notice";
import { Tag } from "../../components/Tag";
import { invoke } from "../../lib/ipc";
import { useActiveTime } from "./activeTime";
import "./PracticePage.css";
import { practiceLine } from "./barLines";
import { BarTool, StudyLayout } from "./StudyBar";
import { usePlan } from "../../lib/queries";
import { useLeaveGuard } from "../../app/useLeaveGuard";
import { returnTo, usePlace } from "../../app/usePlace";
import { refreshPlan } from "../../lib/refreshPlan";
import { Working } from "../../components/Working";

type Exercise = Awaited<ReturnType<typeof invoke<"study.exercises">>>["exercises"][number];

type Rating = "got" | "missed";

/** Optional "Got it" / "Missed it": light evidence for mastery. The student can change it; the chosen one is pressed. */
function SelfRating({
  exerciseId,
  initial,
  planId,
  topicId,
}: {
  exerciseId: string;
  initial: Rating | null;
  planId: string;
  topicId: string;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [rating, setRating] = useState<Rating | null>(initial);
  const save = useMutation({
    mutationFn: (next: Rating) =>
      invoke("study.rateExercise", { planId, topicId, exerciseId, rating: next }),
    onSuccess: () =>
      Promise.all([
        refreshPlan(client, planId),
        // The exercise list holds each rating; left stale it would show the old one on the next visit.
        client.invalidateQueries({ queryKey: ["exercises", planId, topicId] }),
      ]),
  });
  // The saved rating can change under the page (a refetch, another visit with cached data): follow it, but not while
  // a choice is still being saved, or an older refetch would undo it.
  const [seen, setSeen] = useState(initial);
  if (initial !== seen && !save.isPending) {
    setSeen(initial);
    setRating(initial);
  }
  const choose = (next: Rating) => {
    if (next === rating) return;
    const before = rating;
    setRating(next);
    save.mutate(next, { onError: () => setRating(before) });
  };
  const labelId = `rate-${exerciseId}`;
  return (
    <div className="px-rate">
      <span id={labelId} className="label">
        {t("practice.rateLabel")}
      </span>
      <div className="px-rate-choices" role="group" aria-labelledby={labelId}>
        {(["got", "missed"] as const).map((value) => (
          <button
            key={value}
            type="button"
            className={rating === value ? "choice is-selected" : "choice"}
            aria-pressed={rating === value}
            onClick={() => choose(value)}
          >
            {rating === value ? <Icon name="check" size={16} /> : null}
            {t(`practice.${value}`)}
          </button>
        ))}
      </div>
      <span className="small ink-muted">{t("practice.rateHint")}</span>
      {save.isError ? (
        <p className="small px-rate-error" role="alert">
          {t("practice.rateFailed")}
        </p>
      ) : null}
    </div>
  );
}

function ExerciseCard({
  exercise,
  planId,
  topicId,
  answer,
  onAnswer,
}: {
  exercise: Exercise;
  planId: string | undefined;
  topicId: string | undefined;
  /** What the student typed, kept by the page, which asks before dropping it. */
  answer: string;
  onAnswer: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [steps, setSteps] = useState(0);
  const [hints, setHints] = useState(0);
  const flag = useMutation({
    mutationFn: () =>
      invoke("study.flag", { targetKind: "exercise", targetId: exercise.id }),
  });
  const allSteps = steps >= exercise.steps.length;
  return (
    <li className="passage">
      <Tag tone={exercise.generated ? "neutral" : "smartbook"}>
        {t(exercise.generated ? "components.tags.ai" : "components.tags.smartbook")}
      </Tag>
      <MarkdownView runnable bareSubscripts>
        {exercise.prompt}
      </MarkdownView>
      <MathInput
        value={answer}
        rows={2}
        ariaLabel={t("practice.yourAnswer")}
        placeholder={t("practice.yourAnswer")}
        onChange={onAnswer}
      />
      {exercise.hints.slice(0, hints).map((hint, index) => (
        <p key={index} className="body px-practice-hint">
          {t("practice.hintN", { n: index + 1 })} <InlineMarkdown bareSubscripts>{hint}</InlineMarkdown>
        </p>
      ))}
      {exercise.steps.slice(0, steps).map((step, index) => (
        <MarkdownView
          key={index}
          runnable
          bareSubscripts
          checks={step.check ? [step.check] : undefined}
        >
          {step.text}
        </MarkdownView>
      ))}
      {allSteps && steps > 0 && exercise.answer ? (
        <>
          <p className="label">{t("practice.finalAnswer")}</p>
          <MarkdownView runnable bareSubscripts>
            {exercise.answer}
          </MarkdownView>
        </>
      ) : null}
      <div className="px-practice-actions">
        {hints < exercise.hints.length ? (
          <Button shape="round" onClick={() => setHints(hints + 1)}>
            {t("practice.hint")}
          </Button>
        ) : null}
        {!allSteps ? (
          <Button shape="round" onClick={() => setSteps(steps + 1)}>
            {steps === 0 ? t("practice.reveal") : t("practice.nextStep")}
          </Button>
        ) : null}
        {exercise.generated ? (
          <Button
            type="text"
            shape="round"
            disabled={flag.isSuccess}
            loading={flag.isPending}
            onClick={() => flag.mutate()}
          >
            {flag.isSuccess ? t("lesson.flagged") : t("lesson.flag")}
          </Button>
        ) : null}
      </div>
      {planId && topicId ? (
        <SelfRating
          exerciseId={exercise.id}
          initial={exercise.rating}
          planId={planId}
          topicId={topicId}
        />
      ) : null}
    </li>
  );
}

/** The router keeps this page on screen when only the topic changes, so each topic gets its own, with its own answers. */
export function PracticePage() {
  const { planId, topicId } = useParams();
  return <TopicPractice key={`${planId}/${topicId}`} />;
}

function TopicPractice() {
  const { t } = useTranslation();
  const { planId, topicId } = useParams();
  useActiveTime(planId, topicId ?? null);
  const navigate = useNavigate();
  const client = useQueryClient();
  // Opened from a finished step on the path: looking again records nothing, so there is no "Mark as done".
  const [searchParams] = useSearchParams();
  const reviewing = searchParams.get("review") === "1";
  const plan = usePlan(planId);
  const topic = plan.data?.topics.find((item) => item.id === topicId)?.title;
  const back = usePlace({
    name: topic ? { text: topic } : null,
    parent: plan.data ? { name: { text: plan.data.title } } : undefined,
  });
  // Answers are typed into the cards and kept nowhere, since nothing here checks or saves them: leaving the page with
  // one typed asks first, whichever way out the student takes (the back control, the menu, the sidebar).
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const guard = useLeaveGuard({
    dirty: Object.values(answers).some((text) => text.trim() !== ""),
    body: t("practice.leaveBody"),
  });
  const toPath = () => returnTo(back, `/plans/${planId ?? ""}`, navigate);
  const exercises = useQuery({
    queryKey: ["exercises", planId, topicId],
    enabled: Boolean(topicId),
    queryFn: () => invoke("study.exercises", { topicId: topicId ?? "", planId }),
    refetchInterval: (query) =>
      ["queued", "running"].includes(query.state.data?.job?.state ?? "") ? 1500 : false,
  });
  const refresh = () => client.invalidateQueries({ queryKey: ["exercises", planId, topicId] });
  // Finishing the set records it on the path, for this topic whatever the path suggested.
  const finish = useMutation({
    mutationFn: () =>
      invoke("plans.complete", { planId: planId ?? "", activity: "practice", topicId: topicId ?? null }),
    onSuccess: async () => {
      await refreshPlan(client, planId ?? "");
      // Marking the set done is the student's own end of it: the answers typed along the way go without a question.
      guard.release();
      toPath();
    },
  });
  const generate = useMutation({
    mutationFn: () => invoke("study.exercises", { topicId: topicId ?? "", planId, generate: true }),
    onSuccess: refresh,
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => invoke("jobs.cancel", { jobId }),
    onSuccess: refresh,
  });
  const list = exercises.data?.exercises ?? [];
  const job = exercises.data?.job ?? null;
  const building = job?.state === "queued" || job?.state === "running";
  const stopped = job && !building && job.state !== "succeeded";

  return (
    <StudyLayout
      back={back}
      title={topic ?? t("practice.title")}
      subtitle={practiceLine(t, list)}
      tools={
        <BarTool
          icon={<ListChecks size={16} strokeWidth={1.75} aria-hidden />}
          label={t("practice.doQuiz")}
          onClick={() => navigate(`/plans/${planId ?? ""}/quiz/${topicId ?? ""}`)}
        />
      }
      primary={
        // Done comes after the exercises, as at the end of a lesson. A set opened again from the path has nothing to record.
        !reviewing && list.length > 0 && plan.data ? (
          <Button
            type="primary"
            shape="round"
            loading={finish.isPending}
            onClick={() => finish.mutate()}
          >
            {t("lesson.markDone")}
          </Button>
        ) : null
      }
    >
      {reviewing ? <Notice tone="info">{t("practice.reviewing")}</Notice> : null}
      {finish.isError ? (
        <Notice tone="danger">{t("planOverview.failed")}</Notice>
      ) : null}
      {building ? (
        <Working
          line={t("practice.writing")}
          action={<Button onClick={() => cancel.mutate(job.jobId)}>{t("jobs.cancel")}</Button>}
        />
      ) : null}
      {stopped || generate.isError ? (
        <Notice
          tone={job?.state === "cancelled" ? "info" : job?.state === "interrupted" ? "warning" : "danger"}
          details={job?.error ?? undefined}
          action={{ label: t("lesson.retry"), onClick: () => generate.mutate() }}
        >
          {t(
            job?.state === "cancelled"
              ? "practice.cancelled"
              : job?.state === "interrupted"
                ? "practice.interrupted"
                : "practice.failed",
          )}
        </Notice>
      ) : null}
      {list.length === 0 && !building && !stopped && exercises.isSuccess ? (
        <>
          <p className="body">{t("practice.emptyGenerate")}</p>
          <Button
            type="primary"
            shape="round"
            loading={generate.isPending}
            onClick={() => generate.mutate()}
          >
            {t("practice.generate")}
          </Button>
        </>
      ) : null}
      {list.length > 0 ? (
        <ol className="choice-list">
          {list.map((exercise) => (
            <ExerciseCard
              key={exercise.id}
              exercise={exercise}
              planId={planId}
              topicId={topicId}
              answer={answers[exercise.id] ?? ""}
              onAnswer={(text) => setAnswers((current) => ({ ...current, [exercise.id]: text }))}
            />
          ))}
        </ol>
      ) : null}
    </StudyLayout>
  );
}
