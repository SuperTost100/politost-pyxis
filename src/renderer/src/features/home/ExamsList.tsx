import { useQuery } from "@tanstack/react-query";
import type { MenuProps } from "antd";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import type { RequestOutput } from "@shared/ipc";
import { Button } from "../../components/Button";
import { EmptyArt } from "../../components/EmptyArt";
import { EmptyState } from "../../components/EmptyState";
import { emptyRings, ExamRings, useRingText } from "../../components/ExamRings";
import { Icon } from "../../components/Icon";
import { LoadError } from "../../components/LoadError";
import { MenuButton, MenuItemArea } from "../../components/ItemMenu";
import { Logo } from "../../components/Logo";
import { Notice } from "../../components/Notice";
import { Reveal } from "../../components/Controls";
import { errorDetails } from "../../lib/errorDetails";
import { examlessDueQuery, plansQuery, ringsQuery } from "../../lib/queries";
import { useGradeScale } from "../../lib/useGradeScale";
import "./ExamsList.css";
import { dateFormat } from "../../lib/dates";

type Plan = RequestOutput<"plans.list">[number];
type Ring = RequestOutput<"plans.rings">[number];

/** "Scritto venerdì 22 gennaio", "Esame oggi", "Data da scegliere": when the exam is, in one line. */
export function useExamWhen() {
  const { t, i18n } = useTranslation();
  return (plan: Pick<Plan, "examAt" | "examLabel" | "daysToExam">) => {
    if (plan.examAt == null || plan.daysToExam == null) return t("exams.noDate");
    const label = plan.examLabel?.trim() || t("exams.examWord");
    const date = dateFormat(i18n.language, {
      weekday: "long",
      day: "numeric",
      month: "long",
    })(plan.examAt);
    if (plan.daysToExam === 0) return t("exams.whenToday", { label });
    return t(plan.daysToExam < 0 ? "exams.whenPast" : "exams.when", { label, date });
  };
}

/**
 * Esami: the student's exams as rows of one card, each with its three rings, its date and what to do next, then the
 * archived ones behind a toggle. Due flashcards from every exam sit as one line above the list.
 */
export function ExamsList({
  menu,
  menuDisabled,
  notice,
}: {
  /** The page's menu: the dots in the head and a right-click on it open the same items. */
  menu: MenuProps;
  menuDisabled?: boolean;
  notice?: ReactNode;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const plans = useQuery(plansQuery);
  const rings = useQuery(ringsQuery);
  const examless = useQuery(examlessDueQuery);
  const [showArchived, setShowArchived] = useState(false);
  const all = plans.data ?? [];
  const active = all.filter((plan) => !plan.archived);
  const archived = all.filter((plan) => plan.archived);
  const ringOf = new Map(rings.data?.map((ring) => [ring.planId, ring]));
  // Oggi is the student's whole day, so every exam's ring carries the same minutes: the first one tells the day.
  const day = active.map((plan) => ringOf.get(plan.id)?.todayMinutes).find((minutes) => minutes != null) ?? null;
  // With no exam at all, "Nuovo esame" is the empty page's own button and leaves the head, so it shows once.
  const noExams = plans.isSuccess && all.length === 0;
  const newExam = (
    <Button icon="plus" onClick={() => navigate("/plans/new")}>
      {t("exams.newPlan")}
    </Button>
  );
  const archiveToggle = (
    <Button
      variant="ghost"
      size="sm"
      icon="archive"
      className="px-exams-archbtn"
      expanded={showArchived}
      onClick={() => setShowArchived(!showArchived)}
    >
      <span className="px-exams-archlabel">
        {t("exams.statusArchived")}
        <Icon name="chevron-down" size={14} />
      </span>
    </Button>
  );

  return (
    <div className="px-exams">
      <MenuItemArea as="div" className="px-exams-head" menu={menu} region={t("exams.more")} disabled={menuDisabled}>
        <h1 className="title-1">{t("doors.exams")}</h1>
        <span className="px-exams-actions">
          <MenuButton rightClick menu={menu} label={t("exams.more")} disabled={menuDisabled} />
          {noExams ? null : newExam}
        </span>
      </MenuItemArea>
      {notice}
      {plans.isError ? (
        <div className="px-exams-error">
          <LoadError onRetry={() => void plans.refetch()} details={errorDetails(plans.error)}>
            {t("exams.loadFailed")}
          </LoadError>
        </div>
      ) : plans.isPending ? (
        <ExamsSkeleton label={t("components.loading")} />
      ) : (
        <>
          <DueLine plans={active} rings={rings.data} examless={examless.data?.count ?? 0} day={day} />
          {rings.isError ? (
            <div className="px-exams-error">
              <Notice
                tone="danger"
                action={{ label: t("components.notice.retry"), onClick: () => void rings.refetch() }}
              >
                {t("exams.ringsFailed")}
              </Notice>
            </div>
          ) : null}
          {active.length > 0 ? (
            <ul className={day ? "px-exams-list has-day" : "px-exams-list"} aria-label={t("exams.listLabel")}>
              {active.map((plan) => (
                <ExamRow
                  key={plan.id}
                  plan={plan}
                  ring={ringOf.get(plan.id)}
                  ringsPending={rings.isPending}
                  showDay={day != null}
                />
              ))}
            </ul>
          ) : archived.length > 0 ? (
            // Everything is archived: the line says where the exams are, and its button opens them.
            <EmptyState body={t("exams.allArchivedBody")} action={archiveToggle} />
          ) : examless.isPending ? (
            // The due line above is part of this page when flashcards with no exam are due, and then the block stays
            // small under it. The count decides, so the placeholder holds the block's place until it is known.
            <ExamsSkeleton label={t("components.loading")} />
          ) : (
            <EmptyState
              centred={(examless.data?.count ?? 0) === 0}
              art={<EmptyArt kind="exams" />}
              body={t("exams.emptyBody")}
              action={newExam}
            />
          )}
          {archived.length > 0 ? (
            <>
              {active.length > 0 ? archiveToggle : null}
              {showArchived ? (
                <Reveal>
                  <ul className="px-exams-list is-archived" aria-label={t("exams.archivedLabel")}>
                    {archived.map((plan) => (
                      <ArchivedRow key={plan.id} plan={plan} ring={ringOf.get(plan.id)} />
                    ))}
                  </ul>
                </Reveal>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

/**
 * "Oggi hai 17 flashcard da ripassare", which exams they come from, and one button to review them all. It counts what
 * the daily review will show: the exams' flashcards and the ones with no exam, even when there is no exam at all. Once
 * the student has studied today it says so first, "Oggi hai studiato 24 minuti su 60 · 17 flashcard da ripassare".
 */
function DueLine({
  plans,
  rings,
  examless,
  day,
}: {
  plans: Plan[];
  rings: Ring[] | undefined;
  examless: number;
  day: NonNullable<Ring["todayMinutes"]> | null;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const due = plans
    .map((plan) => ({ title: plan.title, count: rings?.find((ring) => ring.planId === plan.id)?.dueCards ?? 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count);
  const total = due.reduce((sum, entry) => sum + entry.count, examless);
  if (total === 0) return null;
  // The three largest by name, the rest as a count, so the line stays one line under the count.
  const named = due.slice(0, 3).map((entry) => t("exams.dueFrom", { count: entry.count, title: entry.title }));
  const rest = due.slice(3);
  if (rest.length > 0)
    named.push(
      t("exams.dueOthers", { count: rest.length, cards: rest.reduce((sum, entry) => sum + entry.count, 0) }),
    );
  if (examless > 0) named.push(t("exams.dueNoExam", { count: examless }));
  const split = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(named);
  // Under a minute reads as nothing studied, and a week with no hours has no goal to say it against.
  const studied = day && day.target > 0 && Math.round(day.done) >= 1 ? Math.round(day.done) : null;
  return (
    <div className="px-exams-due">
      <p>
        {studied != null
          ? `${t("exams.studiedDay", { count: studied, target: day!.target })} · ${t("exams.dueAfterStudy", { count: total })}`
          : t("exams.due", { count: total })}
        {named.length > 1 ? <span>{split}</span> : null}
      </p>
      <Button variant="secondary" onClick={() => navigate("/cards/due")}>
        {t("exams.reviewDue", { count: total })}
      </Button>
    </div>
  );
}

function ExamRow({
  plan,
  ring,
  ringsPending,
  showDay,
}: {
  plan: Plan;
  ring: Ring | undefined;
  ringsPending: boolean;
  /** The list has the day's minutes to show: every row keeps the column, so the rows line up. */
  showDay: boolean;
}) {
  const { t } = useTranslation();
  const when = useExamWhen();
  const { label, text } = useRingText(ring);
  const building = plan.status === "building";
  const next = ring?.next;
  return (
    <li>
      <Link className="px-exams-row" to={`/plans/${plan.id}`}>
        <span className="px-exams-ring">
          {building ? (
            <Logo working decorative size={40} />
          ) : ring ? (
            <ExamRings values={ring} size="sm" label={label} />
          ) : ringsPending ? (
            <ExamRings values={emptyRings} size="sm" label={t("components.loading")} />
          ) : null}
        </span>
        <span className="px-exams-name">
          <span className="px-exams-title">{plan.title}</span>
          <span className="px-exams-date">{when(plan)}</span>
        </span>
        {showDay ? (
          <span className="px-exams-today">
            {ring?.todayMinutes ? (
              <>
                <span className="px-exams-kicker">{t("rings.today")}</span>
                {text.today}
              </>
            ) : null}
          </span>
        ) : null}
        <span className="px-exams-next">
          {building ? (
            <>
              <span className="px-exams-kicker">{t("exams.building")}</span>
              {t("exams.buildingLine")}
            </>
          ) : next ? (
            <>
              <span className="px-exams-kicker">{t("exams.now")}</span>
              {next.topicTitle
                ? t("exams.next", { activity: t(`plans.path.activity.${next.activity}`), topic: next.topicTitle })
                : t(`plans.path.activity.${next.activity}`)}
            </>
          ) : ring ? (
            <>
              <span className="px-exams-kicker">{t("exams.now")}</span>
              {t("exams.nothingNext")}
            </>
          ) : null}
        </span>
        <Icon name="chevron-right" size={18} />
      </Link>
    </li>
  );
}

/** An archived exam: its name, when it was, and the preparation it ended with. */
function ArchivedRow({ plan, ring }: { plan: Plan; ring: Ring | undefined }) {
  const { t, i18n } = useTranslation();
  const grade = useGradeScale();
  const past = plan.examAt != null && plan.daysToExam != null && plan.daysToExam < 0;
  const month = past
    ? dateFormat(i18n.language, {
        month: "long",
        year: new Date(plan.examAt!).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
      })(plan.examAt!)
    : null;
  const when = month ? t("exams.takenIn", { month }) : t("exams.archivedOne");
  const line =
    ring?.preparation != null
      ? t("exams.archivedLine", { when, grade: grade.mastery(ring.preparation) })
      : when;
  return (
    <li>
      <Link className="px-exams-row" to={`/plans/${plan.id}`}>
        <span className="px-exams-title">{plan.title}</span>
        <span className="px-exams-date">{line}</span>
        <Icon name="chevron-right" size={18} />
      </Link>
    </li>
  );
}

/** The list's shape while it loads from this computer: a ring and two lines per row, after 150 ms. */
function ExamsSkeleton({ label }: { label: string }) {
  return (
    <div className="px-exams-list px-skeleton" role="status" aria-label={label}>
      {[46, 38, 52].map((width) => (
        <div className="px-exams-row is-skeleton" key={width} aria-hidden>
          <span className="px-exams-ring">
            <i className="px-skeleton-bar is-ring" />
          </span>
          <span className="px-exams-name">
            <i className="px-skeleton-bar is-title" style={{ width: `${width}%` }} />
            <i className="px-skeleton-bar" style={{ width: "62%" }} />
          </span>
          <span className="px-exams-name">
            <i className="px-skeleton-bar" style={{ width: "30%" }} />
            <i className="px-skeleton-bar" style={{ width: "70%" }} />
          </span>
          <span />
        </div>
      ))}
    </div>
  );
}
