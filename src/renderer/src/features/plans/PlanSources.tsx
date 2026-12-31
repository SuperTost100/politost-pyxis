import { Button } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { usePlace } from "../../app/usePlace";
import { BackControl } from "../../components/BackControl";
import { Reveal } from "../../components/Controls";
import { useConfirm } from "../../components/Dialog";
import { ErrorState } from "../../components/ErrorState";
import { Notice } from "../../components/Notice";
import { SkeletonRows } from "../../components/Skeleton";
import { SourceDetails } from "../../components/SourceDetails";
import { closeSourceViewer, markSourceViewer, openSourceViewer, refreshSourceViewer } from "../../components/SourceViewer";
import { LibraryNote, type LibraryNoteKind } from "../../components/LibraryNote";
import { SourceRow } from "../../components/SourceRow";
import { errorDetails } from "../../lib/errorDetails";
import { invoke } from "../../lib/ipc";
import { sourcesQuery, usePlan } from "../../lib/queries";
import { removeHelp } from "../../lib/sharedFile";
import { useAddSharedFile } from "../../lib/useAddSharedFile";
import { messageKeyOf, useExamLibrary } from "../../lib/useExamLibrary";
import { useSourceNames } from "../../lib/sourceNames";
import { refreshPlan } from "../../lib/refreshPlan";
import { AttachSourcesDialog } from "./AttachSourcesDialog";
import { PastPapers } from "./PastPapers";
import { RebuildDialog } from "./RebuildDialog";
import "../../components/BookReaderBar.css";
import "./ExamPage.css";

type PlanSource = NonNullable<ReturnType<typeof usePlan>["data"]>["sources"][number];
/** What putting a file into the Library just did, said on its row, or in the reader when it was done there. */
type Said = { id: string; kind: LibraryNoteKind; subject: string | null; where: "row" | "reader" };

/**
 * All of an exam's material, reached from Materiale on its page: the sources with their details, adding and removing
 * them, rebuilding the topics after a change, and the past exam papers.
 */
export function PlanSources({ planId }: { planId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const client = useQueryClient();
  const plan = usePlan(planId);
  const back = usePlace({ parent: plan.data ? { name: { text: plan.data.title } } : undefined });
  // The rows show each file's size, which the library holds.
  const library = useQuery(sourcesQuery);
  const names = useSourceNames({ also: plan.data?.sources });
  const [pickerOpen, setPickerOpen] = useState(false);
  const [detailSourceId, setDetailSourceId] = useState<string | null>(null);
  const [rebuildOpen, setRebuildOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  // The Library's work under way, which a removal waits for. It gives what its file is now, when that was merged.
  const libraryWork = useRef<Promise<{ from: string; to: string } | null>>(null);
  const confirm = useConfirm();
  const refresh = () => refreshPlan(client, planId);
  const examLibrary = useExamLibrary(planId);
  const addSharedFile = useAddSharedFile();
  const [wrongFile, setWrongFile] = useState<string | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  // The row that takes the place of one just merged with the Library's copy, for the focus the old one had.
  const mergedInto = useRef<string | null>(null);
  // The reader asks for its menu and its bar each time it draws them, long after the render that opened it.
  const reader = useRef<{
    sources: PlanSource[];
    items: (source: PlanSource) => ReturnType<typeof itemsOf>;
    choose: (source: PlanSource, key: string, where: Said["where"], addInReader?: () => void) => void;
    bar: (sourceId: string) => ReactNode;
  }>(null!);
  useEffect(() => refreshSourceViewer(), [plan.data, said]);
  useEffect(() => {
    const id = mergedInto.current;
    const row = id && document.querySelector<HTMLElement>(`.px-source-row[data-source-id="${CSS.escape(id)}"] [aria-haspopup="menu"]`);
    if (!row) return;
    mergedInto.current = null;
    if (!document.activeElement || document.activeElement === document.body) row.focus({ preventScroll: true });
  }, [plan.data]);
  async function addFile(id: string) {
    setError("");
    const result = await addSharedFile(id);
    if (result.outcome === "cancelled") return;
    setWrongFile(result.outcome === "wrong" ? id : null);
    if (result.outcome === "failed") setError(t(result.messageKey));
  }
  /** Puts a file into the Library, or takes it out again to undo that. */
  function setInLibrary(id: string, inside: boolean, where: Said["where"]) {
    if (!busyRef.current) libraryWork.current = moveInLibrary(id, inside, where);
  }
  async function moveInLibrary(id: string, inside: boolean, where: Said["where"]) {
    // The menu's button stays on: it has the focus.
    busyRef.current = true;
    setError("");
    const sameReader = markSourceViewer();
    try {
      if (inside) {
        const added = await examLibrary.add(id);
        if (added.already) mergedInto.current = added.sourceId;
        setSaid({ id: added.sourceId, kind: added.already ? "already" : "added", subject: added.subject, where });
        await examLibrary.refresh();
        // The exam's own copy is gone, and the reader that showed it goes on with the Library's.
        if (added.already && where === "reader" && sameReader()) openReader(added.sourceId);
        return { from: id, to: added.sourceId };
      } else {
        await examLibrary.take(id);
        setSaid((now) => (now?.id === id ? { ...now, kind: "undone" } : now));
        await examLibrary.refresh();
      }
    } catch (failure) {
      setError(t(messageKeyOf(failure)));
    } finally {
      busyRef.current = false;
    }
    return null;
  }
  const note = (id: string, where: Said["where"]) =>
    said?.id === id && said.where === where ? (
      <LibraryNote
        kind={said.kind}
        subject={said.subject}
        onSwitch={() => setInLibrary(id, said.kind === "undone", where)}
        onDone={() => setSaid((now) => (now === said ? null : now))}
      />
    ) : null;
  /** The three dots, a right-click on the row and the reader's menu hold the same actions. */
  const itemsOf = (source: PlanSource) => {
    const missing = source.shared?.state === "missing";
    return [
      ...(missing ? [{ key: "file", label: t("sources.sharedFile.add") }] : []),
      { key: "details", label: t("sources.details") },
      ...(source.library || missing ? [] : [{ key: "library", label: t("sources.sharedFile.toLibrary") }]),
      { type: "divider" as const },
      { key: "remove", label: t("planOverview.removeSource"), danger: true },
    ];
  };
  const askRemove = (source: PlanSource) =>
    void confirm({
      title: t("planOverview.removeSourceTitle", { title: names.name(source) }),
      body: t(removeHelp(source)),
      // The file isn't deleted, so the button keeps its own verb.
      confirm: t("planOverview.removeSource"),
      // The dialog stays, busy, until the source is out; a failure is said above the list.
      run: async () => {
        const moved = await libraryWork.current;
        await action(async () => {
          await invoke("plans.removeSource", { planId, sourceId: moved?.from === source.id ? moved.to : source.id });
          await refresh();
        });
      },
    });
  function choose(source: PlanSource, key: string, where: Said["where"], addInReader?: () => void) {
    if (key === "remove") return askRemove(source);
    // Asked from the reader, the reader takes the file, so what is wrong with it is said there.
    if (key === "file") return addInReader ? addInReader() : void addFile(source.id);
    if (key === "library") return setInLibrary(source.id, true, where);
    if (where === "reader") closeSourceViewer();
    setDetailSourceId(source.id);
  }
  reader.current = {
    sources: plan.data?.sources ?? [],
    items: itemsOf,
    choose,
    bar: (id) => {
      const words = note(id, "reader");
      return (
        <div role="status">
          {words ? (
            <Reveal>
              <div className="px-book-bar is-in">
                <p className="px-book-bar-text">
                  <span>{words}</span>
                </p>
              </div>
            </Reveal>
          ) : null}
        </div>
      );
    },
  };
  // The file opens at its first page; its details are an item of the panel's menu.
  function openReader(sourceId: string) {
    const shown = () => reader.current.sources.find((source) => source.id === sourceId);
    openSourceViewer(
      { sourceId },
      {
        menu: () => {
          const source = shown();
          if (!source) return null;
          return { items: reader.current.items(source), onSelect: (key, addFile) => reader.current.choose(source, key, "reader", addFile) };
        },
        bar: () => reader.current.bar(sourceId),
      },
    );
  }
  async function action(run: () => Promise<unknown>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await run();
    } catch {
      setError(t("planOverview.failed"));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  if (plan.isError || (plan.isSuccess && !plan.data)) {
    const toExams = {
      label: t("nav.toExams"),
      onClick: () => navigate("/exams"),
    };
    return plan.isError ? (
      <ErrorState
        action={{
          label: t("components.notice.retry"),
          onClick: () => void plan.refetch(),
        }}
        secondary={toExams}
        details={errorDetails(plan.error)}
      >
        {t("planOverview.unavailable")}
      </ErrorState>
    ) : (
      <ErrorState action={toExams}>{t("planOverview.gone")}</ErrorState>
    );
  }
  return (
    <div className="px-exam-sub">
      <BackControl target={back} variant="page" />
      <h1 className="title-1">{t("examPage.material")}</h1>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {plan.isPending ? (
        <SkeletonRows label={t("components.loading")} />
      ) : (
        <section className="px-plan-sources">
          {plan.data?.needsRebuild && (
            <Notice
              tone="info"
              action={{
                label: t("plans.rebuild"),
                onClick: () => setRebuildOpen(true),
              }}
            >
              {t("planOverview.rebuildSuggested")}
            </Notice>
          )}
          {plan.data?.sources.length ? (
            <ul className="px-list-surface" aria-label={t("plans.tabSources")}>
              {plan.data.sources.map((source) => (
                <SourceRow
                  key={source.id}
                  source={{
                    ...source,
                    beyondType: names.beyondType(source.id),
                    bytes: library.data?.find((item) => item.id === source.id)?.bytes,
                  }}
                  selected={source.id === detailSourceId}
                  onOpen={() => openReader(source.id)}
                  said={note(source.id, "row")}
                  notes={
                    wrongFile === source.id && source.shared?.state === "missing" ? (
                      <Reveal className="px-source-row-warning small">
                        <span role="alert">{t("sources.sharedFile.wrongFile")}</span>{" "}
                        <button type="button" className="px-source-link" onClick={() => void addFile(source.id)}>
                          {t("sources.sharedFile.addAnother")}
                        </button>
                      </Reveal>
                    ) : null
                  }
                  actions={{ disabled: busy, items: itemsOf(source), onSelect: (key) => choose(source, key, "row") }}
                />
              ))}
            </ul>
          ) : plan.data ? (
            <p className="body ink-muted">{t("planOverview.noSources")}</p>
          ) : null}
          <Button shape="round" onClick={() => setPickerOpen(true)}>
            {t("planOverview.addSources")}
          </Button>
          <PastPapers planId={planId} />
          <SourceDetails
            sourceId={detailSourceId}
            known={plan.data?.sources.find(
              (source) => source.id === detailSourceId,
            )}
            planId={planId}
            onClose={() => setDetailSourceId(null)}
            onOpen={setDetailSourceId}
          />
        </section>
      )}
      <RebuildDialog
        planId={planId}
        sourceIds={plan.data?.sources.map((source) => source.id) ?? []}
        open={rebuildOpen}
        onClose={() => setRebuildOpen(false)}
        onDone={async () => {
          await refresh();
        }}
      />
      <AttachSourcesDialog
        planId={planId}
        attached={plan.data?.sources.flatMap((source) => [source.id, ...(source.twinId ? [source.twinId] : [])]) ?? []}
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
}
