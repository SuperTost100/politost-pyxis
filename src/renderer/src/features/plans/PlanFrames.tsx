import { StepLines, type StepLineState } from "../../components/StepLines";
import { Stepper } from "../../components/Stepper";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import "./PlanPage.css";
import { Button, Input, Progress } from "antd";
import "./PlanWizard.css";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { ErrorState } from "../../components/ErrorState";
import { Icon } from "../../components/Icon";
import { Notice } from "../../components/Notice";
import { useEngineError } from "../../lib/engineError";
import { invoke } from "../../lib/ipc";
import { useGradeScale } from "../../lib/useGradeScale";
import { useStillHere } from "../../lib/useStillHere";
import { jobErrorEngine, jobErrorKey } from "../jobs/jobErrors";
import type { PlanFile } from "@shared/plan-file";
import { readTrail, skipSpentForms, watchTrail } from "../../app/history";
import { usePlace } from "../../app/usePlace";
import { BackControl } from "../../components/BackControl";
import { StudyLayout } from "../study/StudyBar";
import { ImportReview } from "./ImportReview";
import { readPlanText, type ImportRequest } from "./importPreview";
import { takePlan, type PlanOrigin } from "./openedPlan";
import { isWizardSeed } from "./wizardSeed";
import { ExamStep, MaterialPrimary, MaterialStep, useExamDraft } from "./ExamDraft";
import { usePlan } from "../../lib/queries";

/** The new exam wizard: the exam on one screen, its material on the next. With `?build=` it is the wait screen. */
export function WizardFrame() {
  const [params] = useSearchParams();
  const buildPlanId = params.get("build");
  return buildPlanId ? <BuildScreen planId={buildPlanId} /> : <Wizard />;
}

function Wizard() {
  const { t } = useTranslation();
  const { scale } = useGradeScale();
  const back = usePlace({});
  // Back from the guided flow returns here with the answers already given.
  const location = useLocation();
  const carried =
    (location.state as {
      wizard?: unknown;
      step?: number;
    } | null) ?? {};
  const seed = isWizardSeed(carried.wizard) ? carried.wizard : null;
  const [step, setStep] = useState(seed ? Math.min(carried.step ?? 1, 1) : 0);
  const draft = useExamDraft({ seed, offers: step === 1, scale });
  const [, setParams] = useSearchParams();
  const stillHere = useStillHere();
  const navigate = useNavigate();
  // A refused sign-in and a missing AI tool each offer their way to Settings; every other failure keeps its message.
  const describeEngineError = useEngineError(navigate);
  const startFailure = draft.startError ? describeEngineError(draft.startError) : null;
  // The message sits under the heading and the button that raises it at the foot of a page that may scroll.
  const startNotice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!draft.startError) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    startNotice.current?.scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [draft.startError]);
  // An error belongs to the step and the attempt that raised it.
  function goTo(next: number) {
    draft.setStartError(null);
    setStep(next);
  }
  return (
    <StudyLayout
      back={back}
      title={t("wizard.title")}
      secondary={
        step > 0 ? (
          <Button type="text" shape="round" onClick={() => goTo(0)}>
            {t("nav.previousStep")}
          </Button>
        ) : null
      }
      primary={
        step === 0 ? (
          <Button
            type="primary"
            shape="round"
            disabled={!draft.examReady}
            aria-describedby={!draft.title.trim() ? "wizard-title-required" : undefined}
            onClick={() => goTo(1)}
          >
            {t("wizard.continue")}
          </Button>
        ) : (
          <MaterialPrimary
            draft={draft}
            // The wait takes the form's place in the history: once the exam exists, nothing leads back to the form.
            // A student who left the form while the exam was made keeps the page they chose: the exam exists either way.
            onCreated={(planId) => {
              if (stillHere()) setParams({ build: planId }, { replace: true });
            }}
          />
        )
      }
    >
      <div className="px-plan-wizard">
        <Stepper current={step} steps={[t("wizard.examStep"), t("wizard.material")]} />
        <h2 className="title-1 px-wizard-question">{t(`wizard.questions.${step}`)}</h2>
        {startFailure ? (
          <div ref={startNotice}>
            <Notice tone={startFailure.missing ? "warning" : "danger"} action={startFailure.action}>
              {startFailure.text}
            </Notice>
          </div>
        ) : null}
        {step === 0 ? (
          <>
            <ExamStep draft={draft} />
            {!draft.title.trim() ? (
              <p id="wizard-title-required" className="small ink-muted">
                {t("wizard.titleRequired")}
              </p>
            ) : null}
          </>
        ) : (
          <MaterialStep draft={draft} />
        )}
      </div>
    </StudyLayout>
  );
}

/** The new exam's form and the guided flow, not its build wait. */
const isNewExamForm = (path: string) => path.startsWith("/plans/new") && !path.includes("build=");

const SETTLED = ["succeeded", "failed", "cancelled", "interrupted"];

/**
 * The wait while an exam is prepared: the build's steps as the job reports them, its overall progress, and the topics
 * as soon as the path step has written them. The build runs in core, so closing the screen leaves it running.
 */
function BuildScreen({ planId }: { planId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Leaving never stops the build, which goes on in Attività, so this page asks nothing.
  const back = usePlace({});
  // The guided flow replaced its own page with this one, and the new exam's form is behind that: once the exam exists
  // they are not a place to go back to, so the way back leads to where the new exam was started.
  const { key } = useLocation();
  const trail = useSyncExternalStore(watchTrail, readTrail);
  useEffect(() => skipSpentForms(key, isNewExamForm), [key, trail]);
  const build = useQuery({
    queryKey: ["plan-build", planId],
    queryFn: () => invoke("plans.build", { planId }),
    // Follows the job until it settles; Retry and Resume refetch by hand and bring the interval back. A missing build
    // (null) is final too: the screen says so and there is nothing to follow.
    refetchInterval: (query) =>
      query.state.data === null || SETTLED.includes(query.state.data?.state ?? "") ? false : 500,
  });
  const plan = usePlan(planId);
  const busy =
    build.isPending ||
    Boolean(build.data && ["running", "queued"].includes(build.data.state));
  const built = build.data?.state === "succeeded";
  const failed = Boolean(
    build.data && ["failed", "cancelled", "interrupted"].includes(build.data.state),
  );
  // A build that stopped on the engine says what the engine said, with its name: a refused sign-in offers the sign-in
  // and a model the subscription leaves out offers another model. Other failures keep the general message.
  const describeEngineError = useEngineError();
  const buildError = build.data?.error;
  const buildErrorKey = buildError ? jobErrorKey(buildError) : undefined;
  const buildFailure =
    buildError && buildErrorKey?.startsWith("engines.errors.")
      ? describeEngineError(buildErrorKey, jobErrorEngine(buildError))
      : undefined;
  // The plan's topics exist once the path step has run. Each step that ends reads the plan again, so they appear then.
  const settledSteps = (build.data?.steps ?? [])
    .filter((step) => step.state === "succeeded")
    .map((step) => step.name)
    .join();
  const refetchPlan = useRef(plan.refetch);
  refetchPlan.current = plan.refetch;
  useEffect(() => {
    if (settledSteps) void refetchPlan.current();
  }, [settledSteps]);
  const missing = !build.isPending && !build.data;
  const name = plan.data?.title ?? "";
  const topics = plan.data?.topics ?? [];
  const retryAction = {
    label: t(build.data?.state === "interrupted" ? "jobs.resume" : "wizard.retry"),
    onClick: () => {
      if (build.data)
        void invoke(build.data.state === "interrupted" ? "jobs.resume" : "jobs.retry", {
          jobId: build.data.jobId,
        }).then(() => build.refetch());
    },
  };
  const heading = failed
    ? t(build.data?.state === "cancelled" ? "wizard.cancelledTitle" : "wizard.preparingFailed")
    : name
      ? t(built ? "wizard.ready" : "wizard.preparing", { title: name })
      : t("wizard.waitTitle");
  const percent = Math.round((build.data?.progress ?? 0) * 100);
  return (
    <StudyLayout
      // A build that is gone offers its own way to Esami below, so the bar draws none beside it.
      back={missing ? null : back}
      title={t("wizard.title")}
      subtitle={name || undefined}
      // Cancelling stops the build; leaving does not. It sits in the page, in full words, so the bar's top-right corner
      // never reads as a way to close the screen.
      secondary={
        busy ? (
          <Button
            type="text"
            shape="round"
            onClick={() => {
              if (build.data) void invoke("jobs.cancel", { jobId: build.data.jobId });
            }}
          >
            {t("wizard.cancelBuild")}
          </Button>
        ) : null
      }
      primary={
        built ? (
          <Button
            type="primary"
            shape="round"
            size="large"
            // The one thing left to do once the exam is ready, so Enter opens it.
            autoFocus
            // The wait is not a page to come back to: the exam takes its place, and its way back leads to where the wizard was opened.
            onClick={() => navigate(`/plans/${planId}`, { replace: true })}
          >
            {t("wizard.open")}
          </Button>
        ) : null
      }
    >
      <div className="px-build">
        <header className="px-build-head">
          <h2 className="title-1">{heading}</h2>
          {busy ? <p className="body ink-muted">{t("wizard.waitBody")}</p> : null}
        </header>
        <div className={topics.length ? "px-build-grid has-topics" : "px-build-grid"}>
          <div className="px-build-steps">
            <StepLines
              steps={(build.data?.steps ?? []).map((step) => ({
                id: step.name,
                // A step that failed is told in the past tense.
                label:
                  step.state === "failed"
                    ? t(`${step.label}Failed`, { defaultValue: t(step.label) })
                    : t(step.label),
                state: (step.state === "succeeded" ? "done" : step.state) as StepLineState,
              }))}
              label={heading}
            />
            {busy && build.data ? (
              <>
                <Progress
                  className="px-build-progress"
                  percent={percent}
                  showInfo={false}
                  aria-label={t("wizard.buildProgress", { percent })}
                />
                <p className="small px-build-status" role="status">
                  {t("wizard.buildProgress", { percent })}
                </p>
              </>
            ) : null}
          </div>
          {topics.length ? (
            <section className="px-build-topics" aria-labelledby="px-build-topics">
              <h3 id="px-build-topics" className="label">
                {t("wizard.topicsFound", { count: topics.length })}
              </h3>
              <ol className="px-build-topic-list">
                {topics.map((topic, index) => (
                  <li key={topic.id}>
                    <span className="meta px-build-topic-n" aria-hidden>
                      {index + 1}
                    </span>
                    <span className="small">{topic.title}</span>
                    <Icon name="check" size={16} />
                  </li>
                ))}
              </ol>
              <p className="small ink-muted">{t("wizard.topicsFoundNote")}</p>
            </section>
          ) : null}
        </div>
        {missing ? (
          <div className="px-build-notice">
            <ErrorState action={{ label: t("nav.toExams"), onClick: () => navigate("/exams") }}>
              {t("wizard.buildMissing")}
            </ErrorState>
          </div>
        ) : null}
        {failed ? (
          <div className="px-build-notice">
            {build.data?.state === "cancelled" ? (
              <Notice tone="warning" action={retryAction}>
                {t("wizard.cancelled")}
              </Notice>
            ) : (
              // With no AI tool connected, connecting one comes first: Retry works only after that.
              <ErrorState
                action={buildFailure?.missing ? buildFailure.action : retryAction}
                secondary={buildFailure?.missing ? retryAction : buildFailure?.action}
                details={build.data?.error}
              >
                {buildFailure
                  ? `${buildFailure.text} ${t("wizard.buildResume")}`
                  : t("wizard.buildFailed")}
              </ErrorState>
            )}
          </div>
        ) : null}
      </div>
    </StudyLayout>
  );
}

export { PlanPage } from "./PlanOverview";
export { ExamSettingsPage } from "./ExamSettings";
export { GuidedPlanPage } from "./GuidedPlan";

export function SharedPlanPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [url, setUrl] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Each file opened gets its own key, so a second file starts the review over with its own choices.
  const [review, setReview] = useState<{ file: PlanFile; origin?: PlanOrigin; key: number } | null>(null);
  const opened = useRef(0);
  const pending = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const back = usePlace({});

  function take(): boolean {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    return true;
  }

  function drop(): void {
    pending.current = false;
    setBusy(false);
  }

  // The file is only validated here; nothing is written until the person confirms the summary.
  function openText(text: string, origin?: PlanOrigin) {
    const read = readPlanText(text);
    setReview("file" in read ? { file: read.file, ...(origin ? { origin } : {}), key: ++opened.current } : null);
    setNote("file" in read ? null : t(`shared.reason.${read.reason}`));
  }

  // A file opened from the system or dropped on the window waits in the store. It is taken when this page mounts, and
  // again whenever the page is entered again (a new location key), so a page that is on its way out never claims it.
  const location = useLocation();
  const openWaiting = useRef(openText);
  openWaiting.current = openText;
  useEffect(() => {
    const plan = takePlan();
    if (plan !== null) openWaiting.current(plan.text, plan.origin);
  }, [location.key]);

  const stillHere = useStillHere();
  async function importReviewed(request: ImportRequest) {
    const result = await invoke("plans.import", request);
    await client.invalidateQueries({ queryKey: ["plans"] });
    // The exam is made either way; a student who went back meanwhile is not taken to it. The review is a finished step,
    // so the exam takes its entry: the way back from the exam is where the review was opened from (or Esami), and going
    // forward again never reopens it, as when the new exam's forms hand over to its page.
    if (stillHere()) navigate(`/plans/${result.planId}`, { replace: true });
  }

  const reviewing = review !== null;
  return (
    <div>
      <BackControl target={back} variant="page" />
      {/* Hidden, not removed, while a file is under review: the link the student typed is still there if they come back. */}
      <div hidden={reviewing}>
        <h1 className="title-1">{t("shared.title")}</h1>
        <p className="body ink-muted">{t("shared.body")}</p>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json,.pyxis"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file || !take()) return;
            void file
              .text()
              .then((text) => openText(text, { name: file.name, bytes: file.size }))
              .catch(() => setNote(t("shared.bad")))
              .finally(drop);
          }}
        />
        <Button
          shape="round"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          {t("shared.file")}
        </Button>
        <form
          className="px-shared-form"
          onSubmit={(event) => {
            event.preventDefault();
            const link = url.trim();
            if (!link || !take()) return;
            void window.pyxis
              .fetchPlan(link)
              .then(openText)
              .catch((error: unknown) => {
                const detail = error instanceof Error ? error.message : "";
                setNote(
                  t(
                    detail.includes("plan-too-big")
                      ? "shared.tooBig"
                      : detail.includes("plan-redirect")
                        ? "shared.redirectFailed"
                        : detail.includes("link-scheme") ||
                            detail.includes("link-private") ||
                            detail.includes("plan-url")
                          ? "shared.unsafeLink"
                          : "shared.downloadFailed",
                  ),
                );
              })
              .finally(drop);
          }}
        >
          <label className="label" htmlFor="plan-url">
            {t("shared.url")}
          </label>
          <div className="px-form-inline">
            <Input
              id="plan-url"
              type="url"
              placeholder={t("shared.urlPlaceholder")}
              disabled={busy}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
            <Button
              htmlType="submit"
              shape="round"
              type="primary"
              disabled={busy}
            >
              {t("shared.open")}
            </Button>
          </div>
        </form>
        {note ? <p className="body">{note}</p> : null}
      </div>
      {review ? (
        <ImportReview
          key={review.key}
          file={review.file}
          origin={review.origin}
          onImport={importReviewed}
          // Annulla goes back to where the file was opened from; with no way back it returns to the opener.
          onCancel={() => (back ? back.go() : setReview(null))}
        />
      ) : null}
    </div>
  );
}
