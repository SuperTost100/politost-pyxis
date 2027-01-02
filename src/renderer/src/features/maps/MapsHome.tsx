import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Input, Select } from "antd";
import { Search } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { MAP_INSTRUCTION_MAX, type MapAddress, type MapEntry } from "@shared/concept-map";
import { spokenText, titleText } from "@shared/spoken-math";
import { takeArrivalNote } from "../../app/arrival-note";
import { afterDialog, Dialog } from "../../components/Dialog";
import { EmptyArt } from "../../components/EmptyArt";
import { EmptyState } from "../../components/EmptyState";
import { LoadError } from "../../components/LoadError";
import { Notice } from "../../components/Notice";
import { SkeletonRows } from "../../components/Skeleton";
import { Tag } from "../../components/Tag";
import { invoke } from "../../lib/ipc";
import { useStillHere } from "../../lib/useStillHere";
import { MapThumb } from "./MapThumb";
import "./MapsHome.css";
import { planQuery, usePlans, useSubjects } from "../../lib/queries";
import { mapPath } from "./mapPath";
import { MenuButton, useItemMenu } from "../../components/ItemMenu";
import { forgetMaps, MapNameField, useMapActions } from "./MapActions";
import { focusAfterRemoval } from "./mapMenu";

/** What a link to a map deleted since hands over: Mappe says so. */
type Handover = { gone?: boolean };
/** What the map page leaves for Mappe after it deleted the map the student was looking at: its tile shrinks away here. */
type Removal = { shrinkMap?: string };
/** The scope a tile's map belongs to: a topic of an exam, a whole exam, or a whole subject. */
function addressOf(map: Pick<MapEntry, "subjectId" | "planId" | "topicId">): MapAddress {
  if (map.topicId) return { topicId: map.topicId, ...(map.planId ? { planId: map.planId } : {}) };
  return map.planId ? { planId: map.planId } : { subjectId: map.subjectId ?? "" };
}
/** An item removed shrinks in place, then the gap closes (docs/design-system/motion.md). */
const SHRINK_MS = 220;
const CLOSE_MS = 200;

/** The Maps section: every map, grouped by subject, with search and a way to start a new one. */
export function MapsHome() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  // An exam's page opens Maps at its subject (`?subject=<id>`), and with `new=1` at a new map of that subject.
  const [params, setParams] = useSearchParams();
  const stillHere = useStillHere();
  const atSubject = params.get("subject") ?? undefined;
  const [creating, setCreating] = useState(params.get("new") === "1");
  useEffect(() => {
    // Asked once: closing the dialog, or coming back to this page, does not open it again.
    if (params.has("new") && stillHere())
      setParams(
        (next) => {
          next.delete("new");
          return next;
        },
        { replace: true },
      );
  }, []);

  // The search waits for a pause in typing.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [text]);

  const maps = useQuery({
    queryKey: ["maps-all", query],
    queryFn: () => invoke("maps.all", query ? { query } : {}),
    placeholderData: keepPreviousData,
  });
  const plans = usePlans();
  const subjects = useSubjects();
  const client = useQueryClient();
  const location = useLocation();
  const arrival = location.state as Handover | null;
  // A link to a map deleted since lands here and says so, until the student goes on.
  const [goneNotice] = useState(() => arrival?.gone === true);
  // Tiles on their way out: shrinking, then out of the list while the list is read again.
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<string>();
  const [said, setSaid] = useState("");
  const page = useRef<HTMLDivElement>(null);
  // Where every tile was before one left, so the others glide into the gap rather than jump.
  const before = useRef<Map<string, DOMRect> | null>(null);
  const handed = useRef(false);
  // Read once, on the page's first effect: the note is gone after it is taken, and a second run of the effect finds it here.
  const note = useRef<Removal | null | undefined>(undefined);

  const tiles = () => [...(page.current?.querySelectorAll<HTMLElement>("[data-map-id]") ?? [])];
  /** Deletes a map and shrinks its tile away. `deleted`: the map page deleted it already, so only the tile goes. */
  async function removeMap(map: { id: string; title: string } & Pick<MapEntry, "subjectId" | "planId" | "topicId">, deleted = false) {
    setFailed(undefined);
    if (!deleted) {
      try {
        await invoke("maps.delete", { ...addressOf(map), mapId: map.id });
      } catch {
        setFailed(map.id);
        return;
      }
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const order = tiles().map((tile) => tile.dataset.mapId!);
    setLeaving((current) => new Set(current).add(map.id));
    setSaid(t("map.deleted", { title: titleText(map.title) }));
    window.setTimeout(() => {
      before.current = reduced ? null : new Map(tiles().map((tile) => [tile.dataset.mapId!, tile.getBoundingClientRect()]));
      setRemoved((current) => new Set(current).add(map.id));
      const next = focusAfterRemoval(order, map.id);
      // The confirmation's dialog can still be shrinking away, and the page behind it takes no focus until it has gone.
      requestAnimationFrame(() =>
        afterDialog(
          () => {
            const target = next
              ? page.current?.querySelector<HTMLElement>(`[data-map-id="${CSS.escape(next)}"] .px-maps-tile`)
              : page.current?.querySelector<HTMLElement>("button:not([disabled]), a[href], input");
            target?.focus({ preventScroll: true });
          },
          () => Boolean(page.current?.isConnected),
        ),
      );
      void forgetMaps(client);
    }, SHRINK_MS);
  }
  // The others move from where they were into the gap.
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was) return;
    for (const tile of tiles()) {
      const from = was.get(tile.dataset.mapId!);
      const to = tile.getBoundingClientRect();
      if (!from || (from.left === to.left && from.top === to.top)) continue;
      tile.animate([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: "none" }], {
        duration: CLOSE_MS,
        easing: "cubic-bezier(0.77, 0, 0.175, 1)",
      });
    }
  }, [removed]);

  const data = maps.data?.filter((map) => !removed.has(map.id));
  // The map page hands over the map it deleted, once its tile is on screen.
  useEffect(() => {
    if (note.current === undefined) note.current = takeArrivalNote<Removal>("/maps") ?? null;
    const asked = note.current?.shrinkMap;
    // A replacement lands on the router's current entry: once the student is leaving, it would stop that move. The
    // handoff stays in this entry's state, so coming back to it carries on.
    if (arrival?.gone && !asked && !handed.current) {
      if (!stillHere()) return;
      // The notice is in the page; a reload or Back does not show it again.
      handed.current = true;
      navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
    }
    if (!asked || handed.current || !data || !stillHere()) return;
    handed.current = true;
    // The map is gone already; its tile shrinks only if the list still shows it, and the list is read again meanwhile.
    const shown = data.find((map) => map.id === asked);
    if (shown) void removeMap(shown, true);
  }, [data]);
  const dialog = (
    <NewMapDialog
      open={creating}
      initialSubject={atSubject}
      subjects={subjects.data ?? []}
      plans={plans.data ?? []}
      onClose={() => setCreating(false)}
    />
  );
  const newMap = (
    <Button type="primary" shape="round" onClick={() => setCreating(true)}>
      {t("maps.new")}
    </Button>
  );

  // The subject asked for comes into view with its heading focused, once its maps are on the page.
  const shownSubject = useRef<string | null>(null);
  useEffect(() => {
    if (!atSubject || !data || shownSubject.current === atSubject) return;
    const heading = document.getElementById(`px-maps-${atSubject}`);
    if (!heading) return;
    shownSubject.current = atSubject;
    heading.scrollIntoView({ block: "start" });
    heading.focus({ preventScroll: true });
  }, [atSubject, data]);

  let body;
  // Without the subjects the empty state and the new-map dialog would be wrong, so their failure shows like the maps'.
  if ((maps.isError && !data) || (subjects.isError && !subjects.data))
    body = (
      <Notice
        tone="danger"
        action={{
          label: t("maps.retry"),
          onClick: () => void Promise.all([maps.refetch(), subjects.refetch()]),
        }}
      >
        {t("maps.loadFailed")}
      </Notice>
    );
  // A skeleton until the lists arrive, so the empty state never flashes first.
  else if (!data || subjects.isPending) body = <SkeletonRows label={t("components.loading")} />;
  else if (data.length === 0 && !query)
    body =
      (subjects.data?.length ?? 0) > 0 ? (
        <EmptyState centred art={<EmptyArt kind="maps" />} body={t("maps.emptyBody")} action={newMap} />
      ) : (
        // A map needs a subject's material, so without any subject the one action is to link where it lives.
        <EmptyState
          centred
          art={<EmptyArt kind="maps" />}
          body={t("maps.emptyNoSubjects")}
          action={
            <Button
              type="primary"
              shape="round"
              onClick={() => navigate("/onboarding?again=1&step=material&from=maps")}
            >
              {t("maps.linkFolder")}
            </Button>
          }
        />
      );
  else
    body = (
      <>
        <div className="px-maps-toolbar">
          <Input
            aria-label={t("maps.search")}
            prefix={<Search size={16} strokeWidth={1.75} aria-hidden />}
            placeholder={t("maps.searchPlaceholder")}
            allowClear
            maxLength={200}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {newMap}
        </div>
        <p className="small px-maps-summary" role="status">
          {data.length === 0
            ? t("maps.noMatch")
            : t("maps.count", { count: data.length })}
        </p>
        {groups(data).map((group) => (
          <section
            key={group.subjectId ?? "none"}
            className="px-maps-subject"
            aria-labelledby={`px-maps-${group.subjectId ?? "none"}`}
          >
            <header>
              <h2
                className="title-3"
                id={`px-maps-${group.subjectId ?? "none"}`}
                tabIndex={-1}
              >
                {group.subjectName ?? t("maps.noSubject")}
              </h2>
              <span className="small">
                {t("maps.count", { count: group.maps.length })}
              </span>
            </header>
            <ul className="px-maps-grid">
              {group.maps.map((map) => (
                <li
                  key={`${map.subjectId}-${map.planId}-${map.topicId}-${map.id}`}
                  data-map-id={map.id}
                  className={leaving.has(map.id) ? "is-leaving" : undefined}
                >
                  <MapCard
                    map={map}
                    failed={failed === map.id}
                    onDelete={() => removeMap(map)}
                    onRenamed={(title) => setSaid(t("map.renamed", { title: titleText(title) }))}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </>
    );

  return (
    <div className="px-maps" ref={page}>
      <h1 className="title-1">{t("maps.title")}</h1>
      {goneNotice ? <Notice tone="info">{t("map.gone")}</Notice> : null}
      <p className="visually-hidden" aria-live="polite">
        {said}
      </p>
      {body}
      {dialog}
    </div>
  );
}

/** The list arrives in subject order, so a new group starts wherever the subject changes. */
function groups(maps: MapEntry[]) {
  const result: Array<{
    subjectId: string | null;
    subjectName: string | null;
    maps: MapEntry[];
  }> = [];
  for (const map of maps) {
    let group = result.at(-1);
    if (!group || group.subjectId !== map.subjectId) {
      group = {
        subjectId: map.subjectId,
        subjectName: map.subjectName,
        maps: [],
      };
      result.push(group);
    }
    group.maps.push(map);
  }
  return result;
}

/**
 * A map's tile: a small drawing of the map, its title and where it belongs. The whole tile opens the map. Its dots, on
 * the drawing's corner on hover and focus, and a right-click anywhere on it open the same menu; the tile keeps its hover
 * look while the menu is open. Rinomina edits the title in place.
 */
function MapCard({
  map,
  failed,
  onDelete,
  onRenamed,
}: {
  map: MapEntry;
  failed: boolean;
  onDelete: () => Promise<void>;
  onRenamed: (title: string) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const [dotsOpen, setDotsOpen] = useState(false);
  const link = useRef<HTMLAnchorElement>(null);
  // After a rename the tile takes the focus back, once it is a link again.
  const [linkFocus, setLinkFocus] = useState(false);
  useEffect(() => {
    if (!linkFocus || renaming) return;
    setLinkFocus(false);
    link.current?.focus({ preventScroll: true });
  }, [linkFocus, renaming]);
  const address = addressOf(map);
  // A title and a request are shown as plain lines, so their formulas are written as signs. Renaming edits them as stored.
  const title = titleText(map.title);
  const instruction = map.instruction ? spokenText(map.instruction, true) : "";
  const actions = useMapActions({
    address,
    mapId: map.id,
    title: map.title,
    state: { tile: true },
    onOpen: () => navigate(mapPath(map)),
    onRename: () => setRenaming(true),
    onDelete,
  });
  const menu = useItemMenu({ menu: actions.menu, region: t("map.more"), disabled: renaming });
  const caption = (
    <div className="px-maps-cap">
      {renaming ? (
        <MapNameField
          className="px-maps-name"
          address={address}
          mapId={map.id}
          value={map.title}
          onDone={(saved) => {
            setRenaming(false);
            setLinkFocus(true);
            if (saved) onRenamed(saved);
          }}
        />
      ) : (
        <h3 className="px-maps-card-title" title={title}>
          {title}
        </h3>
      )}
      {instruction ? (
        // Maps of one topic share a title, so what the student asked for tells them apart. One line, the rest on hover.
        <p className="px-maps-card-ask" title={instruction}>
          {t("maps.asked", { text: instruction })}
        </p>
      ) : null}
      <p className="px-maps-card-origin">
        {map.planTitle ? `${map.planTitle} · ${map.topicTitle ?? t("maps.wholeExam")}` : t("maps.wholeSubject")}
      </p>
      <p className="px-maps-card-meta">
        {t("maps.concepts", { count: map.nodeCount })}
        {map.grounding === "general" ? <Tag tone="general">{t("maps.general")}</Tag> : null}
      </p>
    </div>
  );
  const thumb = (
    <span className="px-maps-thumb">
      <MapThumb shape={map.shape} />
    </span>
  );
  return (
    <div className={`px-maps-tilew${dotsOpen || menu.open ? " is-ctx" : ""}`} {...menu.bind}>
      {renaming ? (
        // A field can't sit inside a link, so the tile stops being one while its name is edited.
        <div className="px-maps-tile is-renaming">
          {thumb}
          {caption}
        </div>
      ) : (
        <Link className="px-maps-tile" to={mapPath(map)} ref={link}>
          {thumb}
          {caption}
        </Link>
      )}
      {renaming ? null : (
        <MenuButton
          className="px-maps-dots"
          size="sm"
          menu={actions.menu}
          label={t("maps.actionsFor", { title })}
         
          onOpenChange={setDotsOpen}
        />
      )}
      {menu.popup}
      {failed ? (
        <p className="small px-maps-failed" role="alert">
          {t("map.deleteFailed")}
        </p>
      ) : null}
    </div>
  );
}

/** The topic select's value for the whole subject, which no topic ID can be. */
const WHOLE = "";

/**
 * Picks the subject a new map belongs to and, when its exams have topics, one of them (the default is the whole
 * subject), and lets the student say how they want the map. Confirming opens the map page, which builds the map at once.
 * A subject or topic that has a map already opens that map, unless the student said how they want this one: that asks
 * for a new map.
 */
function NewMapDialog(props: {
  open: boolean;
  /** The subject chosen when the dialog opens, such as the exam's subject it was opened for. */
  initialSubject?: string;
  subjects: Array<{ id: string; name: string }>;
  plans: Array<{ id: string; title: string; subject: string | null; archived: boolean }>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [subjectId, setSubjectId] = useState<string | undefined>(props.open ? props.initialSubject : undefined);
  const [topicId, setTopicId] = useState<string>();
  const [instruction, setInstruction] = useState("");
  const subject = props.subjects.find((item) => item.id === subjectId);
  // The subject's exams, matched by name as the exam list names them; subject names are unique regardless of case.
  const exams = subject
    ? props.plans.filter(
        (plan) => !plan.archived && plan.subject?.toLocaleLowerCase() === subject.name.toLocaleLowerCase(),
      )
    : [];
  const read = useQueries({
    queries: exams.map((plan) => ({ ...planQuery(plan.id), enabled: props.open })),
  });
  // How many maps each topic and subject holds already, so the student sees what is mapped.
  const existing = useQuery({
    queryKey: ["maps-all", ""],
    enabled: props.open,
    queryFn: () => invoke("maps.all", {}),
  });
  useEffect(() => {
    if (!props.open) {
      setSubjectId(undefined);
      setTopicId(undefined);
      setInstruction("");
    } else if (props.initialSubject) setSubjectId(props.initialSubject);
  }, [props.open]);

  // Topics by id; a whole subject's maps by the subject's id. An exam's own maps are offered by neither.
  const counts = new Map<string, number>();
  for (const map of existing.data ?? []) {
    const key = map.topicId ?? (map.planId ? null : map.subjectId);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const label = (title: string, key: string) =>
    counts.get(key) ? t("maps.topicMaps", { topic: title, count: counts.get(key) }) : title;
  const topicGroups = exams.flatMap((plan, index) => {
    const topics = read[index]?.data?.topics ?? [];
    return topics.length
      ? [
          {
            label: plan.title,
            options: topics.map((topic) => ({ value: topic.id, label: label(topic.title, topic.id) })),
          },
        ]
      : [];
  });
  // The topic select is there only for a subject whose exams have topics, and folds out of the subject select when
  // they are known. It stays mounted, so that it folds back in too; it keeps its last options while it does.
  // An exam whose read failed has no topics here, so the subject is not taken for one without topics, or its list for
  // complete, until the read works.
  const topicsFailed = Boolean(subjectId) && read.some((query) => query.isError);
  const hasTopics =
    Boolean(subjectId) && !topicsFailed && !read.some((query) => query.isPending) && topicGroups.length > 0;
  const shownGroups = useRef(topicGroups);
  if (hasTopics) shownGroups.current = topicGroups;
  const wholeLabel = subjectId ? label(t("maps.wholeSubject"), subjectId) : t("maps.wholeSubject");
  const asked = instruction.trim();
  // A subject or topic that is mapped already opens its map, unless the student asks for a different one.
  const opens = Boolean(subjectId && counts.get(topicId ?? subjectId) && !asked);

  return (
    <Dialog
      open={props.open}
      width="md"
      title={t("maps.new")}
      onClose={props.onClose}
      actions={[
        {
          label: t(opens ? "maps.openExisting" : "maps.create"),
          disabled: !subjectId || topicsFailed,
          onClick: () => {
            if (!subjectId) return;
            props.onClose();
            // The page checks again before it builds.
            navigate(mapPath({ subjectId, topicId }), {
              state: opens ? null : { build: true, instruction: asked },
            });
          },
        },
      ]}
    >
      <div className="px-maps-new-fields">
        <div className="px-maps-new-block px-form-field">
          <label className="label" htmlFor="new-map-subject">
            {t("maps.subject")}
          </label>
          <Select
            id="new-map-subject"
            placeholder={t("maps.pickSubject")}
            value={subjectId}
            onChange={(value) => {
              setSubjectId(value);
              setTopicId(undefined);
            }}
            options={props.subjects.map((item) => ({
              value: item.id,
              label: label(item.name, item.id),
            }))}
          />
        </div>
        {topicsFailed ? (
          <LoadError
            onRetry={() => {
              for (const query of read) if (query.isError) void query.refetch();
            }}
          >
            {t("maps.topicsFailed", { subject: subject?.name ?? "" })}
          </LoadError>
        ) : null}
        <div className="px-maps-coll" data-shut={!hasTopics || undefined} inert={!hasTopics}>
          <div>
            <div className="px-maps-new-block px-form-field">
              <label className="label" htmlFor="new-map-topic">
                {t("maps.topic")}
              </label>
              <Select
                id="new-map-topic"
                value={topicId ?? WHOLE}
                onChange={(value) => setTopicId(value || undefined)}
                options={[{ value: WHOLE, label: wholeLabel }, ...shownGroups.current]}
              />
            </div>
          </div>
        </div>
        <div className="px-maps-new-block px-form-field">
          <label className="label" htmlFor="new-map-instruction">
            {t("maps.instruction")} <span className="px-maps-optional">{t("maps.optional")}</span>
          </label>
          <Input.TextArea
            id="new-map-instruction"
            value={instruction}
            maxLength={MAP_INSTRUCTION_MAX}
            autoSize={{ minRows: 2, maxRows: 6 }}
            placeholder={t("maps.instructionPlaceholder")}
            onChange={(event) => setInstruction(event.target.value)}
          />
          {opens ? <p className="meta ink-muted">{t("maps.openExistingHint")}</p> : null}
        </div>
      </div>
    </Dialog>
  );
}
