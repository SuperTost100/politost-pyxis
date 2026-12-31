import { openSourceViewer } from "../../components/SourceViewer";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, type MenuProps } from "antd";
import { Download, MessageCircleQuestion, Undo2 } from "lucide-react";
import "./CardsPage.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { normalizeMathDelimiters } from "@shared/math-delimiters";
import { spokenText } from "@shared/spoken-math";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { CitationChip } from "../../components/CitationChip";
import { useConfirm } from "../../components/Dialog";
import { MenuButton, MenuItemArea } from "../../components/ItemMenu";
import { Logo } from "../../components/Logo";
import { MarkdownView } from "../../components/MarkdownView";
import { ExportButton } from "../share/ExportButton";
import { errorDetails } from "../../lib/errorDetails";
import { invoke } from "../../lib/ipc";
import { useActiveTime } from "./activeTime";
import { ReviewProgress, useReviewSession } from "./ReviewProgress";
import { reviewSessionKey } from "./reviewSession";
import { nextLearningDue, trackLearning, type LearningCards } from "./learningCards";
import { SessionEnd, type Upcoming } from "./SessionEnd";
import { RATINGS, type RatingName, type SeenCard } from "./sessionSummary";

import { clozeAnswer, clozeQuestion, isCloze } from "../../../../core/study/cloze";
import { Notice } from "../../components/Notice";
import { LoadError } from "../../components/LoadError";
import { usePlan, useSubjects } from "../../lib/queries";
import { refreshPlan } from "../../lib/refreshPlan";
import { CardFaceFields } from "../../components/CardFaceFields";
import { NewCardButton } from "./NewCardButton";
import { BarTool, StudyLayout } from "./StudyBar";
import { leadsTo, usePlace } from "../../app/usePlace";
import { focusInOpenSurface } from "../../lib/pageKeys";
import { reviewSeconds } from "@shared/review-time";
import { cardsLine } from "./barLines";
import { Working } from "../../components/Working";
import { localizeSection } from "../../lib/sourcePlaces";

/** The last change the student can take back from the review: a rating, a suspend, or deleting a card Pyxis wrote. */
type Undoable =
  | { kind: "rate"; cardId: string; reviewId: string; rating: RatingName; intervalDays: number }
  | { kind: "suspend" | "delete"; cardId: string };

/** Keys for the card's menu, listed in the shortcuts dialog. Space, 1 to 4 and U work on the card itself. */
const MENU_KEYS = { edit: "e", suspend: "s", delete: "d" } as const;

/** A card's text without its Markdown emphasis and with its formulas as a screen reader says them, for a label. */
const plainText = (markdown: string) => spokenText(normalizeMathDelimiters(markdown).replace(/\*\*/g, ""));

export function CardsPage() {
  const { t } = useTranslation();
  const { planId, topicId, subjectId } = useParams();
  // A subject's flashcards with no exam, reviewed on their own.
  const bySubject = Boolean(subjectId);
  // Without a plan or a subject these are Oggi's due cards from every plan and subject, closest exam first.
  const everywhere = !planId && !bySubject;
  // Without a topic this is the Review session: its stored cards, then its questions.
  const reviewing = !topicId && Boolean(planId);
  // Opened from a finished step on the path: looking again starts no card generation and records no step, unless the
  // student rates a card.
  const [searchParams] = useSearchParams();
  const looking = Boolean(topicId) && searchParams.get("review") === "1";
  // The Flashcard section narrows the daily review to one subject (`none`: the cards with no subject), and with
  // `exam=none` to that subject's cards with no exam. Without a subject, `exam=<id>` is one exam's due cards, the ones its
  // page counts, and `topic=none` those of them with no topic.
  const onlyParam = everywhere ? searchParams.get("subject") : null;
  const examParam = everywhere ? searchParams.get("exam") : null;
  const noTopic = searchParams.get("topic") === "none";
  const only =
    onlyParam != null
      ? { subjectId: onlyParam === "none" ? null : onlyParam, examless: examParam === "none" }
      : examParam != null && examParam !== "none"
        ? { planId: examParam, noTopic }
        : null;
  const examOnly = only && "planId" in only ? only.planId : undefined;
  const reviewQueue = useReviewSession(planId, reviewing);
  const navigate = useNavigate();
  const client = useQueryClient();
  const ratingLock = useRef(false);
  const [ratingPending, setRatingPending] = useState(false);
  const [ratingError, setRatingError] = useState(false);
  // Saving, suspending or deleting a card that fails says so instead of doing nothing.
  const [actionFailed, setActionFailed] = useState(false);
  const act = (request: Promise<unknown>, then: () => unknown) => {
    setActionFailed(false);
    return request.then(then, () => setActionFailed(true));
  };
  const [showBack, setShowBack] = useState(false);
  // The face the card shows. It follows showBack half-way through the turn, when the card is edge-on; showBack changes
  // at once, so Space and then a rating key right after still rate.
  const [face, setFace] = useState(false);
  const [phase, setPhase] = useState<"out" | "in" | null>(null);
  const turnTimers = useRef<number[]>([]);
  const stopTurn = () => {
    for (const timer of turnTimers.current) window.clearTimeout(timer);
    turnTimers.current = [];
  };
  useEffect(() => stopTurn, []);
  /** Turns the card to its other face: it turns away until edge-on, shows the other face, and turns back in. */
  function turn() {
    // The control that turned the card goes away with its face, so the focus moves to the new face: the question and
    // answer, which a screen reader then reads, or Gira again. Focus elsewhere on the page stays where it is.
    const focus = document.activeElement;
    turnFocus.current = !focus || focus === document.body || Boolean(stage.current?.contains(focus));
    const next = !showBackRef.current;
    showBackRef.current = next;
    setShowBack(next);
    stopTurn();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setFace(next);
      setPhase(null);
      return;
    }
    setPhase("out");
    turnTimers.current.push(
      window.setTimeout(() => {
        setFace(next);
        setPhase("in");
        turnTimers.current.push(window.setTimeout(() => setPhase(null), 200));
      }, 160),
    );
  }
  const showBackRef = useRef(false);
  const stage = useRef<HTMLDivElement>(null);
  const answer = useRef<HTMLDivElement>(null);
  const flipButton = useRef<HTMLButtonElement>(null);
  const turnFocus = useRef(false);
  useEffect(() => {
    if (!turnFocus.current) return;
    turnFocus.current = false;
    (face ? answer.current : flipButton.current)?.focus();
  }, [face]);
  const [lastAction, setLastAction] = useState<Undoable | null>(null);
  // A card brought back by Undo shows next, wherever the deck would sort it.
  const [pinned, setPinned] = useState<string | null>(null);
  const confirm = useConfirm();
  // Every answer given in this session, with the card as it was shown. It lives in this page's memory only, like the
  // summary it replaces: leaving the page ends it, and the ratings themselves stay stored.
  const [seen, setSeen] = useState<SeenCard[]>([]);
  // Cards rated into a short learning step come back in this session instead of ending it.
  const [learning, setLearning] = useState<LearningCards>({});
  const [editing, setEditing] = useState(false);
  const [draftFront, setDraftFront] = useState("");
  const [draftBack, setDraftBack] = useState("");
  // The bar's New flashcard form; while it is open the card's keys are the form's.
  const [adding, setAdding] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const cards = useQuery({
    queryKey: ["cards", planId, topicId],
    enabled: Boolean(planId) && !reviewing,
    queryFn: () =>
      invoke("study.cards", { planId: planId ?? "", topicId }),
  });
  const dueEverywhere = useQuery({
    queryKey: ["cards-everywhere", onlyParam, examParam, noTopic],
    enabled: everywhere,
    queryFn: () => invoke("study.dueEverywhere", only ?? {}),
  });
  const subjectCards = useQuery({
    queryKey: ["subject-cards", subjectId],
    enabled: bySubject,
    queryFn: () => invoke("study.subjectCards", { subjectId: subjectId ?? "" }),
  });
  const subjects = useSubjects();
  const subjectName = only
    ? "planId" in only
      ? undefined
      : only.subjectId == null
      ? t("cardBrowser.noSubject")
      : subjects.data?.find((item) => item.id === only.subjectId)?.name
    : subjects.data?.find((item) => item.id === subjectId)?.name;
  const deck = everywhere ? dueEverywhere : bySubject ? subjectCards : cards;
  const parked = useQuery({
    queryKey: ["card-suspended", planId, topicId],
    enabled: Boolean(planId && topicId),
    queryFn: () =>
      invoke("study.suspended", {
        planId: planId ?? "",
        topicId: topicId ?? "",
      }),
  });
  const queue = useQuery({
    queryKey: ["card-queue", planId, topicId],
    enabled: Boolean(planId && topicId),
    queryFn: () =>
      invoke("study.queue", { planId: planId ?? "", topicId: topicId ?? "" }),
  });
  // Cards are built by a durable job; opening the page only starts it once per topic and watches it.
  const build = useQuery({
    queryKey: ["cards-build", planId, topicId],
    enabled: Boolean(planId && topicId),
    queryFn: () =>
      invoke("study.cardsBuild", {
        planId: planId ?? "",
        topicId: topicId ?? "",
      }),
    refetchInterval: (query) =>
      ["queued", "running"].includes(query.state.data?.state ?? "")
        ? 1500
        : false,
  });
  const buildState = build.data?.state;
  const building = buildState === "queued" || buildState === "running";
  const buildStopped =
    buildState === "failed" ||
    buildState === "cancelled" ||
    buildState === "interrupted";
  const [startFailed, setStartFailed] = useState(false);
  const requested = useRef("");
  async function generate() {
    if (!planId || !topicId) return;
    setStartFailed(false);
    try {
      await invoke("study.cardsGenerate", { planId, topicId });
    } catch {
      setStartFailed(true);
    }
    await Promise.all([build.refetch(), refresh()]);
  }
  useEffect(() => {
    const key = `${planId}:${topicId}`;
    if (looking || !build.isSuccess || build.data !== null || requested.current === key)
      return;
    requested.current = key;
    void generate();
  }, [looking, build.isSuccess, build.data, planId, topicId]);
  useEffect(() => {
    if (buildState === "succeeded") void refresh();
  }, [buildState]);
  // The build stores its cards a batch at a time and moves its progress with each one: show them as they arrive.
  const buildProgress = build.data?.progress ?? 0;
  useEffect(() => {
    if (building && buildProgress > 0) void refresh();
  }, [buildProgress]);
  const deckCards = everywhere
    ? dueEverywhere.data
    : bySubject
      ? subjectCards.data
      : reviewing
      ? reviewQueue.data?.cards
      : cards.data;
  const card =
    deckCards?.find((item) => item.id === pinned) ?? deckCards?.[0];
  // Oggi's cards come from several plans and subjects; the card on screen says which one it belongs to.
  const shownCard = everywhere ? dueEverywhere.data?.find((item) => item.id === card?.id) : undefined;
  const cardPlanId = everywhere ? (shownCard?.planId ?? undefined) : planId;
  const cardPlace = shownCard ? (shownCard.planTitle ?? shownCard.subject ?? undefined) : undefined;
  useActiveTime(cardPlanId, topicId ?? (everywhere ? (card?.topicId ?? null) : null));
  // The plan and topic of each card rated here, so each plan's path gets its own cards step. A rating belongs to its
  // review, so taking it back removes that entry; a card with no exam, or no topic, has no entry to remove.
  const [ratedIn, setRatedIn] = useState<
    Array<{ reviewId: string; planId: string; topicId: string; rating: (typeof RATINGS)[number] }>
  >([]);
  const plan = usePlan(cardPlanId);
  // The exam whose due cards these are, when its page opened them: the way back and the title name it.
  const exam = usePlan(examOnly);
  const topicTitle = topicId ? plan.data?.topics.find((topic) => topic.id === topicId)?.title : undefined;
  // Until the deck arrives (and the topic's build is known) "No cards are due." would be a guess.
  const shown = everywhere ? dueEverywhere : bySubject ? subjectCards : reviewing ? reviewQueue : cards;
  const deckLoading = shown.isLoading || (!reviewing && build.isLoading);
  // Said aloud when a rating brings up the next card; the old card's buttons are gone and focus falls to the page.
  // Until the rating's refresh has replaced the deck, the card shown is still the one just rated.
  const nextCardText =
    seen.length > 0 && !ratingPending && !ratingError && card
      ? plainText(isCloze(card.front) ? clozeQuestion(card.front) : card.front)
      : "";
  const [recorded, setRecorded] = useState(false);
  const [finishFailed, setFinishFailed] = useState(false);
  /** Records this topic's card session on the path: when its last due card is rated, or when the student closes it. */
  async function finishSession(): Promise<boolean> {
    if (everywhere) return finishEverywhere();
    // A subject's cards with no exam belong to no path.
    if (bySubject) return true;
    if (!planId || !topicId) return false;
    if (recorded) return true;
    setFinishFailed(false);
    try {
      await invoke("plans.complete", {
        planId,
        activity: "cards",
        topicId,
        ...(seen.length
          ? {
              result: {
                correct: seen.filter((item) => item.rating === "good" || item.rating === "easy").length,
                total: seen.length,
              },
            }
          : {}),
      });
      setRecorded(true);
      await refreshPlan(client, planId);
      return true;
    } catch {
      setFinishFailed(true);
      return false;
    }
  }
  /** Oggi's session records a cards step on each topic it rated, in each plan. */
  async function finishEverywhere(): Promise<boolean> {
    if (recorded || ratedIn.length === 0) return true;
    setFinishFailed(false);
    const groups = new Map<string, typeof ratedIn>();
    for (const entry of ratedIn) {
      const key = `${entry.planId}\n${entry.topicId}`;
      groups.set(key, [...(groups.get(key) ?? []), entry]);
    }
    try {
      for (const entries of groups.values())
        await invoke("plans.complete", {
          planId: entries[0]!.planId,
          activity: "cards",
          topicId: entries[0]!.topicId,
          result: {
            correct: entries.filter((entry) => entry.rating === "good" || entry.rating === "easy")
              .length,
            total: entries.length,
          },
        });
      setRecorded(true);
      await refreshPlan(client, ...ratedIn.map((entry) => entry.planId));
      return true;
    } catch {
      setFinishFailed(true);
      return false;
    }
  }
  const learningDue = reviewing ? null : nextLearningDue(learning);
  const waiting = !card && deck.isSuccess && learningDue != null;
  useEffect(() => {
    if (!waiting || learningDue == null) return;
    const due = window.setTimeout(
      () => {
        void deck.refetch().then(() => {
          // A card that is still due shows up now; one deleted or suspended meanwhile stops the wait.
          const now = Date.now();
          setLearning((current) =>
            Object.fromEntries(Object.entries(current).filter(([, at]) => at > now)),
          );
        });
      },
      Math.max(0, learningDue - Date.now()) + 500,
    );
    return () => clearTimeout(due);
  }, [waiting, learningDue]);
  const sessionOver =
    !reviewing && seen.length > 0 && deck.isSuccess && !card && learningDue == null;
  useEffect(() => {
    if (sessionOver) void finishSession();
  }, [sessionOver]);
  // When the card on screen appeared: a rating reports how long it took, which Oggi counts as study time.
  const shownAt = useRef(Date.now());
  // The session's end says what comes back later, read from the same cards the session read.
  const dueScope = everywhere
    ? { scope: "everywhere" as const, ...(only ? { only } : {}) }
    : bySubject
      ? { scope: "subject" as const, subjectId: subjectId ?? "" }
      : planId && topicId
        ? { scope: "topic" as const, planId, topicId }
        : null;
  const dueLater = useQuery({
    queryKey: ["due-later", dueScope, seen.length],
    enabled: sessionOver && dueScope != null,
    gcTime: 0,
    queryFn: () => invoke("study.dueLater", dueScope!),
  });
  // A read that has not landed, or is being redone after Undo and another answer, is not an answer yet. One that
  // failed is not an empty schedule either: the end says it could not read it and offers another try.
  const upcoming: Upcoming = dueLater.isError
    ? { status: "failed", retrying: dueLater.isFetching }
    : dueLater.isFetching || !dueLater.data
      ? { status: "loading" }
      : { status: "ready", ...dueLater.data };
  // The answers the end lists. A Ripasso reads them from its stored reviews, so they are still there after the student
  // leaves and comes back. Once its last card is answered a review with nothing else to ask is finished and has no
  // session to resume, so the end reads the finished one instead: the page's own count would miss the answers given
  // before the page was opened again.
  const readFinished = reviewing && reviewQueue.isSuccess && !reviewQueue.data && !card;
  const finishedReview = useQuery({
    queryKey: [...reviewSessionKey(planId), "finished"],
    enabled: readFinished,
    gcTime: 0,
    queryFn: () => invoke("study.reviewSession", { planId: planId ?? "", finished: true }),
  });
  // The page is not empty while that read is on its way, so it shows nothing yet rather than "No cards are due."
  const finishedLoading = readFinished && finishedReview.isPending;
  // Until that read has landed there are no answers to list: this visit's own would be only part of the review's.
  const answers = !reviewing
    ? seen
    : readFinished
      ? finishedReview.isSuccess
        ? (finishedReview.data?.answers ?? seen)
        : []
      : (reviewQueue.data?.answers ?? seen);
  // The session is on its last screen: a card waits for its next learning step, or nothing is due any more; in a Ripasso
  // the cards are done, once the finished review's answers are read.
  const ended =
    answers.length > 0 &&
    !card &&
    (reviewing ? reviewQueue.isSuccess && !(readFinished && finishedReview.isFetching) : deck.isSuccess);
  const waitingCards = useMemo(
    () => (reviewing ? [] : Object.entries(learning).map(([cardId, dueAt]) => ({ cardId, dueAt }))),
    [learning, reviewing],
  );
  useEffect(() => {
    shownAt.current = Date.now();
    setEditing(false);
    stopTurn();
    showBackRef.current = false;
    setShowBack(false);
    setFace(false);
    setPhase(null);
  }, [card?.id]);

  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["cards", planId, topicId] }),
      client.invalidateQueries({ queryKey: ["cards-everywhere"] }),
      client.invalidateQueries({ queryKey: ["subject-cards", subjectId] }),
      client.invalidateQueries({ queryKey: ["review-session", planId] }),
      client.invalidateQueries({ queryKey: ["card-queue", planId, topicId] }),
      client.invalidateQueries({
        queryKey: ["card-suspended", planId, topicId],
      }),
    ]);
  }

  async function rate(rating: (typeof RATINGS)[number]) {
    if (!card || ratingLock.current) return;
    ratingLock.current = true;
    setRatingPending(true);
    setRatingError(false);
    try {
      const state = await invoke("study.rate", {
        cardId: card.id,
        rating,
        // A clock that went back sends no time; the rating is saved either way.
        seconds: reviewSeconds((Date.now() - shownAt.current) / 1000) ?? undefined,
      });
      setLastAction({
        kind: "rate",
        cardId: card.id,
        reviewId: state.reviewId,
        rating,
        intervalDays: state.intervalDays,
      });
      setPinned(null);
      stopTurn();
      // The next card, or this one again with no other card between, starts its own time.
      shownAt.current = Date.now();
      showBackRef.current = false;
      setShowBack(false);
      setFace(false);
      setPhase(null);
      setSeen((current) => [
        ...current,
        {
          cardId: card.id,
          reviewId: state.reviewId,
          rating,
          front: card.front,
          subject: (everywhere ? shownCard?.subject : bySubject ? subjectName : plan.data?.subject) ?? null,
        },
      ]);
      if (everywhere && cardPlanId && card.topicId)
        setRatedIn((current) => [
          ...current,
          { reviewId: state.reviewId, planId: cardPlanId, topicId: card.topicId!, rating },
        ]);
      setLearning((current) => trackLearning(current, card.id, state, Date.now()));
      await refresh();
    } catch {
      setRatingError(true);
    } finally {
      ratingLock.current = false;
      setRatingPending(false);
    }
  }

  /** Takes back the last rating, suspend or delete, and shows that card again. */
  async function undo() {
    if (!lastAction || ratingLock.current) return;
    ratingLock.current = true;
    setRatingPending(true);
    setActionFailed(false);
    const action = lastAction;
    try {
      if (action.kind === "rate") {
        await invoke("study.undoRate", { reviewId: action.reviewId });
        setSeen((current) => current.filter((item) => item.reviewId !== action.reviewId));
        setRatedIn((current) => current.filter((entry) => entry.reviewId !== action.reviewId));
        setLearning((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([id]) => id !== action.cardId),
          ),
        );
      } else if (action.kind === "suspend")
        await invoke("study.suspend", { cardId: action.cardId, suspended: false });
      else await invoke("study.restore", { cardId: action.cardId });
      setLastAction(null);
      setPinned(action.cardId);
      await refresh();
    } catch {
      setActionFailed(true);
    } finally {
      ratingLock.current = false;
      setRatingPending(false);
    }
  }

  function startEdit() {
    if (!card) return;
    setDraftFront(card.front);
    setDraftBack(card.back);
    setEditing(true);
  }

  function suspend() {
    if (!card) return;
    const cardId = card.id;
    act(invoke("study.suspend", { cardId, suspended: true }), () => {
      setLastAction({ kind: "suspend", cardId });
      setPinned(null);
      stopTurn();
      showBackRef.current = false;
      setShowBack(false);
      setFace(false);
      setPhase(null);
      void refresh();
    });
  }

  /** A card Pyxis wrote goes to Removed and Undo brings it back; a hand-made card is gone for good, so it asks first. */
  function remove() {
    if (!card) return;
    const cardId = card.id;
    const run = () =>
      act(invoke("study.remove", { cardId }), () => {
        setLastAction(card.handMade ? null : { kind: "delete", cardId });
        setPinned(null);
        stopTurn();
        showBackRef.current = false;
        setShowBack(false);
        setFace(false);
        setPhase(null);
        return refresh();
      });
    if (!card.handMade) return void run();
    void confirm({
      title: t("cardBrowser.deleteTitle"),
      body: t("cardBrowser.deleteHandMade"),
      confirm: t("cards.deleteConfirm"),
      tone: "danger",
      // The dialog stays, busy, until the card is deleted and the deck read again; a failure is said on the page.
      run,
    });
  }

  const [askFailed, setAskFailed] = useState(false);
  /** Opens a tutor chat about this card: its front, its back and the passage it came from. */
  async function askTutor() {
    if (!card) return;
    setAskFailed(false);
    try {
      const passage = card.passageId
        ? (await invoke("sources.passage", { passageId: card.passageId })).find(
            (item) => item.id === card.passageId,
          )
        : undefined;
      const front = isCloze(card.front) ? clozeAnswer(card.front) : card.front;
      const body = [
        `${t("cards.front")}: ${front}`,
        `${t("cards.back")}: ${card.back}`,
        passage
          ? `${t("cards.askSource", { section: localizeSection(passage.sectionPath, t, passage.locator.heading) ?? "" }).trim()}\n${passage.text}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const seeded = await invoke("chats.seed", {
        kind: "answer",
        title: front.slice(0, 80),
        body,
        sourceIds: card.sourceId ? [card.sourceId] : undefined,
        planId: cardPlanId,
        subject: plan.data?.subject ?? shownCard?.subject ?? subjectName ?? undefined,
      });
      // Leaving for the tutor ends the visit like the X does, so the ratings so far reach the path.
      if (!reviewing && seen.length > 0 && !recorded && !(await finishSession())) return;
      navigate(`/ask/${seeded.chatId}`);
    } catch {
      setAskFailed(true);
    }
  }

  /** Every way out: a session with ratings is recorded on the path first, and a failure keeps the student here. */
  function leaveTo(path: string) {
    if (reviewing || seen.length === 0 || recorded) return navigate(path);
    void finishSession().then((ok) => ok && navigate(path));
  }
  // The way back records a session with ratings first, like every way out; a failure keeps the student here. A topic's
  // cards go by the topic elsewhere and a subject's by the subject.
  const parentTitle = examOnly ? exam.data?.title : planId ? plan.data?.title : undefined;
  const placeName = topicTitle ?? (bySubject ? subjectName : undefined);
  const back = usePlace({
    name: placeName ? { text: placeName } : null,
    parent: parentTitle && !reviewing ? { name: { text: parentTitle } } : undefined,
    beforeLeave: () => (reviewing || seen.length === 0 || recorded ? Promise.resolve(true) : finishSession()),
  });

  // A session of an exam's cards that began on the exam: its end names the exam and goes back there. One that began
  // elsewhere (the Flashcard section, a chat) keeps "Per oggi basta", which goes back to where it began.
  const examId = planId ?? examOnly;
  const toExam = examId && leadsTo(back, `/plans/${examId}`) ? () => back!.go() : undefined;

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (
        editing ||
        adding ||
        ratingLock.current ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.repeat
      )
        return;
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea, select, button, [contenteditable=true]") || focusInOpenSurface(target)) return;
      const letter = event.key.toLowerCase();
      if (letter === "u" && lastAction) {
        event.preventDefault();
        void undo();
        return;
      }
      if (!card) return;
      if (event.code === "Space") {
        event.preventDefault();
        turn();
      } else if (showBack && /^[1-4]$/.test(event.key)) {
        event.preventDefault();
        void rate(RATINGS[Number(event.key) - 1]!);
      } else if (letter === MENU_KEYS.edit) {
        event.preventDefault();
        startEdit();
      } else if (letter === MENU_KEYS.suspend) {
        event.preventDefault();
        suspend();
      } else if (letter === MENU_KEYS.delete) {
        event.preventDefault();
        remove();
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [card, editing, adding, showBack, lastAction]);

  // Oggi has no per-topic count: what is rated plus what is still queued, at most 20 queued at a time.
  const sessionTotal = reviewing
    ? (reviewQueue.data?.progress.total ?? 0)
    : seen.length +
      (everywhere
        ? (dueEverywhere.data?.length ?? 0)
        : bySubject
          ? (subjectCards.data?.length ?? 0)
          : (queue.data?.due ?? 0));
  const sessionDone = reviewing ? (reviewQueue.data?.progress.done ?? 0) : seen.length;
  // The header counts the card on screen: the first card reads "1 of 20".
  const sessionAt = Math.min(sessionTotal, sessionDone + (card ? 1 : 0));
  // New cards past today's limit wait for another day; the deck counts say how many of them this session holds.
  const freshToday = queue.data ? Math.min(queue.data.fresh, queue.data.newToday.left) : 0;
  // Export carries active and suspended cards; with neither there is nothing to export.
  const noCards =
    !queue.data ||
    (queue.data.fresh + queue.data.learning + queue.data.mastered === 0 && !parked.data?.length);
  // Today's new cards are used up and the topic still has new ones: say why the deck stops.
  const capped =
    !reviewing &&
    queue.data != null &&
    queue.data.newToday.left === 0 &&
    queue.data.fresh > 0;
  const undoText = !lastAction
    ? ""
    : lastAction.kind === "rate"
      ? `${t("cards.rated", { rating: t(`cards.${lastAction.rating}`) })} ${
          lastAction.intervalDays === 0
            ? t("cards.nextLearning")
            : t("cards.next", { count: lastAction.intervalDays })
        }.`
      : t(lastAction.kind === "suspend" ? "cards.suspended" : "cards.deleted");

  // Stops the cards being written; those already written stay.
  const cancelBuild = build.data ? (
    <Button
      type="text"
      size="small"
      onClick={() =>
        void invoke("jobs.cancel", { jobId: build.data?.jobId ?? "" }).then(() => build.refetch())
      }
    >
      {t("jobs.cancel")}
    </Button>
  ) : null;
  // The three-dots menu of the card on show, which a right-click on the card opens too. It holds the actions only: their
  // keys are in Help's shortcuts dialog.
  const cardMenu: MenuProps = {
    items: [
      { key: "edit", label: t("cards.edit") },
      { key: "suspend", label: t("cards.suspend") },
      // A hand-made card asks first; one Pyxis wrote goes to Removed and Undo brings it back.
      { key: "delete", label: t(card?.handMade ? "cards.delete" : "cards.deleteNow"), danger: true },
    ],
    onClick: ({ key }) => (key === "edit" ? startEdit() : key === "suspend" ? suspend() : remove()),
  };
  return (
    <StudyLayout
      back={back}
      title={
        everywhere
          ? [
              t("oggi.cardsTitle"),
              examOnly ? exam.data?.title : only ? subjectName : null,
              examOnly && noTopic ? t("cardBrowser.noTopic") : null,
            ]
              .filter(Boolean)
              .join(" \u00b7 ")
          : bySubject
            ? (subjectName ?? t("cards.title"))
            : reviewing
              ? t("cards.reviewTitle")
              : (topicTitle ?? t("cards.title"))
      }
      subtitle={cardsLine(t, { place: cardPlace, at: sessionAt, total: sessionTotal })}
      tools={
        <>
          {reviewing || everywhere ? null : (
            <NewCardButton
              open={adding}
              onOpenChange={setAdding}
              onAdd={async (front, back) => {
                await invoke(
                  "study.save",
                  bySubject ? { subjectId, front, back } : { planId, topicId, front, back },
                );
                void refresh();
              }}
            />
          )}
          {/* With a card on screen Undo sits under it, with the line about what it takes back. The end screen has no
              such line, so there it is a tool of the bar. Before anything is rated there is nothing to take back. */}
          {lastAction && ended ? (
            <BarTool
              icon={<Undo2 size={16} strokeWidth={1.75} aria-hidden />}
              label={t("cards.undoLast")}
              disabled={adding || ratingPending}
              aria-keyshortcuts="U"
              onClick={() => void undo()}
            />
          ) : null}
        </>
      }
      menu={
        reviewing || everywhere || bySubject ? undefined : (
          <MenuButton
            rightClick
            menu={{
              items: [{ key: "export", icon: <Download size={16} aria-hidden />, label: t("export.title"), disabled: noCards }],
              onClick: () => setExportOpen(true),
            }}
            label={t("cards.moreOnCards")}
          />
        )
      }
    >
      <section className="px-cards">
        {looking && !recorded ? <Notice tone="info">{t("cards.reviewing")}</Notice> : null}
        {ratingError ? (
          <Notice tone="danger">{t("cards.rateFailed")}</Notice>
        ) : null}
        {actionFailed ? (
          <Notice tone="danger">{t("cards.actionFailed")}</Notice>
        ) : null}
        {askFailed ? (
          <Notice tone="danger">{t("cards.askFailed")}</Notice>
        ) : null}
        {building && card ? (
          <Working line={t("cards.building")} action={cancelBuild} />
        ) : building ? (
          // The card below already shows the mark at work; this line only says what happens and how to stop it.
          <Notice
            tone="info"
            action={
              build.data
                ? {
                    label: t("jobs.cancel"),
                    onClick: () =>
                      void invoke("jobs.cancel", { jobId: build.data?.jobId ?? "" }).then(() => build.refetch()),
                  }
                : undefined
            }
          >
            {t("cards.building")}
          </Notice>
        ) : startFailed || buildStopped ? (
          <Notice
            tone={buildState === "cancelled" ? "info" : "danger"}
            action={{ label: t("cards.generateAgain"), onClick: () => void generate() }}
          >
            {t(buildState === "cancelled" ? "cards.buildCancelled" : "cards.buildFailed")}
          </Notice>
        ) : null}
        {reviewing && reviewQueue.data ? (
          <ReviewProgress progress={reviewQueue.data.progress} />
        ) : null}
        {/* One row: the deck counts, then what you can do with the deck. */}
        <div className="px-cards-toolbar">
          {queue.data ? (
            <p className="small">
              {freshToday < queue.data.fresh
                ? t("cards.freshToday", { count: queue.data.fresh, today: freshToday })
                : t("cards.fresh", { count: queue.data.fresh })}
              {" · "}
              {t("cards.learning", { count: queue.data.learning })}
              {" · "}
              {t("cards.mastered", { count: queue.data.mastered })}
            </p>
          ) : null}
          {reviewing || everywhere || bySubject ? null : (
            <ExportButton
              planId={planId ?? ""}
              topicId={topicId}
              kind="cards"
              open={exportOpen}
              onOpenChange={setExportOpen}
            />
          )}
        </div>
        {finishFailed ? (
          <Notice tone="danger">{t("planOverview.failed")}</Notice>
        ) : null}
        <div className="visually-hidden" role="status" aria-live="polite">
          {nextCardText ? t("cards.nextCard", { front: nextCardText }) : ""}
        </div>
        {!card ? (
          building ? (
            // While the first cards are written, a card waits where they will appear, with the mark at work.
            <div className="px-cards-stage">
              <div className="px-card px-card-waiting" role="status">
                <Logo size={40} working decorative />
                <p>{t("cards.writingFirst")}</p>
              </div>
            </div>
          ) : deckLoading || finishedLoading ? null : shown.isError ? (
            <LoadError
              onRetry={() => void shown.refetch()}
              details={errorDetails(shown.error)}
            >
              {t("cards.loadFailed")}
            </LoadError>
          ) : readFinished && finishedReview.isError ? (
            <LoadError onRetry={() => void finishedReview.refetch()} details={errorDetails(finishedReview.error)}>
              {t("cards.loadFailed")}
            </LoadError>
          ) : ended ? (
            <>
              <SessionEnd
                seen={answers}
                waiting={waitingCards}
                upcoming={upcoming}
                onRetry={() => void dueLater.refetch()}
                stopBusy={Boolean(back?.busy)}
                onExam={toExam}
                review={
                  reviewing
                    ? {
                        next: reviewQueue.data?.next ?? "done",
                        action:
                          reviewQueue.data?.next === "questions" ? (
                            <Button
                              type="primary"
                              shape="round"
                              onClick={() =>
                                navigate(
                                  `/plans/${planId ?? ""}/review/questions?attempt=${encodeURIComponent(reviewQueue.data?.attemptId ?? "")}`,
                                )
                              }
                            >
                              {t("cards.reviewQuestions")}
                            </Button>
                          ) : reviewQueue.data?.next === "waiting" ? (
                            <Notice
                              tone="info"
                              action={{
                                label: t("cards.reviewWaitingOpen"),
                                onClick: () => navigate(`/plans/${planId ?? ""}/review`),
                              }}
                            >
                              {t("cards.reviewWaiting", { count: reviewQueue.data.progress.questionsPending })}
                            </Notice>
                          ) : null,
                      }
                    : undefined
                }
                onStop={() => (back ? back.go() : leaveTo("/flashcards"))}
              />
              {capped ? (
                <p className="body">
                  {t("cards.dailyLimit", { count: queue.data?.newToday.limit ?? 0 })}{" "}
                  <Link
                    to="/settings/flashcards"
                    onClick={(event) => {
                      event.preventDefault();
                      leaveTo("/settings/flashcards");
                    }}
                  >
                    {t("cards.changeLimit")}
                  </Link>
                </p>
              ) : null}
            </>
          ) : capped ? (
            <p className="body">
              {t("cards.dailyLimit", { count: queue.data?.newToday.limit ?? 0 })}{" "}
              <Link
                to="/settings/flashcards"
                onClick={(event) => {
                  event.preventDefault();
                  leaveTo("/settings/flashcards");
                }}
              >
                {t("cards.changeLimit")}
              </Link>
            </p>
          ) : (
            <p className="body">{t("cards.empty")}</p>
          )
        ) : (
          <div className="px-cards-stage" ref={stage}>
            {sessionTotal > 0 && !reviewing ? (
              <div
                className="px-cards-progress"
                role="progressbar"
                aria-label={t("cards.progressLabel")}
                aria-valuemin={0}
                aria-valuemax={sessionTotal}
                aria-valuenow={sessionDone}
              >
                <i style={{ width: `${(100 * sessionDone) / sessionTotal}%` }} />
              </div>
            ) : null}
            {/* The card turns over when it shows its other face: data-turn is "out" until it is edge-on, then "in". */}
            <MenuItemArea
              as="article"
              menu={cardMenu}
              disabled={ratingPending || editing}
              className="px-card"
              aria-label={t("cards.card")}
              data-face={face ? "back" : "front"}
              data-turn={phase ?? undefined}
            >
              <div className="px-card-top">
                <MenuButton menu={cardMenu} label={t("cards.more")} disabled={ratingPending || editing || adding} />
              </div>
              {editing ? (
                <div className="px-card-edit">
                  <CardFaceFields
                    idPrefix="card"
                    front={draftFront}
                    back={draftBack}
                    onFront={setDraftFront}
                    onBack={setDraftBack}
                  />
                  <div className="px-card-edit-actions">
                    <Button
                      type="primary"
                      shape="round"
                      onClick={() => {
                        act(
                          invoke("study.save", {
                            planId: cardPlanId,
                            cardId: card.id,
                            front: draftFront,
                            back: draftBack,
                          }),
                          () => {
                            setEditing(false);
                            refresh();
                          },
                        );
                      }}
                      disabled={!draftFront.trim() || !draftBack.trim()}
                    >
                      {t("cards.save")}
                    </Button>
                    <Button shape="round" onClick={() => setEditing(false)}>
                      {t("cardBrowser.cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="px-card-face">
                  {face ? (
                    <>
                      {/* The focus lands here after a turn: the question with a cloze card's answer filled in, then the
                          back, so a screen reader reads both. */}
                      <div className="px-card-reveal" ref={answer} tabIndex={-1}>
                        <div className="px-card-asked">
                          <MarkdownView>{isCloze(card.front) ? clozeAnswer(card.front) : card.front}</MarkdownView>
                        </div>
                        <hr />
                        <div className="px-card-back">
                          <MarkdownView>{card.back}</MarkdownView>
                        </div>
                      </div>
                      <div className="px-card-links">
                        {card.sectionPath && card.passageId && card.sourceId ? (
                          <CitationChip
                            onClick={() =>
                              openSourceViewer({
                                passageId: card.passageId ?? undefined,
                                sourceId: card.sourceId ?? undefined,
                              })
                            }
                          >
                            {localizeSection(card.sectionPath, t, card.heading)}
                          </CitationChip>
                        ) : null}
                        <Button
                          type="text"
                          shape="round"
                          size="small"
                          icon={<MessageCircleQuestion size={16} strokeWidth={1.75} aria-hidden />}
                          onClick={() => void askTutor()}
                        >
                          {t("cards.askTutor")}
                        </Button>
                      </div>
                    </>
                  ) : (
                    <>
                      {card.sectionPath ? <p className="px-card-kicker">{localizeSection(card.sectionPath, t, card.heading)}</p> : null}
                      <div className="px-card-front">
                        <MarkdownView>{isCloze(card.front) ? clozeQuestion(card.front) : card.front}</MarkdownView>
                      </div>
                    </>
                  )}
                </div>
              )}
            </MenuItemArea>
            {editing ? null : showBack ? (
              <>
                <div className="px-cards-actions" role="group" aria-label={t("cards.rateLabel")}>
                  {RATINGS.map((rating, index) => (
                    <Button
                      key={rating}
                      className="px-rate"
                      data-rate={rating}
                      disabled={ratingPending}
                      aria-keyshortcuts={String(index + 1)}
                      onClick={() => void rate(rating)}
                    >
                      {t(`cards.${rating}`)}
                      <kbd aria-hidden>{index + 1}</kbd>
                    </Button>
                  ))}
                </div>
                <p className="px-cards-hint">{t("cards.rateHint")}</p>
              </>
            ) : (
              <>
                <div className="px-cards-flip">
                  <Button ref={flipButton} type="primary" size="large" aria-keyshortcuts="Space" onClick={turn}>
                    {t("cards.flip")}
                    <kbd aria-hidden>{t("cards.spaceKey")}</kbd>
                  </Button>
                </div>
                <p className="px-cards-hint">{t("cards.flipHint")}</p>
              </>
            )}
          </div>
        )}
        {/* What the last change did to the previous card, and the control that takes it back. The end of a session shows
            its own screen. */}
        {lastAction && !ended ? (
          <div className="px-cards-undo">
            <p className="small" role="status">
              {undoText}
            </p>
            <Button
              type="text"
              size="small"
              icon={<Undo2 size={14} strokeWidth={1.75} aria-hidden />}
              disabled={adding || ratingPending}
              aria-keyshortcuts="U"
              onClick={() => void undo()}
            >
              {t("cards.undoLast")}
            </Button>
          </div>
        ) : null}
        {(parked.data ?? []).map((item) => (
          <div key={item.id} className="px-cards-parked">
            <MarkdownView variant="body">
              {isCloze(item.front) ? clozeAnswer(item.front) : item.front}
            </MarkdownView>
            <Button
              shape="round"
              aria-label={t("cards.resumeCard", {
                front: plainText(
                  isCloze(item.front) ? clozeAnswer(item.front) : item.front,
                ),
              })}
              onClick={() => {
                act(
                  invoke("study.suspend", {
                    cardId: item.id,
                    suspended: false,
                  }),
                  () => refresh(),
                );
              }}
            >
              {t("cards.resume")}
            </Button>
          </div>
        ))}
        {reviewing && reviewQueue.data?.next === "questions" && !card && !ended ? (
          <Button
            type="primary"
            shape="round"
            onClick={() =>
              navigate(
                `/plans/${planId ?? ""}/review/questions?attempt=${encodeURIComponent(reviewQueue.data?.attemptId ?? "")}`,
              )
            }
          >
            {t("cards.reviewQuestions")}
          </Button>
        ) : null}
        {reviewing && reviewQueue.data?.next === "waiting" && !card && !ended ? (
          <Notice
            tone="info"
            action={{
              label: t("cards.reviewWaitingOpen"),
              onClick: () => navigate(`/plans/${planId ?? ""}/review`),
            }}
          >
            {t("cards.reviewWaiting", { count: reviewQueue.data.progress.questionsPending })}
          </Notice>
        ) : null}
      </section>
    </StudyLayout>
  );
}
