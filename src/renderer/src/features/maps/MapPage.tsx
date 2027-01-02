import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Input, Select, type MenuProps } from "antd";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, GraduationCap, Library } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Link as RouterLink,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import {
  ReactFlow,
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  Position,
  getBezierPath,
  useInternalNode,
  useViewport,
  type BuiltInEdge,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
  type NodeChangeset,
  type Viewport,
} from "@xyflow/react";
import { BackControl } from "../../components/BackControl";
import { Dialog } from "../../components/Dialog";
import { isEngineMissing, useEngineError } from "../../lib/engineError";
import { jobErrorEngine, jobErrorKey } from "../jobs/jobErrors";
import { noteForArrival } from "../../app/arrival-note";
import { forgetPlaces } from "../../app/history";
import { pageOf } from "../../app/trail";
import { usePlace } from "../../app/usePlace";
import { Button } from "../../components/Button";
import { Notice } from "../../components/Notice";
import { IconButton } from "../../components/IconButton";
import { Icon } from "../../components/Icon";
import { MenuButton, menuTakesEscape, useItemMenu } from "../../components/ItemMenu";
import { Segmented } from "../../components/Controls";
import { LoadError } from "../../components/LoadError";
import { Working } from "../../components/Working";
import { MarkdownView } from "../../components/MarkdownView";
import { openMakeCards } from "../../components/MakeCardsDialog";
import { MathText } from "../../components/math/MathText";
import { invoke } from "../../lib/ipc";
import { useStillHere } from "../../lib/useStillHere";
import { claimOnce, wasClaimed } from "../../lib/claimOnce";
import { saveErrorKey } from "../../lib/saveError";
import { safeFileName } from "@shared/file-name";
import { spokenText, titleText, withoutMarks } from "@shared/spoken-math";
import { MAP_INSTRUCTION_MAX, mapColors as fills, type MapAddress, type MapOp } from "@shared/concept-map";
import "@xyflow/react/dist/style.css";
import {
  CANVAS_MIN_ZOOM,
  COLUMN_INDENT,
  FOLD_OUT,
  LEVELS_LINE,
  MIN_READ_ZOOM,
  NODE_MIN_HEIGHT,
  NODE_WIDTH,
  REVEAL_MARGIN,
  TOOLS_STRIP,
  arrange,
  around,
  besideEachOther,
  columnLink,
  fitViewport,
  sideLink,
  foldBelow,
  layForm,
  levelsOf,
  levelsToMeasure,
  limitsOf,
  openingOf,
  outward,
  parentIds,
  placeMap,
  radialLink,
  revealViewport,
  smoothPath,
  startViewport,
  wholeViewport,
  type Arrangement,
  type MapForm,
  type MapPlacing,
} from "./mapLayout";
import { OutOfView } from "./OutOfView";
import { describeChange } from "./mapChange";
import { MapNameField, useMapActions } from "./MapActions";
import { requestName } from "./mapMenu";
import { useNodeSources, type NodeSource } from "./nodeSources";
import { useSourceView } from "../../components/SourceViewer";
import "./MapPage.css";

type FlowNode = Node<
  {
    label: string;
    /** A fill the student picked, as a token name or a hex colour; none keeps the plain node. */
    color?: string;
    /** 0 for the root, 1 for its branches, 2 for anything deeper. */
    level: 0 | 1 | 2;
    folded: boolean;
    hidden: number;
    hasChildren: boolean;
    toggle: (id: string) => void;
    /** Sliding back into the node that was folded, on its way out. */
    leaving?: boolean;
    /**
     * In the radial layout, where the node's links leave it, as shares of its width and height, and their direction:
     * the fold button sits there, as it sits on the right edge in the tree.
     */
    out?: { x: number; y: number; dx: number; dy: number };
    /** In a tree turned into a column the branch opens under its node. */
    column?: boolean;
    /** How wide the concept may get, where the map's form gives it a limit of its own (see `limitsOf`). */
    limit?: number;
  },
  "concept"
>;
/** How long a fold or an unfold moves the map. */
const MOTION_MS = 300;
/** How long the window's size has to hold still before the map is fitted to it. */
const RESIZE_REST_MS = 150;
type FlowEdge = Edge<{ label?: string; active: boolean; clear?: number }, "cross">;
type RadialFlowEdge = Edge<{ root: string; band: [number, number] }, "radial">;
type ColumnFlowEdge = Edge<Record<string, never>, "column">;
type Size = { width: number; height: number };
function ConceptNode({ id, data }: NodeProps<FlowNode>) {
  const { t } = useTranslation();
  // The chevron points away from the node to unfold and back at it to fold: right and left in the tree, down and up in a
  // column, along the direction its links leave in the radial layout.
  const out = data.out ?? (data.column ? { dx: 0, dy: 1 } : { dx: 1, dy: 0 });
  const [away, back] =
    Math.abs(out.dx) >= Math.abs(out.dy)
      ? out.dx >= 0
        ? [ChevronRight, ChevronLeft]
        : [ChevronLeft, ChevronRight]
      : out.dy >= 0
        ? [ChevronDown, ChevronUp]
        : [ChevronUp, ChevronDown];
  const Chevron = data.folded ? away : back;
  return (
    <div
      className={`px-concept-node is-level-${data.level}`}
      style={
        {
          ...(data.color
            ? { "--node-fill": data.color.startsWith("#") ? data.color : `var(--${data.color})` }
            : {}),
          ...(data.limit ? { maxWidth: data.limit } : {}),
        } as CSSProperties
      }
    >
      <Handle id="in-l" type="target" position={Position.Left} />
      <Handle id="in-r" type="target" position={Position.Right} />
      <MarkdownView variant="body">{data.label}</MarkdownView>
      <Handle id="out-r" type="source" position={Position.Right} />
      <Handle id="out-l" type="source" position={Position.Left} />
      {data.hasChildren && (
        <button
          type="button"
          className={`px-concept-fold nodrag nopan${data.out ? " is-radial" : ""}`}
          style={
            data.out
              ? {
                  left: `${data.out.x * 100}%`,
                  top: `${data.out.y * 100}%`,
                  transform: `translate(-50%, -50%) translate(${data.out.dx * FOLD_OUT}px, ${data.out.dy * FOLD_OUT}px)`,
                }
              : undefined
          }
          aria-expanded={!data.folded}
          aria-label={
            data.folded
              ? t("map.expand", { count: data.hidden })
              : t("map.collapse")
          }
          onClick={(event) => {
            event.stopPropagation();
            data.toggle(id);
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <Chevron size={14} aria-hidden />
          {data.folded && <span>{data.hidden}</span>}
        </button>
      )}
    </div>
  );
}
// A relation outside the hierarchy: quiet and dashed, its label only on hover or when an end is selected.
function CrossEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  style,
}: EdgeProps<FlowEdge>) {
  const [hover, setHover] = useState(false);
  const [path, labelX, labelY] =
    sourcePosition === targetPosition
      ? sideLink({ x: sourceX, y: sourceY }, { x: targetX, y: targetY }, data?.clear)
      : getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const lit = hover || Boolean(data?.active);
  return (
    <g
      className={`px-cross-edge${lit ? " is-lit" : ""}`}
      style={style?.opacity === undefined ? undefined : { opacity: style.opacity }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <BaseEdge path={path} interactionWidth={20} />
      {data?.label && lit && (
        <EdgeLabelRenderer>
          <div
            className="px-cross-label nodrag nopan"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              // The label sits outside the edge's group, so it fades with the connector here.
              opacity: style?.opacity,
            }}
          >
            {titleText(data.label)}
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}
// A link of the hierarchy in the radial layout: out of the parent away from the root, a turn in the free band between
// the two rings, then into the child's near side (see `radialLink`). It reads where the boxes are drawn now, so it
// follows them while the map moves.
function RadialEdge({ source, target, data, style }: EdgeProps<RadialFlowEdge>) {
  const from = useInternalNode<FlowNode>(source);
  const to = useInternalNode<FlowNode>(target);
  const root = useInternalNode<FlowNode>(data?.root ?? source);
  if (!from || !to || !root || !data) return null;
  const box = (node: typeof from) => ({
    ...node.internals.positionAbsolute,
    width: node.measured.width ?? NODE_WIDTH,
    height: node.measured.height ?? NODE_MIN_HEIGHT,
  });
  const middle = box(root);
  const centre = { x: middle.x + middle.width / 2, y: middle.y + middle.height / 2 };
  return (
    <g className="px-tree-edge" style={style?.opacity === undefined ? undefined : { opacity: style.opacity }}>
      <BaseEdge path={smoothPath(radialLink(box(from), box(to), centre, data.band))} />
    </g>
  );
}
// A link of the hierarchy in a tree turned into a column (see `columnLink`), which follows the boxes as the radial one does.
function ColumnEdge({ source, target, style }: EdgeProps<ColumnFlowEdge>) {
  const from = useInternalNode<FlowNode>(source);
  const to = useInternalNode<FlowNode>(target);
  if (!from || !to) return null;
  const box = (node: typeof from) => ({
    ...node.internals.positionAbsolute,
    width: node.measured.width ?? NODE_WIDTH,
    height: node.measured.height ?? NODE_MIN_HEIGHT,
  });
  return (
    <g className="px-tree-edge" style={style?.opacity === undefined ? undefined : { opacity: style.opacity }}>
      <BaseEdge path={columnLink(box(from), box(to))} />
    </g>
  );
}
const nodeTypes = { concept: ConceptNode };
/**
 * The line in the canvas's corner. While branches are closed it says how many levels show and offers "Apri tutto"; once
 * the student has opened everything (`whole`), how small that makes the map, and the way back to the readable view. One
 * button does both, so it keeps the focus. It is drawn inside the flow, where it can read the zoom.
 */
function LevelsLine({
  levels,
  concepts,
  whole,
  onOpenAll,
  onBack,
}: {
  levels: { shown: number; total: number };
  concepts: number;
  whole: boolean;
  onOpenAll: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const { zoom } = useViewport();
  const count = t("map.concepts", { count: concepts });
  return (
    <div className="px-map-levels">
      <span>
        {whole
          ? t("map.conceptsAt", { concepts: count, zoom: Math.round(zoom * 100) })
          : `${t("map.levels", { count: levels.shown, total: levels.total })} · ${count}`}
      </span>
      <button type="button" onClick={whole ? onBack : onOpenAll}>
        {t(whole ? "map.readable" : "map.openAll")}
      </button>
    </div>
  );
}
/** The window's session storage, or nothing where the browser refuses it. */
function sessionOf(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}
const edgeTypes = { cross: CrossEdge, radial: RadialEdge, column: ColumnEdge };
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const sameSizes = (a: ReadonlyMap<string, Size>, b: ReadonlyMap<string, Size>) =>
  [...b].every(([id, size]) => a.get(id)?.width === size.width && a.get(id)?.height === size.height);

export function MapPage() {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const describeEngineError = useEngineError();
  // `/maps/:subjectId/:topicId?` names a subject and maybe one of its topics; `/plans/:planId/map/:topicId?` a whole
  // exam, or a topic by its older address. Core reads both addresses of a topic as the same map.
  const params = useParams();
  const address = useMemo<MapAddress>(
    () =>
      params.topicId
        ? { topicId: params.topicId, ...(params.planId ? { planId: params.planId } : {}) }
        : params.planId
          ? { planId: params.planId }
          : { subjectId: params.subjectId ?? "" },
    [params.subjectId, params.planId, params.topicId],
  );
  const scopeKey = params.topicId ?? (params.planId ? `exam:${params.planId}` : `subject:${params.subjectId ?? ""}`);
  // The Maps section opens one map by id and expects its close button to lead back there.
  const [search, setSearch] = useSearchParams();
  const openMap = search.get("map") ?? undefined;
  const navigate = useNavigate();
  const location = useLocation();
  const client = useQueryClient();
  const [selected, setSelected] = useState<string>();
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // A build refused because no AI tool is connected: the line says so and offers the way to connect one, not Riprova.
  const [toolMissing, setToolMissing] = useState(false);
  const [jobId, setJobId] = useState<string>();
  // The Nuova mappa dialog opens this page with `build` set, so the map is built without a second click. It waits for
  // the page to know the scope has no map and no build, then starts one; the working mark shows meanwhile.
  const arrival = location.state as { build?: boolean; instruction?: string; job?: string } | null;
  // The entry keeps `build` until something takes it out, and that is skipped while the student is already on their way
  // elsewhere. So the arrival is noted as acted on under the entry's key (see `claimOnce`), which Back and a reload keep.
  const [starting, setStarting] = useState(
    () => arrival?.build === true && !wasClaimed(sessionOf(), "map-build", location.key),
  );
  const wanted = useRef(arrival?.instruction?.trim() ?? "");
  // Attività's "Cambia la richiesta" opens this page with `job` set to the request whose row was pressed, since a scope can
  // have several requests that found nothing. The page shows that request for as long as this history entry says so:
  // a reload or Back and Forward come back to it, and anything the student does on the page (another map, a new request)
  // takes `job` out of the entry. A request whose job is gone leaves it too.
  // A request that found nothing on this page stays the same way, in `kept`, until the student changes it or chooses a map.
  // A request chosen by navigation wins over the kept one, which stands only when none arrived that way.
  const [kept, setKept] = useState<string>();
  const reviewed = jobId ? undefined : (arrival?.job ?? kept);
  const stillHere = useStillHere();
  // Taking `job` out of the entry applies to the router's current page, and this also runs after a wait: it is skipped
  // once the student has gone elsewhere, or it would bring them back to this page.
  const leaveRequest = () => {
    setKept(undefined);
    if (arrival?.job && stillHere()) navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  };
  // A map the student asked for in their own words is built next to the maps the scope has. Until it is, the page shows
  // its working state in place of those.
  const [fresh, setFresh] = useState(false);
  const buildAsked = useRef(false);
  const [dialog, setDialog] = useState<"add" | "rename" | "connect" | null>(
    null,
  );
  // Which of the three it shows, kept while it shrinks away, when `dialog` is already null.
  const lastDialog = useRef<"add" | "rename" | "connect">("add");
  if (dialog) lastDialog.current = dialog;
  const dialogKind = lastDialog.current;
  const [label, setLabel] = useState("");
  const [target, setTarget] = useState<string>();
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The last change the AI made, for the line under the map with its Annulla. Any other edit replaces what Annulla
  // would undo, so it clears this.
  const [editing, setEditing] = useState(false);
  const [lastChange, setLastChange] = useState<{
    mapId?: string;
    text: string;
  }>();
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  // Unfolding or folding a node moves the map in one motion instead of a cut: children slide out of the node they hang
  // from, or back into it, and the others move to their new places. `motion` holds where that node is and the frame.
  // `map` is the map the fold happened on, so switching maps mid-move cuts to the new one.
  const motion = useRef<{ origin?: string; map?: string; frame: number; all?: string }>({ frame: 0 });
  // The real size of every concept, so the layout can leave room for long labels and a branch grows out of its node's edge.
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(new Map());
  // Their size where the map's form gives none of them a limit of its own, which the stored places are worked out from.
  const [plain, setPlain] = useState<ReadonlyMap<string, Size>>(new Map());
  // The sizes React Flow itself has measured. A form changes the others at once, and React Flow moves the ends of the links
  // only for a concept whose size it finds changed.
  const reported = useRef(new Map<string, Size>());
  // The map and layout the nodes were last drawn for, so a change to them can move the map instead of cutting.
  const drawn = useRef<{ map?: string; graph?: unknown; layout?: string; parents: Map<string, string | null> }>({
    parents: new Map(),
  });
  const [ready, setReady] = useState<string>();
  const [fold, setFold] = useState<{ mapId?: string; ids: Set<string> }>({
    ids: new Set(),
  });
  // How the map opened, once its concepts are measured: the layout it was worked out for, the form it is drawn in, and
  // whether the student then opened everything. None of it is stored: the next visit works it out again.
  const [opening, setOpening] = useState<{ mapId?: string; layout?: string; form: MapForm; whole?: boolean }>({
    form: { tight: false },
  });
  // The map whose opening view is on screen. Until then its concepts are drawn out of sight, to be measured.
  const [shownMap, setShownMap] = useState<string>();
  // The student has folded or opened a branch, so a change of layout keeps what they chose.
  const foldedByHand = useRef(false);
  // The view to move to once every concept that shows is on the page: the whole map for "Apri tutto", the opening view for
  // its way back and for a window that changed size, and for a branch that was just unfolded (`branch`) the view that
  // shows it.
  const moveTo = useRef<"whole" | "start" | { branch: string } | undefined>(undefined);
  const viewed = useRef("");
  // The concepts of the whole map as last fitted to the window.
  const wholeView = useRef<string | undefined>(undefined);
  // The map as it was when a new window size last opened it again.
  const refitted = useRef<unknown>(undefined);
  // Where the page itself last put the view, and until when it moves there. A student who has moved it since is left there.
  const placedView = useRef<{ x: number; y: number; zoom: number; until: number } | undefined>(undefined);
  // The view the map last came to rest in, or is moving to.
  const [rest, setRest] = useState<Viewport>();
  const flow = useRef<ReactFlowInstance<FlowNode> | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const fitButton = useRef<HTMLSpanElement>(null);
  // A scroll over the tools drawn on the canvas, which React Flow does not see, leaves the page behind it where it is.
  const holdPage = useCallback((element: HTMLDivElement | null) => {
    canvas.current = element;
    const hold = (event: WheelEvent) => event.preventDefault();
    element?.addEventListener("wheel", hold, { passive: false });
    return () => {
      canvas.current = null;
      element?.removeEventListener("wheel", hold);
    };
  }, []);
  const moves = useRef<Promise<unknown>>(Promise.resolve());
  const listKey = ["maps", scopeKey];
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => invoke("maps.list", address),
    refetchInterval: jobId ? 500 : false,
  });
  // The page reads the build it waits for by its job: `maps.generate` returns the job it started or resumed, which is not
  // always the scope's newest build (a retried request has older jobs than a build the student asked for since). Without
  // one, as when the page is opened with no request, it reads the scope's newest build.
  const buildKey = (id?: string) => ["map-build", scopeKey, id ?? "newest"];
  const readBuild = (id?: string) => invoke("maps.build", id ? { ...address, jobId: id } : address);
  // A request opened from Attività is read afresh under a key of its own: `buildKey(id)` holds what the page read when
  // that build started, which says it is running.
  const followed = jobId ?? reviewed;
  const build = useQuery({
    queryKey: reviewed ? ["map-build", scopeKey, "request", reviewed] : buildKey(jobId),
    queryFn: () => readBuild(followed),
    refetchInterval: (query) =>
      query.state.data && ["queued", "running"].includes(query.state.data.state)
        ? 500
        : false,
  });
  const activeId =
    list.data?.find((m) => m.id === openMap)?.id ?? list.data?.[0]?.id;
  // The map id lives in the URL, so the first render already shows the map the Maps section opened.
  const pickMap = useCallback(
    (id: string) => {
      // Choosing the map the address already names changes nothing there, so the kept request is dropped here.
      setKept(undefined);
      setSearch(
        (current) => {
          const next = new URLSearchParams(current);
          next.set("map", id);
          return next;
        },
        { replace: true },
      );
    },
    [setSearch],
  );
  useEffect(() => {
    setJobId(undefined);
    setKept(undefined);
    setNotice("");
    setInstruction("");
    setLastChange(undefined);
  }, [scopeKey, openMap]);
  // The subject, exam and topic the header names; the exam also gives flashcards and Chiedi their place.
  const scope = useQuery({
    queryKey: ["map-scope", scopeKey],
    queryFn: () => invoke("maps.scope", address),
  });
  const planId = scope.data?.planId ?? undefined;
  const topicId = scope.data?.topicId ?? undefined;
  const subjectName = scope.data?.subjectName ?? undefined;
  const level = params.topicId ? "topic" : params.planId ? "exam" : "subject";
  // The name of what the maps are of: the topic, the exam or the subject.
  const ownName = { topic: scope.data?.topicTitle, exam: scope.data?.planTitle, subject: subjectName }[level];
  const mapKey = ["map", scopeKey, activeId];
  const map = useQuery({
    queryKey: mapKey,
    enabled: Boolean(activeId),
    queryFn: () => invoke("maps.open", { ...address, mapId: activeId }),
  });
  const graph = map.data;
  const selectedNode = graph?.nodes.find((n) => n.id === selected);
  const root = graph?.nodes.find((n) => n.parent === null);
  const nodeSources = useNodeSources(selectedNode?.sources ?? []);
  // A concept's source opens beside the map, at the passage it cites. The panel keeps its passage while it slides out,
  // and Esc or its close button put focus back on the source button that opened it.
  const [openSourceAt, setOpenSourceAt] = useState<NodeSource>();
  const [sourceOpen, setSourceOpen] = useState(false);
  const sourceTrigger = useRef<HTMLElement | null>(null);
  const sourcePanel = useRef<HTMLElement>(null);
  const sourceSlot = useRef<HTMLDivElement>(null);
  const sourceTitleId = useId();
  const layoutLabel = useId();
  // Picking another concept meanwhile removes that button, so focus goes to the concept selected now.
  const closeSource = useCallback(() => {
    // Drawn closed first: in a narrow window the open panel hides the button that takes the focus back.
    flushSync(() => setSourceOpen(false));
    const trigger = sourceTrigger.current;
    if (trigger?.isConnected) trigger.focus();
    else
      (
        canvas.current?.querySelector<HTMLElement>(".react-flow__node.selected") ??
        canvas.current?.querySelector<HTMLElement>(".react-flow__node")
      )?.focus({ preventScroll: true });
  }, []);
  const sourceView = useSourceView(
    openSourceAt
      ? { passageId: openSourceAt.passageId, sourceId: openSourceAt.sourceId }
      : null,
    { titleId: sourceTitleId, onClose: closeSource },
  );
  function openSource(picked: NodeSource, trigger: HTMLElement) {
    sourceTrigger.current = trigger;
    setOpenSourceAt(picked);
    setSourceOpen(true);
  }
  // The view before the panel moved it and the view it moved to, so closing the panel can put the map back.
  const shiftedFrom = useRef<{ before: Viewport; after: Viewport } | undefined>(undefined);
  // Closing the panel puts the view back where it was before the panel moved it, unless the student moved it since.
  useEffect(() => {
    const shifted = shiftedFrom.current;
    const instance = flow.current;
    if (sourceOpen || !shifted || !instance) return;
    shiftedFrom.current = undefined;
    const now = instance.getViewport();
    const moved =
      Math.abs(now.x - shifted.after.x) > 1 ||
      Math.abs(now.y - shifted.after.y) > 1 ||
      Math.abs(now.zoom - shifted.after.zoom) > 0.001;
    if (moved) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    void instance.setViewport(shifted.before, { duration: reduced ? 0 : 200 });
  }, [sourceOpen]);
  // Focus moves into the panel once it is no longer inert, so the keyboard and screen readers follow it there. When the
  // narrower canvas has hidden the concept whose source is open, the view moves just enough to show it, at the same
  // zoom, once the panel's slot has finished growing; the rest of the map stays where it was.
  useEffect(() => {
    if (!sourceOpen) return;
    sourcePanel.current?.focus({ preventScroll: true });
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const reveal = () => {
      const instance = flow.current;
      const node = selected ? instance?.getInternalNode(selected) : undefined;
      const box = canvas.current?.getBoundingClientRect();
      if (!instance || !node || !box) return;
      const { x, y, zoom } = instance.getViewport();
      const at = node.internals.positionAbsolute;
      const width = node.measured.width ?? NODE_WIDTH;
      const height = node.measured.height ?? NODE_MIN_HEIGHT;
      // How far to move along one axis so a span from `start` to `end` fits in `size`, keeping a margin; a span wider
      // than the canvas lines up with its start.
      const MARGIN = 24;
      const shift = (start: number, end: number, size: number) =>
        start < MARGIN || end - start > size - 2 * MARGIN
          ? MARGIN - start
          : end > size - MARGIN
            ? size - MARGIN - end
            : 0;
      const left = at.x * zoom + x;
      const top = at.y * zoom + y;
      const dx = shift(left, left + width * zoom, box.width);
      const dy = shift(top, top + height * zoom, box.height);
      if (!dx && !dy) return;
      const after = { x: x + dx, y: y + dy, zoom };
      // Kept from the first move only, so a second source opened meanwhile still leads back to the view before both.
      shiftedFrom.current = { before: shiftedFrom.current?.before ?? { x, y, zoom }, after };
      void instance.setViewport(after, { duration: reduced ? 0 : 200 });
    };
    const slot = sourceSlot.current;
    // A slot that was open already, or under reduced motion, does not move, so no transition ends.
    if (reduced || !slot || slot.getBoundingClientRect().width >= (sourcePanel.current?.offsetWidth ?? 0)) {
      const timer = window.setTimeout(reveal, 0);
      return () => window.clearTimeout(timer);
    }
    const ended = (event: TransitionEvent) => {
      if (event.target === slot && event.propertyName === "width") reveal();
    };
    slot.addEventListener("transitionend", ended);
    return () => slot.removeEventListener("transitionend", ended);
    // Only opening the panel, or another source in it, moves the view; picking a concept afterwards does not.
  }, [sourceOpen, openSourceAt]);
  useEffect(() => {
    if (!sourceOpen) return;
    const escape = (event: KeyboardEvent) => {
      // A dialog over the map takes its own Esc, and so does a menu that is open (the panel's own menu, opened by a
      // right-click, has not taken the focus yet): Escape closes the innermost thing only.
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        menuTakesEscape(event) ||
        (event.target instanceof Element && event.target.closest("dialog, [role='dialog']"))
      )
        return;
      closeSource();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [sourceOpen, closeSource]);
  // Another map, or another scope, starts without the panel.
  useEffect(() => setSourceOpen(false), [scopeKey, activeId]);
  // The finished map is named after the topic, the exam or the subject, so the page shows that name from the first
  // frame, before the map exists.
  const title = list.data?.find((m) => m.id === activeId)?.title ?? ownName ?? t("map.title");
  // A name is shown as plain text, with no code. Renaming edits it as stored.
  const shownTitle = titleText(title);
  const job = build.data;
  const building = Boolean(job && ["queued", "running"].includes(job.state));
  // The request found nothing in the material and no map was built. With a map to show, the notice says it instead.
  // The request the student came to change from Attività shows even when the scope has maps; they stay in the page's menu.
  const nothingMatched =
    job?.state === "failed" && job.error === "map-nothing-matched" && (!graph || job.jobId === reviewed);
  // The words the student can change, which start as the ones that found nothing.
  const [reask, setReask] = useState("");
  useEffect(() => {
    if (nothingMatched) setReask(job?.instruction ?? "");
  }, [nothingMatched, job?.jobId]);
  // The working state gives way to the result without a live region of its own, so when a build the page waited for ends
  // with nothing matched, focus moves to the result's heading, which a screen reader then reads.
  const announce = useRef(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const working = (!graph || fresh) && (building || starting || busy);
  // While Pyxis works in the canvas's place, or a request that found nothing shows there, the canvas is gone; the one
  // drawn when it comes back, with the same map or a new one, works out its opening view again instead of staying hidden.
  const covered = working || nothingMatched;
  useEffect(() => {
    if (!covered) return;
    setReady(undefined);
    setFold({ ids: new Set() });
    setOpening({ form: { tight: false } });
    setShownMap(undefined);
    viewed.current = "";
    moveTo.current = undefined;
  }, [covered]);
  // A request whose job is gone (cleared from Attività, or from an older workspace) leaves the scope's normal view.
  useEffect(() => {
    if (reviewed && build.isSuccess && build.data === null) leaveRequest();
  }, [reviewed, build.isSuccess, build.data]);
  useEffect(() => {
    // Only a read that came back counts: while the query refetches, `job` may be a stale copy of a build that has ended
    // since, as when the page opens on a scope whose last build the student left running.
    if (job && !build.isFetching && ["queued", "running"].includes(job.state) && job.jobId !== jobId) {
      // The build is read by its job from now on; its first read is the one the page has, so the working state stays.
      client.setQueryData(buildKey(job.jobId), job);
      setJobId(job.jobId);
    }
  }, [job?.jobId, job?.state, build.isFetching]);
  const disabled =
    busy ||
    Boolean(building) ||
    list.isPending ||
    Boolean(activeId && map.isPending);
  useEffect(() => {
    // The job the page waits for; until the build query has caught up with a build just started, `job` is the last one.
    if (
      jobId &&
      job &&
      job.jobId === jobId &&
      ["succeeded", "failed", "cancelled", "interrupted"].includes(job.state)
    ) {
      // The page goes back to the scope's newest build, which until it is read is the build that just ended. A request
      // that found nothing stays on the page the way Attività's "Cambia la richiesta" opens it, whether or not the scope
      // has a map, until the student changes it or chooses a map.
      if (job.state === "failed" && job.error === "map-nothing-matched") {
        announce.current = true;
        client.setQueryData(["map-build", scopeKey, "request", job.jobId], job);
        setKept(job.jobId);
      } else leaveRequest();
      client.setQueryData(buildKey(), job);
      setJobId(undefined);
      setFresh(false);
      // The map this build made is the one the student wants to see, so it opens. Another build of the scope may have
      // finished since, so the build's own map id says which it is, not the last map of the list. A build saved before
      // it kept one still opens the last map of a request with an instruction.
      const { state, instruction, mapId } = job;
      void client
        .fetchQuery({ queryKey: listKey, queryFn: () => invoke("maps.list", address), staleTime: 0 })
        .then((maps) => {
          if (state !== "succeeded") return;
          if (mapId && maps.some((map) => map.id === mapId)) pickMap(mapId);
          else if (!mapId && instruction && maps.length > 1) pickMap(maps[maps.length - 1]!.id);
        })
        .catch(() => undefined);
      // A build the student stopped is not a failure: without a map the empty state says so and offers to resume it.
      // One that found nothing for the request says so next to the request, which the page shows.
      // A failed build says how it ended in the line under the head, from the stored build, with or without a map.
      // With a map on show, that line also says how an interrupted build ended and offers it again.
      if (!graph && job.state === "interrupted") setNotice(t("map.generateFailed"));
    }
  }, [job?.state, jobId, client, scopeKey, t]);
  useEffect(() => {
    // The heading is not there while the working state shows; the announcement waits for it.
    if (!nothingMatched || !announce.current || !resultHeading.current) return;
    announce.current = false;
    resultHeading.current.focus();
  }, [nothingMatched, job?.jobId, working]);
  // A build that starts again, here or from Attività, clears what the last one left.
  useEffect(() => {
    if (!building) return;
    setNotice("");
    setToolMissing(false);
  }, [building]);
  const radial = graph?.layout === "radial";
  const opened = opening.mapId === activeId && opening.layout === (graph?.layout ?? "tree");
  const form = useMemo<MapForm>(
    () => (opening.mapId === activeId ? opening.form : { tight: false }),
    [opening, activeId],
  );
  const { tight } = form;
  const column = !radial && Boolean(form.column);
  const folded = useMemo(
    () => (fold.mapId === activeId ? fold.ids : foldBelow(graph?.nodes ?? [], 1)),
    [fold, activeId, graph],
  );
  const foldedRef = useRef(folded);
  foldedRef.current = folded;
  const toggle = useCallback(
    (id: string) => {
      motion.current.origin = id;
      motion.current.map = activeId;
      foldedByHand.current = true;
      refitted.current = undefined;
      setOpening((now) => (now.whole ? { ...now, whole: false } : now));
      const ids = new Set(foldedRef.current);
      moveTo.current = ids.delete(id) ? { branch: id } : undefined;
      if (!moveTo.current) ids.add(id);
      setFold({ mapId: activeId, ids });
    },
    [activeId],
  );
  /** The links outside the hierarchy. */
  const links = useMemo(() => {
    const parent = new Map((graph?.nodes ?? []).map((node) => [node.id, node.parent]));
    return (graph?.edges ?? []).filter((edge) => parent.get(edge.to) !== edge.from && parent.get(edge.from) !== edge.to);
  }, [graph]);
  const limits = useMemo(() => limitsOf(graph?.nodes ?? [], radial ? { tight } : form), [graph, form, radial, tight]);
  // Where every concept that shows is drawn, and how many the folded ones hide. The radial layout also says where each
  // node's links leave it and where they turn.
  const placing = useMemo(
    () => placeMap(graph?.nodes ?? [], folded, sizes, { ...form, radial, links, plain }),
    [graph, folded, sizes, plain, radial, form, links],
  );
  const { plan, spots } = placing;
  const levels = useMemo(() => levelsOf(graph?.nodes ?? [], folded), [graph, folded]);
  /** The concepts on the page, each with the box whose width a form limits. */
  function drawnConcepts() {
    return new Map(
      [...(canvas.current?.querySelectorAll<HTMLElement>(".react-flow__node") ?? [])].flatMap((node) => {
        const pill = node.querySelector<HTMLElement>(".px-concept-node");
        return pill ? [[node.dataset.id!, { node, pill }] as const] : [];
      }),
    );
  }
  /**
   * The size every concept would have in a form, read off the page at once: the forms are tried on the real labels, with
   * their formulas and fonts, and put back before anything is painted. A concept that is not on the page keeps the plain
   * size it was last measured with.
   */
  function measurer() {
    const concepts = drawnConcepts();
    const read = (limitOf: ReadonlyMap<string, number>, ids: string[]) => {
      const tried = ids.flatMap((id) => {
        const concept = concepts.get(id);
        return concept ? [{ id, ...concept, before: concept.pill.style.maxWidth }] : [];
      });
      for (const { id, pill } of tried) pill.style.maxWidth = limitOf.has(id) ? `${limitOf.get(id)}px` : "";
      const found = tried.map(({ id, node }) => [id, { width: node.offsetWidth, height: node.offsetHeight }] as const);
      for (const { pill, before } of tried) pill.style.maxWidth = before;
      return found;
    };
    let base: ReadonlyMap<string, Size> | undefined;
    return (asked: MapForm): ReadonlyMap<string, Size> => {
      base ??= new Map([...plain, ...read(new Map(), [...concepts.keys()])]);
      const limitOf = limitsOf(graph?.nodes ?? [], asked);
      return limitOf.size ? new Map([...base, ...read(limitOf, [...limitOf.keys()])]) : base;
    };
  }
  /** Draws the map in this form from the next frame on. */
  function takeForm(next: Pick<Arrangement<unknown>, "form" | "sizes">, base: ReadonlyMap<string, Size>) {
    setSizes((now) => (sameSizes(now, next.sizes) ? now : new Map([...now, ...next.sizes])));
    setPlain((now) => (sameSizes(now, base) ? now : new Map([...now, ...base])));
    setOpening((now) => (JSON.stringify(now.form) === JSON.stringify(next.form) ? now : { ...now, form: next.form }));
  }
  // Works out how the map opens, before it is seen. The levels that could fit are drawn out of sight first; once they are
  // measured, the deepest ones close until the rest fits at a readable size. A change between the tree and the radial
  // layout works it out again from the sizes known by then, unless the student chose what is open.
  useLayoutEffect(() => {
    const size = canvas.current?.getBoundingClientRect();
    if (opened || !graph || !size || ready !== activeId) return;
    const layout = graph.layout ?? "tree";
    if (opening.mapId !== activeId) {
      if (fold.mapId !== activeId) {
        setFold({ mapId: activeId, ids: foldBelow(graph.nodes, levelsToMeasure(graph.nodes, size, radial)) });
        return;
      }
      if (spots.some(({ node }) => !sizes.has(node.id))) return;
      foldedByHand.current = false;
    }
    // Another map is opened whole by its own "Apri tutto" only, not by the one of the map before it.
    // The view that then opens works out the form for what is open.
    if (opening.mapId === activeId && (foldedByHand.current || opening.whole)) {
      setOpening({ ...opening, layout });
      return;
    }
    const { collapsed, ...form } = openingOf(graph.nodes, plain, size, radial, { links, measure: measurer() });
    setFold({ mapId: activeId, ids: collapsed });
    setOpening({ mapId: activeId, layout, form });
  }, [opened, opening, graph, ready, activeId, fold, spots, sizes, plain, links, radial]);
  const parents = useMemo(() => parentIds(graph?.nodes ?? []), [graph]);
  const rank = useMemo(() => {
    const byId = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const level = (id: string | null): 0 | 1 | 2 => {
      const parent = id ? byId.get(id)?.parent : null;
      return parent == null ? 0 : byId.get(parent)?.parent == null ? 1 : 2;
    };
    return new Map((graph?.nodes ?? []).map((n) => [n.id, level(n.id)]));
  }, [graph]);
  useEffect(() => {
    const target: FlowNode[] =
      spots.map(({ node: n, at }) => ({
        id: n.id,
        type: "concept",
        position: at,
        selected: selected === n.id,
        ariaLabel: spokenText(n.label, true),
        ariaRole: "group",
        data: {
          label: n.label,
          level: rank.get(n.id) ?? 2,
          folded: folded.has(n.id),
          hidden: placing.hidden.get(n.id) ?? 0,
          hasChildren: parents.has(n.id),
          toggle,
          column,
          limit: limits.get(n.id),
          ...(plan && n.parent !== null ? {
                out: outward(plan.polar.get(n.id)?.angle ?? 0, sizes.get(n.id) ?? { width: NODE_WIDTH, height: NODE_MIN_HEIGHT }),
              } : {}),
          // Neutro is the plain node, which differs between the themes.
          color:
            n.color !== "surface-raised" &&
            (fills.some((color) => color === n.color) ||
              /^#[0-9a-f]{6}$/i.test(n.color ?? ""))
              ? n.color
              : undefined,
        },
      }));
    // Each frame hands the concepts over with the sizes React Flow knows by then. A new form changes their widths while the
    // map moves, and the sizes known when the motion began would leave the links drawn for the old ones.
    const draw = (next: FlowNode[]) =>
      setNodes(
        next.map((node) => {
          const measured = reported.current.get(node.id);
          return measured ? { ...node, measured } : node;
        }),
      );
    const originId = motion.current.map === activeId ? motion.current.origin : undefined;
    const now = new Map(nodesRef.current.map((node) => [node.id, node]));
    const origin = originId ? now.get(originId) : undefined;
    cancelAnimationFrame(motion.current.frame);
    // A switch between the tree and the radial layout, and any change to a radial map (an edit, the AI's, Annulla or
    // Ripeti), moves every node from where it is to its new place. What did not change keeps its place as far as the
    // layout allows; a new concept grows out of its parent and a removed one goes back into it.
    const before = drawn.current;
    const parentsNow = new Map((graph?.nodes ?? []).map((n) => [n.id, n.parent] as const));
    drawn.current = { map: activeId, graph, layout: graph?.layout, parents: parentsNow };
    if (
      !origin &&
      before.map === activeId &&
      before.graph &&
      graph &&
      before.graph !== graph &&
      (before.layout !== graph.layout || radial)
    )
      motion.current.all = activeId;
    const all = !origin && motion.current.all === activeId;
    if ((!origin && !all) || reducedMotion()) {
      motion.current.origin = undefined;
      motion.current.all = undefined;
      draw(target);
      return;
    }
    const sizeOf = (id: string) => sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_MIN_HEIGHT };
    // Where a node of `id`'s size sits centred on `node`.
    const centredOn = (at: { x: number; y: number }, on: string, id: string) => ({
      x: at.x + (sizeOf(on).width - sizeOf(id).width) / 2,
      y: at.y + (sizeOf(on).height - sizeOf(id).height) / 2,
    });
    if (all) {
      const ids = new Set(target.map((node) => node.id));
      const ends = new Map(target.map((node) => [node.id, node.position]));
      // The nearest node up the map that `has` a place.
      const upTo = (id: string, parents: Map<string, string | null>, has: (id: string) => boolean) => {
        for (let up = parents.get(id); up; up = parents.get(up)) if (has(up)) return up;
        return undefined;
      };
      const leaving = nodesRef.current.filter((node) => !ids.has(node.id));
      const shownAt = (node?: FlowNode) => Number(node?.style?.opacity ?? 1);
      let start: number | undefined;
      let ended = false;
      const step = (time?: number) => {
        if (time !== undefined) start ??= time;
        const progress =
          time === undefined || start === undefined ? 0 : Math.min(1, (time - start) / MOTION_MS);
        const eased = 1 - (1 - progress) ** 3;
        const between = (from: { x: number; y: number }, to: { x: number; y: number }) => ({
          x: from.x + (to.x - from.x) * eased,
          y: from.y + (to.y - from.y) * eased,
        });
        const settled = ended;
        ended = progress === 1;
        draw([
          ...target.map((node) => {
            const was = now.get(node.id);
            const opacity = was ? shownAt(was) : 0;
            const parent = was ? undefined : upTo(node.id, parentsNow, (id) => now.has(id));
            const from = was
              ? was.position
              : parent
                ? centredOn(now.get(parent)!.position, parent, node.id)
                : node.position;
            return {
              ...node,
              position: between(from, node.position),
              style: opacity < 1 ? { ...node.style, opacity: opacity + (1 - opacity) * eased } : node.style,
            };
          }),
          ...(settled
            ? []
            : leaving.map((node) => {
                const parent = upTo(node.id, before.parents, (id) => ends.has(id));
                return {
                  ...node,
                  position: between(node.position, parent ? centredOn(ends.get(parent)!, parent, node.id) : node.position),
                  selectable: false,
                  data: { ...node.data, leaving: true },
                  style: { ...node.style, opacity: shownAt(node) * (1 - eased) },
                };
              })),
        ]);
        canvas.current?.toggleAttribute("data-moving", !settled);
        if (!settled) motion.current.frame = requestAnimationFrame((time) => flushSync(() => step(time)));
        else motion.current.all = undefined;
      };
      step();
      return () => {
        cancelAnimationFrame(motion.current.frame);
        canvas.current?.removeAttribute("data-moving");
      };
    }
    if (!origin) return;
    // Every node moves from where it is now to where the layout puts it. The branch that opens or closes hangs off the
    // folded node's right edge, centred on it, and moves with that node: new nodes grow out of it and fade in, leaving
    // ones slide into it and fade out. When the map redraws mid-move because a new node got measured, each node carries
    // on from where it is, so one already on its way out keeps going instead of vanishing.
    const originEnd = target.find((node) => node.id === originId)?.position ?? origin.position;
    const { width: originWidth, height: originHeight } = sizeOf(origin.id);
    // In the radial layout a branch grows out of its node's middle, since its children lie all round the node's far side.
    // In a column it grows out of the node a step in from its left edge, where its children stand under it.
    const tucked = (at: { x: number; y: number }, id: string) =>
      radial
        ? centredOn(at, origin.id, id)
        : {
            x: at.x + (column ? COLUMN_INDENT : originWidth),
            y: at.y + (originHeight - (sizes.get(id)?.height ?? originHeight)) / 2,
          };
    const ids = new Set(target.map((node) => node.id));
    const leaving = nodesRef.current.filter((node) => !ids.has(node.id));
    const shownAt = (node?: FlowNode) => Number(node?.style?.opacity ?? 1);
    // The clock starts at the first screen frame, which draws the start again. Whether the first frame drawn is that one
    // or the one set here, the motion starts from where the nodes are, and no node steps back first.
    let start: number | undefined;
    let ended = false;
    const step = (time?: number) => {
      if (time !== undefined) start ??= time;
      const progress =
        time === undefined || start === undefined ? 0 : Math.min(1, (time - start) / MOTION_MS);
      const eased = 1 - (1 - progress) ** 3;
      const between = (from: { x: number; y: number }, to: { x: number; y: number }) => ({
        x: from.x + (to.x - from.x) * eased,
        y: from.y + (to.y - from.y) * eased,
      });
      const originAt = between(origin.position, originEnd);
      // The last frame draws the leaving nodes invisible inside the folded node and the frame after removes them, so
      // where they last show never depends on how many frames the screen managed.
      const settled = ended;
      ended = progress === 1;
      draw([
        ...target.map((node) => {
          const was = now.get(node.id);
          const opacity = was ? shownAt(was) : 0;
          const inside = tucked(originEnd, node.id);
          const grown = tucked(originAt, node.id);
          return {
            ...node,
            position: was
              ? between(was.position, node.position)
              : {
                  x: grown.x + (node.position.x - inside.x) * eased,
                  y: grown.y + (node.position.y - inside.y) * eased,
                },
            style: opacity < 1 ? { ...node.style, opacity: opacity + (1 - opacity) * eased } : node.style,
          };
        }),
        ...(settled
          ? []
          : leaving.map((node) => {
              const from = tucked(origin.position, node.id);
              const into = tucked(originAt, node.id);
              return {
                ...node,
                position: {
                  x: into.x + (node.position.x - from.x) * (1 - eased),
                  y: into.y + (node.position.y - from.y) * (1 - eased),
                },
                selectable: false,
                data: { ...node.data, leaving: true },
                style: { ...node.style, opacity: shownAt(node) * (1 - eased) },
              };
            })),
      ]);
      // The canvas says while the map moves, for anything that waits for it to settle.
      canvas.current?.toggleAttribute("data-moving", !settled);
      if (!settled)
        motion.current.frame = requestAnimationFrame((time) =>
          // Each frame reaches the screen in the frame it was worked out for, so the end frame shows before the next
          // one removes the leaving nodes.
          flushSync(() => step(time)),
        );
      else motion.current.origin = undefined;
    };
    // The first frame now, so no frame shows the old layout; the rest on the screen's frames.
    step();
    return () => {
      cancelAnimationFrame(motion.current.frame);
      canvas.current?.removeAttribute("data-moving");
    };
  }, [spots, placing, sizes, plan, graph, radial, column, limits, selected, folded, parents, rank, toggle, activeId]);
  /** Moves the view as little as it takes to show these concepts with their fold buttons, or as much of them as fits
   * round `parent`, clear of the levels line above them and the canvas's tools under them. */
  function bringIntoView(
    ids: ReadonlySet<string>,
    parent: (typeof spots)[number],
    { placing: placed, sizes: drawnAt }: { placing: typeof placing; sizes: ReadonlyMap<string, Size> } = { placing, sizes },
  ) {
    const instance = flow.current;
    const size = canvas.current?.getBoundingClientRect();
    if (!instance || !size) return;
    const top = LEVELS_LINE - REVEAL_MARGIN;
    const now = instance.getViewport();
    const next = revealViewport(
      around(placed.boxesOf(ids)),
      parent.at.y + (drawnAt.get(parent.node.id)?.height ?? NODE_MIN_HEIGHT) / 2,
      { ...now, y: now.y - top },
      { width: size.width, height: size.height - top - (TOOLS_STRIP - REVEAL_MARGIN) },
    );
    if (next) slideTo({ ...next, y: next.y + top });
  }
  useEffect(() => {
    setSelected(undefined);
    setPaletteOpen(false);
    setSizes(new Map());
    setPlain(new Map());
    reported.current = new Map();
    // "Apri tutto" pressed on the map before, and not carried out yet, was for that one.
    moveTo.current = undefined;
  }, [activeId]);
  const edges = useMemo(() => {
    const at = new Map(nodes.map((n) => [n.id, n.position.x]));
    // A connector fades with the node that grows in or slides away at its end.
    const faded = new Map(
      nodes.flatMap((n) =>
        n.style?.opacity === undefined ? [] : [[n.id, Number(n.style.opacity)] as const],
      ),
    );
    const byId = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
    const rootId = graph?.nodes.find((n) => n.parent === null)?.id;
    const result: Array<BuiltInEdge | FlowEdge | RadialFlowEdge | ColumnFlowEdge> = [];
    for (const e of graph?.edges ?? []) {
      let source = e.from;
      let target = e.to;
      const tree =
        byId.get(e.to)?.parent === e.from || byId.get(e.from)?.parent === e.to;
      if (byId.get(e.from)?.parent === e.to)
        [source, target] = [target, source];
      const from = at.get(source);
      const to = at.get(target);
      if (from === undefined || to === undefined) continue;
      // A radial map shows a link outside the hierarchy only while one of its ends is selected: drawn across the
      // rings it would cross the branches, and with an end selected it shows lit, with its label.
      const active = selected === e.from || selected === e.to;
      if (radial && !tree && !active) continue;
      const forward = to >= from;
      // Two concepts of one column have no free side between them: from the right of one to the left of the other, the
      // line would run behind the boxes. It leaves and arrives on the right instead, round the ones in between.
      // In a column all of them stand one under the other.
      const beside = !tree && !radial && (column || besideEachOther(from, to));
      const opacity = Math.min(faded.get(source) ?? 1, faded.get(target) ?? 1);
      const base = {
        id: JSON.stringify([e.from, e.to]),
        source,
        target,
        ...(opacity < 1 ? { style: { opacity } } : {}),
        sourceHandle: forward || beside ? "out-r" : "out-l",
        targetHandle: forward && !beside ? "in-l" : "in-r",
        focusable: false,
      };
      result.push(
        tree && radial && rootId
          ? {
              ...base,
              type: "radial",
              data: { root: rootId, band: plan?.bands.get(source) ?? [0.35, 0.65] },
            }
          : tree && column
            ? { ...base, type: "column", data: {} }
          : tree
            ? {
                ...base,
                // Right-angled connectors with rounded elbows in the tree. A tight column is as wide as its widest
                // concept, so there they turn 12 px before the child: past the concepts beside the parent and past the
                // counts of the closed ones, which would otherwise look joined to the child.
                type: "smoothstep",
                pathOptions: { borderRadius: 9, ...(tight ? { offset: 12, stepPosition: 1 } : {}) },
                className: "px-tree-edge",
              }
            : {
                ...base,
                type: "cross",
                data: { label: e.label, active, clear: placing.clearOf(source, target) },
              },
      );
    }
    return result;
  }, [graph, nodes, selected, radial, column, placing, plan, tight]);
  const levelsLine = placing.hidden.size > 0 || Boolean(opening.whole);
  /** Moves the view to where the page wants it (see `viewUntouched`). */
  function moveView(view: Viewport, duration: number) {
    placedView.current = { ...view, until: performance.now() + duration };
    setRest(view);
    void flow.current?.setViewport(view, { duration });
  }
  /** Moves the view for the student, who is then left there. */
  function slideTo(view: Viewport) {
    setRest(view);
    void flow.current?.setViewport(view, { duration: reducedMotion() ? 0 : MOTION_MS });
  }
  /** Whether the view is still where the page put it, or on its way there. */
  function viewUntouched() {
    const last = placedView.current;
    const now = flow.current?.getViewport();
    if (!last || !now) return false;
    return (
      performance.now() <= last.until ||
      (Math.abs(now.x - last.x) <= 1 && Math.abs(now.y - last.y) <= 1 && Math.abs(now.zoom - last.zoom) <= 0.001)
    );
  }
  const shownConcepts = spots.map(({ node }) => node.id).join("\n");
  // "Adatta la mappa": the whole map in the window, however small that makes it (see `fitViewport`).
  function fitMap(duration = 0, placed: MapPlacing<unknown> = placing) {
    const size = canvas.current?.getBoundingClientRect();
    if (!size || !spots.length) return;
    const view = fitViewport(placed.boxes, size, levelsLine);
    wholeView.current = shownConcepts;
    moveView(view, duration);
  }
  /** Opens every branch, or goes back to the levels that read well, and moves the view there with the concepts. */
  function showAll(whole: boolean) {
    const size = canvas.current?.getBoundingClientRect();
    if (!graph || !size) return;
    motion.current.all = activeId;
    foldedByHand.current = false;
    moveTo.current = whole ? "whole" : "start";
    // The form follows once the concepts it shows are on the page.
    const measure = measurer();
    const collapsed = whole ? new Set<string>() : openingOf(graph.nodes, measure({ tight }), size, radial, { links, measure }).collapsed;
    setFold({ mapId: activeId, ids: collapsed });
    setOpening((now) => ({ ...now, whole }));
  }
  // The opening view (see `arrange` and `startViewport`), which also shows the map for the first time. A switch between
  // the tree and the radial layout moves the view there with the nodes, and so do "Apri tutto" and its way back. After an
  // unfold the map keeps its form while all of it still reads, or takes another in which it does, and the view shows all
  // of it; a map too big for that moves only as far as shows the branch and its parent. Every form is worked out on the
  // concepts as they are drawn, so all of this waits until those that show are on the page.
  useEffect(() => {
    const key = `${activeId}:${graph?.layout}`;
    if (ready !== activeId || !graph || !opened || !spots.length || !flow.current) return;
    const asked = moveTo.current ?? (viewed.current === key ? undefined : opening.whole ? "whole" : "start");
    if (!asked || spots.some(({ node }) => !sizes.has(node.id))) return;
    const size = canvas.current?.getBoundingClientRect();
    if (!size) return;
    const concepts = drawnConcepts();
    if (spots.some(({ node }) => !concepts.has(node.id))) return;
    const again = viewed.current.startsWith(`${activeId}:`);
    const duration = again && !reducedMotion() ? MOTION_MS : 0;
    viewed.current = key;
    moveTo.current = undefined;
    const options = { radial, links };
    const measure = measurer();
    const base = measure({ tight: false });
    if (typeof asked === "object") {
      let next = layForm(graph.nodes, folded, measure, size, form, options);
      if (next.fit < MIN_READ_ZOOM) {
        const other = arrange(graph.nodes, folded, measure, size, options);
        if (other.fit >= MIN_READ_ZOOM) next = other;
      }
      takeForm(next, base);
      if (next.fit >= MIN_READ_ZOOM) {
        const view = wholeViewport(next.placing.boxes, flow.current.getViewport(), size, next.placing.hidden.size > 0);
        if (view) moveView(view, duration);
        return;
      }
      const inside = new Set([asked.branch]);
      for (const { node } of next.placing.spots) if (node.parent && inside.has(node.parent)) inside.add(node.id);
      const parent = next.placing.spots.find(({ node }) => node.id === asked.branch);
      if (parent) bringIntoView(inside, parent, next);
      return;
    }
    // The whole map is drawn as the tight layout has it: made wider or turned, it would only be smaller.
    const next =
      asked === "whole"
        ? layForm(graph.nodes, folded, measure, size, { tight: true }, options)
        : arrange(graph.nodes, folded, measure, size, options);
    takeForm(next, base);
    if (asked === "whole") fitMap(duration, next.placing);
    else {
      const root = next.placing.spots.find(({ node }) => node.parent === null)!;
      const box = { ...root.at, ...next.sizes.get(root.node.id)! };
      moveView(startViewport(next.placing.boxes, box, size, next.placing.hidden.size > 0, !radial), duration);
    }
    setShownMap(activeId);
  }, [ready, opened, opening, spots, nodes, sizes, activeId, graph?.layout]);
  // An edit that adds or takes away concepts while the whole map is on screen keeps the whole map on screen. A student
  // who has moved the view or folded a branch since is left where they are.
  useEffect(() => {
    if (shownMap !== activeId || !opening.whole || foldedByHand.current || !wholeView.current) return;
    if (wholeView.current === shownConcepts || spots.some(({ node }) => !sizes.has(node.id)) || !viewUntouched()) return;
    fitMap(reducedMotion() ? 0 : MOTION_MS);
  }, [shownConcepts, spots, placing, sizes, opening, shownMap, activeId]);
  // A window that changes size opens the map again at that size, once it settles: whole if the student had opened it whole,
  // or else with the levels that now fit. A student who has opened or closed branches keeps those, in the form that suits
  // the new size, and one who has moved the view is left where they are.
  const refit = useRef(() => {});
  refit.current = () => {
    if (shownMap !== activeId || !viewUntouched()) return;
    if (foldedByHand.current) {
      moveTo.current = "start";
      setOpening((now) => ({ ...now }));
      return;
    }
    refitted.current = graph;
    if (opening.whole) fitMap();
    else showAll(false);
  };
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resized = () => {
      clearTimeout(timer);
      timer = setTimeout(() => refit.current(), RESIZE_REST_MS);
    };
    window.addEventListener("resize", resized);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", resized);
    };
  }, []);
  // Concepts may be wider in a wide window than in a narrow one (see MapPage.css), and one that was closed is measured
  // only once it shows again. The view opened for the sizes known before, so it opens once more for the new ones. After
  // an edit the view stays where it is.
  useEffect(() => {
    if (refitted.current && refitted.current === graph) refit.current();
  }, [sizes]);

  async function commit(
    action: () => Promise<NonNullable<typeof graph>>,
    { keepChange = false } = {},
  ) {
    if (disabled) return;
    setBusy(true);
    setNotice("");
    try {
      await moves.current.catch(() => undefined);
      const result = await action();
      client.setQueryData(mapKey, result);
      if (!keepChange) setLastChange(undefined);
    } catch (err) {
      setNotice(
        (err as { messageKey?: unknown } | null)?.messageKey ===
          "map.editConflict"
          ? t("map.editConflict")
          : t("map.editFailed"),
      );
    } finally {
      setBusy(false);
    }
  }
  function patch(ops: MapOp[]) {
    return commit(() =>
      invoke("maps.patch", { ...address, mapId: activeId, ops }),
    );
  }
  const measurerRef = useRef(measurer);
  measurerRef.current = measurer;
  const placingRef = useRef(placing);
  placingRef.current = placing;
  const changes = useCallback(
    (changeset: NodeChangeset<FlowNode>) => {
      setNodes((current) => changeset.applyTo(current));
      const changes = changeset.toArray();
      const measured = changes.flatMap((change) =>
        change.type === "dimensions" && change.dimensions ? [[change.id, change.dimensions] as const] : [],
      );
      if (measured.length) {
        for (const [id, size] of measured) reported.current.set(id, size);
        const merge = (found: ReadonlyArray<readonly [string, Size]>) => (now: ReadonlyMap<string, Size>) =>
          sameSizes(now, new Map(found)) ? now : new Map([...now, ...found]);
        setSizes(merge(measured));
        const base = measurerRef.current()({ tight: false });
        setPlain(merge(measured.map(([id, size]) => [id, base.get(id) ?? size] as const)));
      }
      for (const change of changes) {
        if (
          change.type !== "position" ||
          !change.position ||
          change.dragging ||
          !activeId
        )
          continue;
        const { x, y, moved } = placingRef.current.stored(change.id, change.position);
        setLastChange(undefined);
        moves.current = moves.current
          .catch(() => undefined)
          .then(() =>
            invoke("maps.move", {
              ...address,
              mapId: activeId,
              nodeId: change.id,
              x,
              y,
            }),
          )
          .then((result) => {
            // Dropped on another concept, it slides off it.
            if (moved) motion.current.all = activeId;
            client.setQueryData(mapKey, result);
          })
          .catch(() => setNotice(t("map.editFailed")));
      }
    },
    [address, activeId, client],
  );
  // Starts a stopped build again from the step it reached, as Attività's Riprendi does. With a map on show, Pyxis at work
  // takes its place at once, as for a new map, until the build ends; if it fails, the map and the notice come back.
  async function resumeBuild() {
    if (!job) return;
    setBusy(true);
    setNotice("");
    setToolMissing(false);
    if (graph) setFresh(true);
    try {
      await invoke("jobs.resumeAll", { jobIds: [job.jobId] });
    } catch (err) {
      setFresh(false);
      if (isEngineMissing(err)) setToolMissing(true);
      else setNotice(t("map.generateFailed"));
      setBusy(false);
      return;
    }
    // The resume is accepted from here on, whatever the next read does. The stopped build the page holds ended and would be
    // taken for the end of the work just started, which would bring the old map back while the resumed build still runs.
    // So the page holds the build as it is now, and if that read fails, the stopped one marked as running again: the
    // polling then reads the real build.
    const running = await readBuild(job.jobId).catch(() => ({ ...job, state: "running" as const }));
    client.setQueryData(buildKey(job.jobId), running);
    setJobId(job.jobId);
    await client.invalidateQueries({ queryKey: ["map-build", scopeKey] });
    setBusy(false);
  }
  // Asks again for a build that failed, with its words, showing Pyxis at work in place as `resumeBuild` does.
  async function retryBuild() {
    if (graph) setFresh(true);
    await generateMaps();
  }
  // Gives up the build the line under the head offers again, as Chiudi does in Attività: nothing offers it after this.
  async function dismissBuild() {
    if (!job) return;
    // Chiudi and Riprova stay off until the request is answered, so a second click cannot dismiss the build twice or start it again.
    setBusy(true);
    setNotice("");
    try {
      await invoke("jobs.dismiss", { jobId: job.jobId });
    } catch {
      setNotice(t("map.dismissFailed"));
    } finally {
      // Done or not, the build is read again, so the line shows what is stored.
      await Promise.all([
        client.invalidateQueries({ queryKey: ["map-build", scopeKey] }),
        client.invalidateQueries({ queryKey: ["jobs"] }),
      ]);
      setBusy(false);
    }
  }
  // A stopped build asks again with the instruction it had, so it is picked up and not built anew without it.
  const retrying = Boolean(job && ["failed", "cancelled", "interrupted"].includes(job.state));
  // The scope's last build, still stored, failed, or stopped while a map is on show: the line under the head says how it
  // ended and offers it again, whenever the page opens. Without a map it shows only for a failed build, until Riprova
  // brings Pyxis at work in its place. A request that found nothing is Attività's "Cambia la richiesta", and says so on its own.
  const recoverable = Boolean(
    job &&
      (graph ? retrying : job.state === "failed" && !working) &&
      !building &&
      !nothingMatched &&
      !(job.state === "failed" && job.error === "map-nothing-matched"),
  );
  // `changing` is the student sending other words from the request on show, which that request gives way to.
  async function generateMaps(instruction = retrying ? (job?.instruction ?? "") : "", changing = false) {
    setBusy(true);
    setNotice("");
    setToolMissing(false);
    // A request that found nothing waits in Attività for the student to change it, so changing it takes it out there.
    const replaced = changing && nothingMatched ? job?.jobId : undefined;
    try {
      const result = await invoke("maps.generate", { ...address, ...(instruction ? { instruction } : {}) });
      // The request the page kept goes only now that the new one has started; a failure leaves it, with the words changed.
      leaveRequest();
      // The same words may be picked up by the same job, which then stays.
      if (replaced && result.jobId !== replaced)
        await invoke("jobs.dismiss", { jobId: replaced }).catch(() =>
          client.invalidateQueries({ queryKey: ["jobs-finished"] }),
        );
      // The page follows the job `maps.generate` returned. Its first read is in place before the page switches to it, so
      // the working state does not drop out for a frame.
      if (result.jobId)
        client.setQueryData(buildKey(result.jobId), await readBuild(result.jobId));
      setJobId(result.jobId);
      await client.invalidateQueries({ queryKey: listKey });
      await client.invalidateQueries({
        queryKey: ["map-build", scopeKey],
      });
    } catch (err) {
      setFresh(false);
      if (isEngineMissing(err)) setToolMissing(true);
      else setNotice(t("map.generateFailed"));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!starting || buildAsked.current || list.isPending || build.isPending) return;
    buildAsked.current = true;
    // The flag belongs to this arrival: going back to the page later, or reloading it, must not start a build again.
    // A refused claim means an earlier visit to this entry already asked; the page is just opened.
    if (!claimOnce(sessionOf(), "map-build", location.key)) {
      setStarting(false);
      return;
    }
    if (stillHere()) navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
    // Without an instruction the page builds only when the scope has no map and no build; with one, the request is
    // for a map of its own and core decides whether the same request is already under way.
    const own = wanted.current;
    if (!list.isError && !build.isError && (own || (!list.data?.length && !building))) {
      if (own && list.data?.length) setFresh(true);
      void generateMaps(own).finally(() => setStarting(false));
    } else setStarting(false);
  });
  // The view on screen as a picture. Main takes the window's own pixels, so the picture has the app's fonts, the links
  // and the theme as drawn; the canvas's tools are hidden for the frames the capture takes, and come back before the
  // save dialog opens.
  async function exportPng() {
    const element = canvas.current;
    if (!element) return;
    setBusy(true);
    setNotice("");
    try {
      const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      // The menu this was chosen from fades out over the top of the canvas; the picture waits until it is gone.
      for (let n = 0; n < 90 && document.querySelector(".ant-dropdown:not(.ant-dropdown-hidden)"); n++) await frame();
      element.toggleAttribute("data-exporting", true);
      let png: string;
      try {
        // The capture takes what the window shows, and a frame callback comes before its frame is drawn: on a slow
        // machine the picture still had the menu and the tools. An opacity animation is ready once its first frame is
        // on screen, and with it everything the page changed before. It runs on an empty element of its own, as an
        // animated canvas is drawn differently: a touch see-through, and on Windows with its text smoothed in grey.
        const mark = document.createElement("div");
        mark.style.cssText = "position: fixed; top: 0; left: 0; width: 1px; height: 1px; pointer-events: none";
        document.body.append(mark);
        try {
          await mark.animate({ opacity: [0.999, 1] }, { duration: 1000 }).ready;
        } finally {
          mark.remove();
        }
        await frame();
        const box = element.getBoundingClientRect();
        png = await window.pyxis.captureView({ x: box.x, y: box.y, width: box.width, height: box.height });
      } finally {
        element.removeAttribute("data-exporting");
      }
      const result = await window.pyxis.saveArtifact({
        filename: `${safeFileName(shownTitle, t("map.title"))}.png`,
        base64: png,
      });
      if (result === "saved") void message.success(t("export.saved"));
    } catch (error) {
      setNotice(t(saveErrorKey(error, "map.exportFailed")));
    } finally {
      setBusy(false);
    }
  }
  function rename() {
    if (selectedNode) {
      setLabel(selectedNode.label);
      setDialog("rename");
    }
  }
  /** The map as an indented outline, the text the flashcards are written from. */
  function outline() {
    const nodes = graph?.nodes ?? [];
    const lines: string[] = [];
    const walk = (id: string, depth: number) => {
      const node = nodes.find((n) => n.id === id);
      if (!node) return;
      lines.push(`${"  ".repeat(depth)}${depth ? "- " : ""}${node.label}`);
      for (const child of nodes.filter((n) => n.parent === id))
        walk(child.id, depth + 1);
    };
    if (root) walk(root.id, 0);
    return lines.join("\n");
  }
  function makeCards() {
    if (!graph) return;
    openMakeCards({
      text: outline(),
      origin: "map",
      planId,
      topicId,
      subject: subjectName,
      subjectId: scope.data?.subjectId ?? undefined,
      passageIds: [
        ...new Set(graph.nodes.flatMap((n) => n.sources ?? [])),
      ].slice(0, 1000),
    });
  }
  // Chiedi opens a new chat about the concept, with its place in the map and its sources as context.
  async function askAbout() {
    if (!selectedNode || !graph) return;
    const path: string[] = [];
    for (
      let node: typeof selectedNode | undefined = selectedNode;
      node && path.length <= graph.nodes.length;
      node = graph.nodes.find((n) => n.id === node!.parent)
    )
      path.unshift(node.label);
    setNotice("");
    try {
      const { chatId } = await invoke("chats.seed", {
        kind: "passage",
        title: selectedNode.label.slice(0, 120),
        body: path.join(" › ").slice(0, 20_000),
        sourceIds: nodeSources.length
          ? nodeSources.map((source) => source.sourceId)
          : undefined,
        planId,
        subject: subjectName,
      });
      navigate(`/ask/${chatId}`);
    } catch {
      setNotice(t("map.askFailed"));
    }
  }
  function aiEdit() {
    const asked = instruction.trim();
    if (!asked || !graph) return;
    const before = graph.nodes;
    void commit(
      async () => {
        setEditing(true);
        const result = await invoke("maps.edit", {
          ...address,
          mapId: activeId,
          instruction: asked,
        }).finally(() => setEditing(false));
        setInstruction("");
        const change = describeChange(before, result.nodes);
        setLastChange({
          mapId: activeId,
          text:
            change.kind === "added"
              ? t("map.lastAdded", {
                  label: titleText(change.label),
                  parent: titleText(change.parent),
                })
              : t("map.lastChanged"),
        });
        return result;
      },
      { keepChange: true },
    );
  }
  const undo = () =>
    void commit(() =>
      invoke("maps.undo", { ...address, mapId: activeId }),
    );
  const redo = () =>
    void commit(() =>
      invoke("maps.redo", { ...address, mapId: activeId }),
    );
  // The map on show, which a tile, the switcher or a finished build chose.
  const activeMap = list.data?.find((m) => m.id === activeId);
  const [renaming, setRenaming] = useState(false);
  // What a rename or a failed delete says, read out by screen readers.
  const [said, setSaid] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const dots = useRef<HTMLDivElement>(null);
  useEffect(() => setRenaming(false), [activeId]);
  // After a rename the title takes the focus back, once it is drawn again.
  const [titleFocus, setTitleFocus] = useState(false);
  useEffect(() => {
    if (!titleFocus || renaming) return;
    setTitleFocus(false);
    heading.current?.focus({ preventScroll: true });
  }, [titleFocus, renaming]);
  // A map still being written has no map to show yet; its menu offers only to delete it, which stops its build.
  const writingJob = working ? (jobId ?? (building ? job?.jobId : undefined)) : undefined;
  // A map asked for in words goes by its request until it has a name, as the working line says.
  const writingTitle = (writingJob ? job?.instruction?.trim() : undefined) || (ownName ?? t("map.title"));
  const backTo = (scope.data?.subjectId ?? params.subjectId)
    ? `/maps?subject=${encodeURIComponent(scope.data?.subjectId ?? params.subjectId ?? "")}`
    : "/maps";
  // The map goes by its name elsewhere once it has one; with nothing behind it, the way back leads to Mappe at its subject.
  const back = usePlace({
    name: list.data?.some((m) => m.id === activeId) ? { text: shownTitle } : null,
    parent: { to: backTo },
  });
  // Opened from its exam, the back control already leads there, so the line under the title only names the exam.
  const examIsBack = Boolean(back && planId && pageOf(back.to) === pageOf(`/plans/${planId}`));
  // A deleted map is no longer a place to go back to.
  const forgetMap = (mapId: string | undefined) => {
    const here = `${location.pathname}${location.search}`;
    forgetPlaces((path) => path === here || (mapId !== undefined && new URLSearchParams(path.split("?")[1]).get("map") === mapId));
  };
  // The map this page deleted itself and is leaving. The list then no longer has it, and that is not a link to a map
  // deleted since, which the effect below sends to Mappe with its notice.
  const deletedHere = useRef<string | undefined>(undefined);
  const actions = useMapActions({
    address,
    mapId: writingJob ? undefined : activeId,
    jobId: writingJob,
    title: writingJob ? writingTitle : title,
    state: { writing: Boolean(writingJob), busy: disabled },
    settle: () => moves.current.catch(() => undefined),
    exportView: writingJob ? undefined : () => void exportPng(),
    onRename: () => setRenaming(true),
    // The map is deleted here, so the delete never depends on a page the student may leave first. The way back then
    // leads on, and when it leads to Mappe it hands over a note so the tile shrinks where it was.
    onDeleted: () => {
      deletedHere.current = activeId;
      forgetMap(undefined);
      if (!back) return void navigate(backTo);
      if (!writingJob && pageOf(back.to) === "/maps") noteForArrival(back.to, location.pathname, { shrinkMap: activeId });
      back.go();
    },
  });
  // A right-click on the empty canvas opens the same menu at the pointer.
  const canvasMenu = useItemMenu({ menu: actions.menu, region: t("map.more"), disabled: !graph || fresh });
  // A concept keeps what a right-click or the menu key did on it, and the tools on the canvas keep theirs.
  const onCanvas = (target: EventTarget) => !(target instanceof Element && target.closest(".react-flow__node, .px-map-strip, .px-map-levels, .px-map-chip"));
  const canvasBind: typeof canvasMenu.bind = {
    onPointerDown: canvasMenu.bind.onPointerDown,
    onContextMenu: (event) => {
      if (onCanvas(event.target as EventTarget)) canvasMenu.bind.onContextMenu(event);
    },
    onKeyDown: (event) => {
      if (onCanvas(event.target as EventTarget)) canvasMenu.bind.onKeyDown(event);
    },
    onKeyUp: (event) => {
      if (onCanvas(event.target as EventTarget)) canvasMenu.bind.onKeyUp(event);
    },
  };
  // A link to a map that was deleted since lands on Mappe, which says so, rather than on another map of the scope. Only
  // while this page is the one the router shows: the read can come back after the student has left. The answer can also be
  // no while the page has not yet been drawn at a newer entry of its own, so the effect asks again once it has.
  useEffect(() => {
    if (openMap && list.isSuccess && !list.isFetching && !list.data.some((m) => m.id === openMap) && !jobId && deletedHere.current !== openMap && stillHere())
      navigate(backTo, { replace: true, state: { gone: true } });
  }, [openMap, list.isSuccess, list.isFetching, list.data, jobId, stillHere]);
  // Several maps of one topic, or of one subject, are told apart by what the student asked for each.
  const switcher: MenuProps | undefined =
    list.data && (list.data.length > 1 || (nothingMatched && list.data.length > 0))
      ? {
          items: list.data.map((m) => ({
            key: m.id,
            role: "menuitemradio",
            "aria-checked": m.id === activeId,
            icon: (
              <span className="px-item-menu-check" aria-hidden>
                {m.id === activeId ? <Icon name="check" size={15} /> : null}
              </span>
            ),
            label: (
              <span className="px-item-menu-choice" title={m.instruction ?? undefined}>
                <span>{requestName(m, t("map.whole"))}</span>
                <small>{titleText(m.title)}</small>
              </span>
            ),
            disabled,
          })),
          onClick: ({ key }) => pickMap(key),
        }
      : undefined;
  const scopeName = ownName ?? t("map.title");
  // The working state names the map being built, which is the scope's own name until the map has a title.
  const workingLine = t("map.buildingOf", { title: scopeName });
  // What the student asked for, in one quiet line under the working line, so they see the request was taken.
  // A retry shows the words it asks again with from the click, before its build is read.
  const workingAsk = building || (busy && fresh && retrying) ? job?.instruction : starting ? wanted.current : undefined;
  const change =
    lastChange && lastChange.mapId === activeId && graph?.undo
      ? lastChange
      : undefined;
  // The way back leads to Mappe at this map's subject, or to the whole list for the topic map of an exam with none.
  // A map being written goes by its topic or subject in the head, as its working line says; the confirmation names its
  // request, which tells it from the scope's other maps.
  // The head keeps its controls while another map of the scope loads, so the switcher keeps the focus it gave back.
  const hasMap = Boolean(activeMap) && !fresh && !working;
  return (
    <div className="px-map-page">
      <BackControl target={back} variant="page" />
      <header className="px-map-head">
        <div className="px-map-title-row">
          {renaming && activeId && graph && !fresh ? (
            <>
              {/* The page keeps its heading while the field takes its place on screen. */}
              <h1 className="visually-hidden">{shownTitle}</h1>
              <MapNameField
              className="px-map-name-title"
              address={address}
              mapId={activeId}
              value={title}
              onDone={(saved) => {
                setRenaming(false);
                if (saved) setSaid(t("map.renamed", { title: titleText(saved) }));
                // Focus goes back to the title, which a screen reader then reads with its new name.
                setTitleFocus(true);
              }}
              />
            </>
          ) : (
            // A double-click renames in place, like Rinomina in the menu, which is off while a map is written or busy.
            <h1
              ref={heading}
              tabIndex={-1}
              title={shownTitle}
              data-renamable={hasMap && !writingJob && !disabled ? "" : undefined}
              onDoubleClick={hasMap && !writingJob && !disabled ? () => setRenaming(true) : undefined}
            >
              {shownTitle}
            </h1>
          )}
          {switcher && hasMap && !renaming ? (
            <MenuButton
              menu={switcher}
              size="sm"
              align="start"
              className="px-map-switch"
              label={t("map.switchMaps", {
                scope: scopeName,
                current: requestName(activeMap ?? {}, t("map.whole")),
              })}
            >
              {requestName(activeMap ?? {}, t("map.whole"))}
            </MenuButton>
          ) : null}
        </div>
        <div className="px-map-actions" ref={dots}>
          {hasMap && !nothingMatched ? (
            <Button
              variant="secondary"
              size="sm"
              icon="layers"
              // The cards go under the map's subject, and a topic map's exam and topic, which come with the scope.
              disabled={!scope.data || !graph}
              onClick={makeCards}
              // A narrow head shows the short label; the name stays whole.
              aria-label={t("map.makeCards")}
              title={t("map.makeCards")}
            >
              <span className="px-map-cards-long">{t("map.makeCards")}</span>
              <span className="px-map-cards-short">{t("map.makeCardsShort")}</span>
            </Button>
          ) : null}
          {(hasMap && !nothingMatched) || writingJob ? (
            <MenuButton rightClick menu={actions.menu} label={t("map.more")} />
          ) : null}
        </div>
        <p className="px-map-sub">
          {scope.data?.planTitle && examIsBack ? (
            // The way back already leads to the exam, so its name is plain text here: one control per place.
            <span className="px-map-subject">
              <GraduationCap size={14} strokeWidth={1.75} aria-hidden />
              <span>{scope.data.planTitle}</span>
            </span>
          ) : scope.data?.planTitle ? (
            <RouterLink
              to={`/plans/${planId}`}
              aria-label={t("map.openExam", { title: scope.data.planTitle })}
            >
              <GraduationCap size={14} strokeWidth={1.75} aria-hidden />
              <span>{scope.data.planTitle}</span>
            </RouterLink>
          ) : subjectName ? (
            <span className="px-map-subject">
              <Library size={14} strokeWidth={1.75} aria-hidden />
              <span>{subjectName}</span>
            </span>
          ) : null}
          {scope.data && (scope.data.planTitle || subjectName) && graph && !fresh ? (
            <span aria-hidden>·</span>
          ) : null}
          {graph && !fresh ? <span>{t("map.hint")}</span> : null}
        </p>
      </header>
      <p className="visually-hidden" aria-live="polite">
        {said}
      </p>
      {actions.failed ? (
        <p className="small px-map-notice px-map-error" role="alert">
          {t("map.deleteFailed")}
        </p>
      ) : null}
      {building && graph && !fresh ? <Working className="px-map-notice" line={workingLine} /> : null}
      {notice ? (
        <p className="small px-map-notice" role="status">
          {notice}
        </p>
      ) : null}
      {toolMissing ? (() => {
        const missing = describeEngineError("engines.errors.engine-missing");
        return (
          <div className="px-map-notice px-map-recover">
            <Notice tone="warning" action={missing.action}>
              {missing.text}
            </Notice>
          </div>
        );
      })() : null}
      {recoverable && job && !toolMissing ? (() => {
        const errorKey = job.state === "failed" && job.error ? jobErrorKey(job.error) : undefined;
        const failure =
          job.state === "failed" && job.error && errorKey && errorKey !== "jobs.failedGeneral"
            ? describeEngineError(errorKey, jobErrorEngine(job.error))
            : undefined;
        // A build that failed for want of an AI tool says so in the shared sentence alone.
        const forTool = Boolean(failure) && isEngineMissing(job.error ?? "");
        return (
          // How the last build ended, as a notice with its way back: Riprova or Riprendi, and Chiudi, as in Attività.
          // A build that failed for want of an AI tool offers the way to connect one instead while none is connected,
          // since Riprova could not work, and Riprova once one is.
          <div className="px-map-notice px-map-recover">
            <Notice
              tone={job.state === "failed" && !forTool ? "danger" : job.state === "cancelled" ? "info" : "warning"}
              action={
                failure?.missing
                  ? failure.action
                  : {
                      label: t(job.state === "failed" ? "maps.retry" : "jobs.resume"),
                      disabled,
                      onClick: () => void (job.state === "failed" ? retryBuild() : resumeBuild()),
                    }
              }
              secondary={{ label: t("jobs.dismiss"), disabled, onClick: () => void dismissBuild() }}
              details={job.state === "failed" && job.error?.trim() ? job.error.trim().slice(0, 2000) : undefined}
            >
              {job.state === "failed"
                ? graph
                  ? failure
                    ? `${t("map.lastFailed")}. ${failure.text}`
                    : t("map.lastFailed")
                  : failure && forTool
                    ? failure.text
                    : failure
                      ? `${t("map.generateFailed")} ${failure.text}`
                      : t("map.generateFailed")
                : t(job.state === "cancelled" ? "map.stopped" : "map.lastInterrupted")}
            </Notice>
          </div>
        );
      })() : null}
      {map.isError || list.isError || scope.isError ? (
        <LoadError
          onRetry={() => {
            if (list.isError) void list.refetch();
            if (map.isError) void map.refetch();
            if (scope.isError) void scope.refetch();
          }}
        >
          {t("map.loadFailed")}
        </LoadError>
      ) : null}
      {list.data?.find((m) => m.id === activeId)?.grounding === "general" ? (
        <p className="meta px-map-notice">{t("map.general")}</p>
      ) : null}
      <div className="px-map-body">
      <div className="px-map-card">
        {working ? (
          <Working
            slot
            className="px-map-working"
            line={workingLine}
            detail={
              workingAsk ? (
                <span className="px-map-asked" title={workingAsk}>
                  {t("maps.asked", { text: workingAsk })}
                </span>
              ) : undefined
            }
          />
        ) : nothingMatched ? (
          <div className="px-map-empty">
            <h2 className="title-2" tabIndex={-1} ref={resultHeading}>
              {t("map.nothingMatched")}
            </h2>
            <p className="small">{t("map.nothingMatchedBody", { text: job?.instruction ?? "" })}</p>
            <form
              className="px-map-reask px-form-field"
              onSubmit={(event) => {
                event.preventDefault();
                // With maps to show, the working state replaces them until the new map is ready.
                if (graph) setFresh(true);
                void generateMaps(reask.trim(), true);
              }}
            >
              <label className="label" htmlFor="map-reask">
                {t("maps.instruction")} <span className="px-map-optional">{t("maps.optional")}</span>
              </label>
              <Input.TextArea
                id="map-reask"
                value={reask}
                maxLength={MAP_INSTRUCTION_MAX}
                autoSize={{ minRows: 2, maxRows: 6 }}
                placeholder={t("maps.instructionPlaceholder")}
                onChange={(event) => setReask(event.target.value)}
              />
              <Button type="submit" disabled={disabled}>
                {t("maps.create")}
              </Button>
            </form>
          </div>
        ) : !graph && job?.state === "cancelled" ? (
          <div className="px-map-empty">
            <h2 className="title-2">{t("map.stopped")}</h2>
            <p className="small">{t("map.stoppedBody")}</p>
            <Button disabled={disabled} onClick={() => void resumeBuild()}>
              {t("jobs.resume")}
            </Button>
          </div>
        ) : !graph ? (
          <div className="px-map-empty">
            <h2 className="title-2">
              {t({ topic: "map.empty", exam: "map.emptyExam", subject: "map.emptySubject" }[level])}
            </h2>
            <p className="small">
              {t({ topic: "map.emptyBody", exam: "map.emptyExamBody", subject: "map.emptySubjectBody" }[level])}
            </p>
            <Button disabled={disabled} onClick={() => void generateMaps()}>
              {t(level === "subject" ? "map.generateSubject" : "map.generate")}
            </Button>
          </div>
        ) : (
          <>
            <div className={shownMap === activeId ? "px-map-canvas" : "px-map-canvas is-opening"} ref={holdPage} {...canvasBind}>
              <ReactFlow<FlowNode>
                key={activeId}
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                proOptions={{ hideAttribution: true }}
                // Version 13 follows the system's colors and paints a dark canvas; the map's own colors come from the app.
                forceColorMode="light"
                edgeTypes={edgeTypes}
                edgesFocusable={false}
                minZoom={CANVAS_MIN_ZOOM}
                maxZoom={2}
                // Two fingers on a trackpad, or the wheel, move the map as far as they scroll; Shift turns the wheel
                // sideways. A pinch, which arrives as Ctrl with the wheel, zooms, and so does ⌘ on a Mac. React Flow's own
                // choice of key off the Mac is Ctrl, which zooms already.
                panOnScroll
                panOnScrollSpeed={1}
                zoomActivationKeyCode="Meta"
                nodesDraggable={!disabled}
                nodesConnectable={!disabled}
                elementsSelectable={!disabled}
                deleteKeyCode={null}
                onInit={(instance) => {
                  flow.current = instance;
                  setReady(activeId);
                }}
                onNodesChange={changes}
                onMoveEnd={(_, view) => setRest(view)}
                // The page does this itself (`onFocusCapture`): React Flow moves only to a concept that is wholly outside
                // the canvas, not to one cut at its edge or under the levels line.
                autoPanOnNodeFocus={false}
                onFocusCapture={(event) => {
                  const target = event.target as HTMLElement;
                  const id = target.closest<HTMLElement>(".react-flow__node")?.dataset.id;
                  const spot = spots.find(({ node }) => node.id === id);
                  if (spot && target.matches(":focus-visible")) bringIntoView(new Set([spot.node.id]), spot);
                  // Folding a branch leaves the selection as it was.
                  if (target.closest(".px-concept-fold")) return;
                  if (id) {
                    setSelected(id);
                  }
                }}
                onNodeClick={(_, node) => setSelected(node.id)}
                onPaneClick={() => {
                  setSelected(undefined);
                  setPaletteOpen(false);
                }}
                onConnect={(connection) =>
                  void patch([
                    {
                      op: "connect",
                      from: connection.source,
                      to: connection.target,
                    },
                  ])
                }
                onNodeDoubleClick={(_, node) => {
                  setSelected(node.id);
                  setLabel(node.data.label);
                  setDialog("rename");
                }}
                onKeyDown={(event) => {
                  if (
                    event.target instanceof HTMLInputElement ||
                    event.target instanceof HTMLTextAreaElement ||
                    (event.target instanceof HTMLElement &&
                      (event.target.isContentEditable ||
                        // A fold button keeps its own Enter and Delete; the node's shortcuts are for the node.
                        event.target.closest("button") ||
                        event.target.closest("math-field"))) ||
                    disabled
                  )
                    return;
                  if (event.key === "Enter" && selectedNode) {
                    event.preventDefault();
                    rename();
                  }
                  // A Mac keyboard's delete key sends Backspace.
                  if (
                    (event.key === "Delete" || event.key === "Backspace") &&
                    selectedNode?.parent
                  ) {
                    event.preventDefault();
                    void patch([{ op: "delete", id: selectedNode.id }]);
                  }
                }}
              >
                {levelsLine ? (
                  <LevelsLine
                    levels={levels}
                    concepts={graph.nodes.length}
                    whole={Boolean(opening.whole)}
                    onOpenAll={() => showAll(true)}
                    onBack={() => showAll(false)}
                  />
                ) : null}
                <OutOfView
                  placing={placing}
                  line={levelsLine}
                  rest={rest}
                  onMove={slideTo}
                  // The keyboard goes on from the tool that shows the whole map.
                  onLast={() => fitButton.current?.querySelector("button")?.focus({ preventScroll: true })}
                />
              </ReactFlow>
              {/* The tools that act on the whole canvas sit on it, at its bottom-right corner. */}
              <div className="px-map-strip" role="toolbar" aria-label={t("map.tools")}>
                <span className="visually-hidden" id={layoutLabel}>
                  {t("map.layout")}
                </span>
                <Segmented
                  label={layoutLabel}
                  value={graph.layout ?? "tree"}
                  disabled={disabled}
                  options={(["tree", "radial"] as const).map((layout) => ({ value: layout, label: t(`map.${layout}`) }))}
                  onChange={(layout) => {
                    if ((graph.layout ?? "tree") !== layout)
                      void commit(() => invoke("maps.layout", { ...address, mapId: activeId, layout }));
                  }}
                />
                <span className="px-map-strip-sep" aria-hidden />
                <IconButton icon="undo-2" size="sm" variant="ghost" label={t("map.undo")} disabled={disabled || !graph.undo} onClick={undo} />
                <IconButton icon="redo-2" size="sm" variant="ghost" label={t("map.redo")} disabled={disabled || !graph.redo} onClick={redo} />
                <span className="px-map-strip-sep" aria-hidden />
                <span ref={fitButton} className="px-map-strip-fit">
                  <IconButton icon="scan" size="sm" variant="ghost" label={t("map.fit")} onClick={() => fitMap()} />
                </span>
              </div>
              {canvasMenu.popup}
            </div>
            <footer className="px-map-foot">
              <div className="px-map-node" key={selectedNode?.id ?? ""}>
                {selectedNode ? (
                  <>
                    <b className="px-map-node-label">
                      <MathText text={withoutMarks(selectedNode.label)} />
                    </b>
                    <span className="px-map-node-sources">
                      {nodeSources.slice(0, 2).map((source) => (
                        <Button
                          key={source.sourceId}
                          variant="secondary"
                          size="sm"
                          icon="book-open"
                          expanded={
                            sourceOpen && source.passageId === openSourceAt?.passageId
                          }
                          onClick={(event) =>
                            openSource(source, event.currentTarget)
                          }
                        >
                          {source.page != null
                            ? t("map.sourcePage", {
                                title: source.title,
                                page: source.page,
                              })
                            : source.slide != null
                              ? t("map.sourceSlide", {
                                  title: source.title,
                                  slide: source.slide,
                                })
                              : source.picture != null
                                ? t("map.sourcePicture", {
                                    title: source.title,
                                    picture: source.picture,
                                  })
                                : source.title}
                        </Button>
                      ))}
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="message-circle"
                        onClick={() => void askAbout()}
                      >
                        {t("map.ask")}
                      </Button>
                    </span>
                    <div
                      className="px-map-tools"
                      role="toolbar"
                      aria-label={t("map.conceptTools")}
                    >
                      <IconButton
                        icon="plus"
                        size="sm"
                        variant="ghost"
                        label={t("map.add")}
                        disabled={disabled}
                        onClick={() => {
                          setLabel("");
                          setDialog("add");
                        }}
                      />
                      <IconButton
                        icon="pencil"
                        size="sm"
                        variant="ghost"
                        label={t("map.rename")}
                        disabled={disabled}
                        onClick={rename}
                      />
                      <IconButton
                        icon="link"
                        size="sm"
                        variant="ghost"
                        label={t("map.connect")}
                        disabled={disabled}
                        onClick={() => {
                          setTarget(undefined);
                          setDialog("connect");
                        }}
                      />
                      <IconButton
                        icon="palette"
                        size="sm"
                        variant="ghost"
                        label={t("map.recolor")}
                        disabled={disabled}
                        expanded={paletteOpen}
                        onClick={() => setPaletteOpen((v) => !v)}
                      />
                      <IconButton
                        icon="trash-2"
                        size="sm"
                        variant="ghost"
                        label={t("map.delete")}
                        disabled={disabled || !selectedNode.parent}
                        onClick={() =>
                          void patch([{ op: "delete", id: selectedNode.id }])
                        }
                      />
                      {paletteOpen ? (
                        <div
                          className="px-map-palette"
                          role="group"
                          aria-label={t("map.recolor")}
                        >
                          {fills.map((color) => (
                            <button
                              key={color}
                              type="button"
                              disabled={disabled}
                              aria-label={t(`map.colors.${color}`)}
                              title={t(`map.colors.${color}`)}
                              style={{
                                background: `var(--${color === "surface-raised" ? "map-node" : color})`,
                              }}
                              onClick={() => {
                                void patch([
                                  { op: "recolor", id: selectedNode.id, color },
                                ]);
                                setPaletteOpen(false);
                              }}
                            />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <span className="px-map-node-hint">{t("map.pickHint")}</span>
                )}
              </div>
              <div className="px-map-lower">
                {editing ? (
                  <span className="px-map-change" role="status">
                    {t("map.editing")}
                  </span>
                ) : change ? (
                  <span className="px-map-change" role="status">
                    {change.text}
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="undo-2"
                      disabled={disabled}
                      onClick={() => {
                        setLastChange(undefined);
                        undo();
                      }}
                    >
                      {t("map.undo")}
                    </Button>
                  </span>
                ) : null}
                <form
                  className="px-map-composer"
                  onSubmit={(event) => {
                    event.preventDefault();
                    aiEdit();
                  }}
                >
                  <Input
                    aria-label={t("map.instruction")}
                    placeholder={t("map.instructionPlaceholder")}
                    value={instruction}
                    maxLength={2000}
                    disabled={disabled}
                    onChange={(event) => setInstruction(event.target.value)}
                  />
                  <Button
                    type="submit"
                    disabled={disabled || !instruction.trim()}
                  >
                    {t("map.apply")}
                  </Button>
                </form>
              </div>
            </footer>
          </>
        )}
      </div>
      {/* The source panel beside the card, from the page's right edge. It is inert while closed or sliding out. */}
      <div
        ref={sourceSlot}
        className={sourceOpen ? "px-map-source is-open" : "px-map-source"}
        inert={!sourceOpen}
      >
        <aside
          ref={sourcePanel}
          className="px-map-source-panel"
          aria-labelledby={sourceTitleId}
          tabIndex={-1}
        >
          <div className="px-map-source-head">{sourceView.head}</div>
          <div className="px-map-source-body">{sourceView.body}</div>
        </aside>
      </div>
      </div>
      <Dialog
        open={dialog !== null}
        width="md"
        title={t(`map.${dialogKind}`)}
        onClose={() => setDialog(null)}
        actions={[
          {
            label: t(`map.${dialogKind}Confirm`),
            disabled: dialogKind === "connect" ? !target : !label.trim(),
            onClick: () => {
              const op: MapOp =
                dialogKind === "connect"
                  ? { op: "connect", from: selected!, to: target! }
                  : dialogKind === "rename"
                    ? { op: "rename", id: selected!, label: label.trim() }
                    : {
                        op: "add_node",
                        id: crypto.randomUUID(),
                        label: label.trim(),
                        parent: selected ?? root!.id,
                      };
              if (op.op === "add_node" && folded.has(op.parent)) {
                const ids = new Set(folded);
                ids.delete(op.parent);
                foldedByHand.current = true;
                setFold({ mapId: activeId, ids });
              }
              void patch([op]);
              setDialog(null);
            },
          },
        ]}
      >
        {dialogKind === "connect" ? (
          <Select
            aria-label={t("map.target")}
            style={{ width: "100%" }}
            value={target}
            onChange={setTarget}
            options={graph?.nodes
              .filter((n) => n.id !== selected)
              .map((n) => ({ label: spokenText(n.label, true), value: n.id }))}
          />
        ) : (
          <Input
            aria-label={t("map.nodeLabel")}
            value={label}
            maxLength={200}
            onChange={(event) => setLabel(event.target.value)}
          />
        )}
      </Dialog>
    </div>
  );
}
