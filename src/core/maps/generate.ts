import type Database from "better-sqlite3";
import { z } from "zod";
import { uuidv7 } from "../../shared/ids";
import { IpcError } from "../../shared/ipc";
import { MAP_INSTRUCTION_MAX, MAP_LIMITS, mapOpSchema } from "../../shared/concept-map";
import { generate, type GenerateInput } from "../engine/generate";
import {
  contentLanguage,
  languageName,
  planLanguage,
  promptProvenance,
  systemPrompt,
} from "../engine/prompts";
import { selectionFor, type StoredSelection } from "../engine/selection";
import type { Runner } from "../jobs/runner";
import { aboutPlan } from "../study/jobAbout";
import {
  applyOps,
  layoutGraph,
  shortHistory,
  validateGraph,
  type ConceptGraph,
} from "./graph";
import {
  listMaps,
  deleteMap,
  readStoredMap,
  storeMap,
  type StoredMap,
} from "./store";
import { mergeGraphs } from "./merge";
import { spokenText } from "../../shared/spoken-math";
import { isTopicScope, requireScope, type MapScope } from "./scope";
import { examPassages, MAP_READ, subjectPassages } from "./subject-sources";

type Input = MapScope;
type Passage = { id: string; text: string; section: string };
type Part = { title: string; passages: Passage[] };
/** What a part's model call gave, kept in the job until every part is read and the parts join into one map. */
type Built = {
  passageIds: string[];
  /** Null when a part of a focused request answered that it has nothing for the request. */
  graph: ConceptGraph | null;
  provider: string;
  model: string;
};
type Params = {
  input: Input;
  parts: Part[];
  selection: StoredSelection;
  language: string;
  /** How many parts are read; the next one is `parts[next]`. */
  next: number;
  /** The ID the finished map gets, so a resumed build writes the same map. Jobs saved before one map per request have none. */
  mapId?: string;
  /** The read parts, in order. Jobs saved before one map per request have none. */
  built?: Built[];
  /** What the student asked for ("only the theorems, with proofs"), trimmed and never empty. It goes to every part's call. */
  instruction?: string;
  /**
   * The map's own title and root, for a map asked for in a chat on one topic of a subject ("Dinamica" under Fisica 1).
   * Without it the map takes the topic's or subject's name.
   */
  title?: string;
};
/**
 * How much of a topic one call reads, as much as any map's call (`MAP_READ`). A chapter fits in one, so its map has one
 * hierarchy with every concept in it once; parts that are read apart repeat each other's concepts and cannot link to them.
 */
const PART_CHARS = MAP_READ.chars;
/** What a map is made of. A request without an instruction needs at least eight concepts; one with it may be smaller. */
function mapShape(minNodes: number) {
  return z.object({
    /** What an exam on the material asks about, listed before the nodes so that none is forgotten. Not stored. */
    concepts: z.array(z.string().max(300)).max(120),
    nodes: z
      .array(
        z.object({
          id: z.string().min(1).max(160),
          label: z.string().trim().min(1).max(500),
          parent: z.string().nullable(),
          sources: z.array(z.string()).max(24),
        }),
      )
      .min(minNodes)
      .max(90),
    /**
     * "full statement | n2 -> n9: label". As objects, the model gave most of them a key of its own invention after a long list of nodes,
     * and the tool then had the whole map written again.
     */
    edges: z.array(z.string().max(1000)).max(150),
  });
}
type Generated = z.infer<ReturnType<typeof mapShape>>;
/** The concepts and the label of a written link; the statement before them only makes the model say it in full first. */
function readLink(written: string, known: ReadonlySet<string>): { from: string; to: string; label: string } {
  for (const match of written.matchAll(/([^\s|]+)\s*(?:->|→)\s*([^\s|:]+)\s*:/g))
    if (known.has(match[1]!) && known.has(match[2]!))
      return {
        from: match[1]!,
        to: match[2]!,
        // The canvas draws a link's label as plain text.
        label: spokenText(written.slice(match.index + match[0].length), true).slice(0, 160),
      };
  return { from: "", to: "", label: "" };
}
/**
 * The concepts with a branch and a child of the same name made one: under "Glycolysis", "Glycolysis: splits glucose" is
 * the branch itself, so the branch takes the child's label, sources and children. `into` gives the concept each child
 * became.
 */
function foldRepeats(nodes: Generated["nodes"]): { nodes: Generated["nodes"]; into: Map<string, string> } {
  const name = (label: string) => label.split(":")[0]!.trim().toLowerCase();
  const kept = new Map(nodes.map((node) => [node.id, { ...node }]));
  const into = new Map<string, string>();
  // An answer with an ID given twice is refused later, as it was written.
  if (kept.size !== nodes.length) return { nodes, into };
  for (const node of nodes) {
    const child = kept.get(node.id)!;
    const parent = child.parent === null ? undefined : kept.get(child.parent);
    if (!parent || parent === child || parent.parent === null || parent.label.includes(":") || name(parent.label) !== name(child.label)) continue;
    parent.label = child.label;
    parent.sources = [...parent.sources, ...child.sources].slice(0, 24);
    kept.delete(child.id);
    into.set(child.id, parent.id);
    // What this child had taken in before goes where it goes.
    for (const [from, to] of into) if (to === child.id) into.set(from, parent.id);
    for (const other of kept.values()) if (other.parent === child.id) other.parent = parent.id;
  }
  return { nodes: [...kept.values()], into };
}
/**
 * The answer as a graph. The slips that need no second call are settled here: a source the model was not given is
 * dropped, a concept that cites nothing takes the sources of the concepts under it, and a link between concepts that is
 * unreadable or unlabelled, points at itself, is given twice or names a concept that is not there is left out. `ids`
 * holds the passage ID behind each short one the model saw.
 */
function graphOf(value: Generated, ids: ReadonlyMap<string, string>): ConceptGraph {
  const folded = foldRepeats(value.nodes);
  const nodes = folded.nodes.map((node) => ({
    ...node,
    sources: [...new Set(node.sources.flatMap((id) => ids.get(id) ?? []))],
    x: 0,
    y: 0,
    pinned: false,
  }));
  // Children come after their parents in most answers, so the last concepts are settled first.
  for (const node of [...nodes].reverse())
    if (!node.sources.length)
      node.sources = [...new Set(nodes.filter((child) => child.parent === node.id).flatMap((child) => child.sources))].slice(0, 24);
  const parents = new Map(nodes.map((node) => [node.id, node.parent]));
  const edges: ConceptGraph["edges"] = nodes.flatMap((node) => (node.parent ? [{ from: node.parent, to: node.id }] : []));
  const seen = new Set<string>();
  const given = new Set(value.nodes.map((node) => node.id));
  for (const written of value.edges) {
    const link = readLink(written, given);
    const [from, to] = [link.from, link.to].map((id) => folded.into.get(id) ?? id) as [string, string];
    const label = link.label;
    const pair = JSON.stringify([from, to].sort());
    if (from === to || !parents.has(from) || !parents.has(to) || !label || seen.has(pair)) continue;
    if (parents.get(from) === to) continue;
    seen.add(pair);
    const own = edges.find((known) => known.from === from && known.to === to);
    if (own) own.label = label;
    else edges.push({ from, to, label });
  }
  return { layout: "tree", undo: null, nodes, edges };
}
/** The instruction as a request carries it: trimmed, with an empty one meaning none, and no longer than an edit's. */
function cleanInstruction(instruction: string | undefined): string | undefined {
  const text = instruction?.trim();
  if (text && text.length > MAP_INSTRUCTION_MAX) throw new Error("map-instruction");
  return text || undefined;
}
export function prepareMaps(db: Database.Database, input: Input, instruction?: string): Params {
  requireScope(db, input);
  const text = cleanInstruction(instruction);
  const params = isTopicScope(input)
    ? prepareTopicMap(db, input)
    : "planId" in input
      ? prepareExamMap(db, input, text)
      : prepareSubjectMap(db, input, text);
  return text ? { ...params, instruction: text } : params;
}
function prepareTopicMap(db: Database.Database, input: Input & { planId: string; topicId: string }): Params {
  const topic = db
    .prepare(
      "SELECT t.title, p.content_language AS language FROM topics t JOIN plans p ON p.id = t.plan_id WHERE t.id = ? AND p.id = ?",
    )
    .get(input.topicId, input.planId) as {
    title: string;
    language: string | null;
  };
  const rows = db
    .prepare(
      "SELECT p.id, p.text, p.section_path FROM topic_passages tp JOIN passages p ON p.id = tp.passage_id WHERE tp.topic_id = ? ORDER BY p.created_at, p.id",
    )
    .all(input.topicId) as Array<{
    id: string;
    text: string;
    section_path: string | null;
  }>;
  const units = rows.flatMap((row) => {
    const result: Passage[] = [];
    for (let at = 0; at < row.text.length; at += 8000)
      result.push({
        id: row.id,
        text: row.text.slice(at, at + 8000),
        section: row.section_path ?? topic.title,
      });
    if (!result.length)
      result.push({
        id: row.id,
        text: "",
        section: row.section_path ?? topic.title,
      });
    return result;
  });
  const parts: Part[] = [];
  let current: Passage[] = [],
    size = 0;
  const push = () => {
    if (current.length)
      parts.push({
        title: current[0]!.section,
        passages: current,
      });
    current = [];
    size = 0;
  };
  for (const unit of units) {
    if (current.length && size + unit.text.length > PART_CHARS) push();
    current.push(unit);
    size += unit.text.length;
  }
  push();
  if (!parts.length)
    parts.push({ title: topic.title, passages: [] });
  // One part is the whole topic, so its root is the topic; the model names the root of each of several parts itself.
  if (parts.length === 1) parts[0]!.title = topic.title;
  return {
    input,
    parts,
    selection: selectionFor(db, "map"),
    language: contentLanguage(db, topic.language),
    next: 0,
    mapId: uuidv7(),
    built: [],
  };
}
/**
 * A request gets one map. A topic's material may be read in several parts, which join into that one map afterwards. A
 * whole subject, as a whole exam, gets its map built in one call from passages spread over all its sources (`subjectPassages`). The
 * profile's content language is used, since a subject has no exam that sets one.
 */
function prepareSubjectMap(db: Database.Database, input: { subjectId: string }, instruction?: string): Params {
  const name = db.prepare("SELECT name FROM subjects WHERE id = ?").pluck().get(input.subjectId) as string;
  // A request in words reads the passages that name them first (`subjectPassages`).
  return overview(db, input, name, subjectPassages(db, input.subjectId, instruction, MAP_READ), contentLanguage(db));
}
/** A whole exam's map, read from its study material (`examPassages`) as a subject's is from its own, in the exam's language. */
function prepareExamMap(db: Database.Database, input: { planId: string }, instruction?: string): Params {
  const plan = db.prepare("SELECT title, content_language AS language FROM plans WHERE id = ?").get(input.planId) as {
    title: string;
    language: string | null;
  };
  return overview(db, input, plan.title, examPassages(db, input.planId, instruction, MAP_READ), contentLanguage(db, plan.language));
}
/** A map built in one call. */
function overview(db: Database.Database, input: Input, title: string, passages: Passage[], language: string): Params {
  return {
    input,
    parts: [{ title, passages }],
    selection: selectionFor(db, "map"),
    language,
    next: 0,
    mapId: uuidv7(),
    built: [],
  };
}
async function buildPart(
  part: Part,
  params: Params,
  title: string,
  position: number,
  run?: GenerateInput["run"],
  signal?: AbortSignal,
) {
  // The model sees and writes back p1, p2, ... instead of a passage's 36-character ID.
  const passageIds = [...new Set(part.passages.map((passage) => passage.id))];
  const short = new Map(passageIds.map((id, index) => [id, `p${index + 1}`]));
  const ids = new Map([...short].map(([id, alias]) => [alias, id]));
  const check = (value: Generated, ctx: z.RefinementCtx) => {
    const graph = graphOf(value, ids);
    try {
      validateGraph(graph);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "Nodes need one root, unique IDs, valid parents and an acyclic tree",
      });
      return;
    }
    const cited = new Set(graph.nodes.flatMap((node) => node.sources ?? []));
    // A map made on request may leave out what the request does not ask for. One without leaves out examples and asides,
    // but a map that cites less than half of the passages has skipped material.
    if (!params.instruction && cited.size < passageIds.length / 2)
      ctx.addIssue({
        code: "custom",
        message: `The nodes cite ${cited.size} of ${passageIds.length} passages. Cover the material from the first passage to the last`,
      });
    if (passageIds.length && graph.nodes.some((node) => !node.sources?.length))
      ctx.addIssue({
        code: "custom",
        message: "Each grounded node needs source passages",
      });
  };
  // A request with an instruction may find nothing for it in this part, so its answer is either a (possibly small) map
  // or an explicit "nothing". The answer sits under `result` because a strict structured-output schema needs an object
  // at its root. A request without one keeps the plain schema: every part must give a map of at least eight concepts.
  // `kind` comes first in the map's shape: Codex and the OpenAI API decode a strict schema in its key order, and a model
  // that opens with {"kind": could otherwise only go on as "nothing", so every focused request came back empty there.
  const schema = params.instruction
    ? z.object({
        result: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("map"), ...mapShape(2).shape }).superRefine(check),
          z.object({ kind: z.literal("nothing") }),
        ]),
      })
    : mapShape(8).superRefine(check);
  const result = await generate({
    selection: params.selection,
    run,
    signal,
    schema,
    system: systemPrompt("map.generate", {
      contentLanguage: languageName(params.language),
    }),
    // The topic's title always goes in. Several parts add which one this is, and the model then names its root for what
    // the part covers, since the root becomes a main branch of the map with that title.
    prompt: JSON.stringify({
      title,
      ...(params.parts.length > 1 ? { part: position + 1, of: params.parts.length } : {}),
      ...(params.instruction ? { instruction: params.instruction } : {}),
      // A section's name goes in with its first passage only.
      passages: part.passages.map((passage, index) => ({
        id: short.get(passage.id),
        ...(passage.section === part.passages[index - 1]?.section ? {} : { section: passage.section }),
        text: passage.text,
      })),
    }),
  });
  const answer = params.instruction
    ? (result.data as { result: { kind: "map" | "nothing" } & Partial<Generated> }).result
    : (result.data as Generated);
  if ("kind" in answer && answer.kind === "nothing")
    return { passageIds: [], graph: null, provider: result.provider, model: result.model };
  const graph = graphOf(answer as Generated, ids);
  return {
    // A map made on request lists only the passages its concepts cite.
    passageIds: params.instruction
      ? passageIds.filter((id) => graph.nodes.some((node) => node.sources?.includes(id)))
      : passageIds,
    graph,
    provider: result.provider,
    model: result.model,
  };
}
/** The topic's, exam's or subject's own name, which the finished map's root and title take. */
function scopeTitle(db: Database.Database, input: Input): string {
  return (
    isTopicScope(input)
      ? db.prepare("SELECT title FROM topics WHERE id = ?").pluck().get(input.topicId)
      : "planId" in input
        ? db.prepare("SELECT title FROM plans WHERE id = ?").pluck().get(input.planId)
        : db.prepare("SELECT name FROM subjects WHERE id = ?").pluck().get(input.subjectId)
  ) as string;
}
/** Joins the parts that gave a map; a part of a focused request that found nothing is left out. */
function joinParts(db: Database.Database, params: Params, built: Built[]): StoredMap {
  const title = params.title ?? scopeTitle(db, params.input);
  const given = built.filter((part): part is Built & { graph: ConceptGraph } => part.graph !== null);
  const passageIds = [...new Set(given.flatMap((part) => part.passageIds))];
  return {
    id: params.mapId!,
    title,
    passageIds,
    graph: layoutGraph(
      mergeGraphs(
        title,
        given.map((part) => part.graph),
      ),
    ),
    provider: given[0]!.provider,
    model: given[0]!.model,
    prompt: promptProvenance("map.generate"),
    grounding: passageIds.length ? "sources" : "general",
    ...(params.instruction ? { instruction: params.instruction } : {}),
  };
}
export function registerMapJobs(
  db: Database.Database,
  runner: Runner,
  run?: GenerateInput["run"],
): void {
  runner.register("map-build", {
    about: (params) => aboutScope(db, (params as Params).input),
    // The scope, so the jobs list can open the map page of a request that found nothing: `map:<subjectId>`,
    // `map:<planId>:<topicId>`, or `map:<planId>:` for a whole exam.
    ref: (params) => {
      const input = (params as Params).input;
      if (isTopicScope(input)) return `map:${input.planId}:${input.topicId}`;
      return "planId" in input ? `map:${input.planId}:` : `map:${input.subjectId}`;
    },
    retryParams: (params) => ({ ...(params as Params), selection: selectionFor(db, "map") }),
    jobClass: "model-cli",
    steps: [
      {
        name: "maps",
        label: "jobs.maps",
        async run(ctx) {
          const params = ctx.params as Params;
          // A job saved before one map per request has parts stored as maps of their own; it reads every part again.
          if (!params.built || !params.mapId) {
            params.built = [];
            params.mapId = uuidv7();
            params.next = 0;
          }
          const title = params.title ?? scopeTitle(db, params.input);
          while (params.next < params.parts.length) {
            ctx.signal.throwIfAborted();
            const built = await buildPart(
              params.parts[params.next]!,
              params,
              title,
              params.next,
              run,
              ctx.signal,
            );
            ctx.signal.throwIfAborted();
            params.built.push(built);
            params.next++;
            ctx.setParams(params);
          }
          ctx.signal.throwIfAborted();
          // Every part of a focused request found nothing for it: no map is stored, and the build ends saying so. A retry
          // reads nothing again, since the parts are done; other words are another request.
          if (params.built.every((part) => part.graph === null)) throw new Error("map-nothing-matched");
          storeMap(db, params.input, joinParts(db, params, params.built));
          return true;
        },
      },
    ],
  });
}
/** What the jobs list says a map build is about: the exam and topic, the exam, or the subject. */
function aboutScope(db: Database.Database, input: Input) {
  if (isTopicScope(input)) return aboutPlan(db, input.planId, input.topicId);
  if ("planId" in input) return aboutPlan(db, input.planId);
  const subject = db.prepare("SELECT name FROM subjects WHERE id = ?").pluck().get(input.subjectId) as
    | string
    | undefined;
  return subject ? { topic: subject } : {};
}
/**
 * Starts the build of a map a chat asked for: one topic of a subject, which is both the map's instruction and its title.
 * It is always a new build, since the chat's result follows this one job; a build of the same words from Mappe is left
 * alone. Returns the job and the map's id, which the finished build stores.
 */
export function startChatMap(
  db: Database.Database,
  runner: Runner,
  subjectId: string,
  topic: string,
  /** Passages of files outside the subject, read in place of the subject's own when there are any. */
  passages: Passage[] = [],
): { jobId: string; mapId: string } {
  const params: Params = { ...prepareMaps(db, { subjectId }, topic), title: topic, ...(passages.length ? { parts: [{ title: topic, passages }] } : {}) };
  return { jobId: runner.start("map-build", params), mapId: params.mapId! };
}
/** The map builds of one scope: what the scope does not name, its jobs do not name either. Takes `scopeValues`. */
const SCOPE_BUILDS = `kind = 'map-build' AND json_extract(params_json, '$.input.planId') IS ?
  AND json_extract(params_json, '$.input.topicId') IS ? AND json_extract(params_json, '$.input.subjectId') IS ?`;
function scopeValues(input: Input): (string | null)[] {
  return [
    "planId" in input ? input.planId : null,
    isTopicScope(input) ? input.topicId : null,
    "subjectId" in input ? input.subjectId : null,
  ];
}
/**
 * The scope's newest map-build job, as `columns`, or the scope's job `jobId` when one is given. `instruction` narrows it to the builds that were asked for with that instruction ("" for none);
 * left out, any build counts.
 */
function latestBuild<T>(
  db: Database.Database,
  input: Input,
  columns: string,
  instruction?: string,
  jobId?: string,
): T | undefined {
  // Without a job named, a build the student gave up (cleared from Attività, or the build of a map they deleted) is not
  // the scope's build any more: the page does not offer to resume it, and a new request starts afresh.
  const asked =
    (instruction === undefined ? "" : " AND COALESCE(json_extract(params_json, '$.instruction'), '') = ?") +
    (jobId === undefined ? " AND NOT (dismissed <> 0 AND state <> 'succeeded')" : " AND id = ?");
  const extra = [...(instruction === undefined ? [] : [instruction]), ...(jobId === undefined ? [] : [jobId])];
  return db
    .prepare(`SELECT ${columns} FROM jobs WHERE ${SCOPE_BUILDS}${asked} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(...scopeValues(input), ...extra) as T | undefined;
}
/**
 * Starts the build of a request. A request without an instruction gets one map per topic or subject: an earlier build of
 * the scope is returned, or retried or resumed when it stopped. A request with an instruction asks for a different map,
 * so a build that finished does not answer it and a new map is added next to the others; only a build still waiting or
 * running for the same scope and the same instruction is the same request, and one that stopped is picked up again.
 */
export function enqueueMaps(
  db: Database.Database,
  runner: Runner,
  input: Input,
  instruction?: string,
) {
  requireScope(db, input);
  const text = cleanInstruction(instruction);
  const existing = latestBuild<{ id: string; state: string; mapId: string | null }>(
    db,
    input,
    "id, state, json_extract(params_json, '$.mapId') AS mapId",
    text ?? "",
  );
  const maps = listMaps(db, input);
  // A finished build answers a plain request only while its map is there: once the student deleted it, a new one is built.
  const answered =
    existing?.state === "succeeded" &&
    !text &&
    (existing.mapId ? maps.some((map) => map.id === existing.mapId) : maps.length > 0);
  if (existing && (existing.state !== "succeeded" || answered)) {
    if (existing.state === "failed" || existing.state === "cancelled")
      runner.retry(existing.id);
    else if (existing.state === "interrupted") runner.resume(existing.id);
    return { jobId: existing.id, maps };
  }
  const params = prepareMaps(db, input, text);
  const jobId = runner.start("map-build", params);
  return { jobId, maps };
}
export async function editMap(
  db: Database.Database,
  input: Input & { mapId?: string; instruction: string },
  run?: GenerateInput["run"],
  signal?: AbortSignal,
) {
  const stored = readStoredMap(db, input, input.mapId);
  if (!stored) throw new Error("map-missing");
  if (!input.instruction.trim() || input.instruction.length > MAP_INSTRUCTION_MAX)
    throw new Error("map-instruction");
  const schema = z
    .object({ ops: z.array(mapOpSchema).min(1).max(50) })
    .superRefine((value, ctx) => {
      try {
        applyOps(stored.graph, value.ops);
      } catch {
        ctx.addIssue({
          code: "custom",
          message:
            `Patch refers to invalid IDs, removes the root, or exceeds the ${MAP_LIMITS.nodes}-node limit`,
        });
      }
    });
  const result = await generate({
    selection: selectionFor(db, "map"),
    run,
    signal,
    schema,
    system: systemPrompt("map.edit", {
      contentLanguage: "planId" in input
        ? planLanguage(db, input.planId)
        : contentLanguage(db),
    }),
    prompt: JSON.stringify({
      instruction: input.instruction,
      // The places a concept has in the other layout are no use to the model.
      graph: { ...shortHistory(stored.graph), nodes: stored.graph.nodes.map(({ other: _other, ...node }) => node), undo: null, redo: null },
    }),
  });
  // The student may have moved, renamed or undone something while the model wrote. The model's operations name nodes
  // by id, so they are applied to the map as it is now; that keeps the student's changes and puts the edit on top.
  return db.transaction(() => {
    const current = readStoredMap(db, input, stored.id);
    if (!current) throw editConflict();
    let next: ConceptGraph;
    try {
      next = applyOps(
        current.graph,
        (result.data as z.infer<typeof schema>).ops,
      );
    } catch {
      throw editConflict();
    }
    storeMap(db, input, { ...current, graph: next });
    return next;
  })();
}
/** The map changed while the model was editing, in a way the edit no longer fits (a node it names is gone). */
function editConflict() {
  return new IpcError("map-edit-conflict", "map.editConflict");
}

/**
 * Deletes one map of the scope and gives up every build of it, so a build still writing it or stopped on the way stops
 * and leaves Attività, and none can bring it back. `jobId` names a map still being written, which has no map yet: its
 * build's map is the one deleted. Says whether a stored map was removed.
 */
export function deleteMapAndBuilds(
  db: Database.Database,
  runner: Runner,
  input: Input,
  target: { mapId?: string; jobId?: string },
): boolean {
  requireScope(db, input);
  const build = target.jobId
    ? latestBuild<{ mapId: string | null }>(db, input, "json_extract(params_json, '$.mapId') AS mapId", undefined, target.jobId)
    : undefined;
  const mapId = target.mapId ?? build?.mapId ?? undefined;
  const builds = db
    .prepare(`SELECT id FROM jobs WHERE ${SCOPE_BUILDS} AND state <> 'succeeded' AND (id = ? OR json_extract(params_json, '$.mapId') = ?)`)
    .pluck()
    .all(...scopeValues(input), target.jobId ?? null, mapId ?? null) as string[];
  // The builds stop first: a running one checks its signal right before it stores the map, so it never stores it now.
  for (const id of builds) runner.discard(id);
  // A map already gone counts as deleted: the student wanted it gone, and it is.
  return mapId ? deleteMap(db, input, mapId) : false;
}
/**
 * How a map build is going: the build `jobId` when the page asks for one (the job `maps.generate` returned, which is not
 * always the scope's newest), else the scope's newest. `mapId` is the map a finished build stored; builds that finish in
 * another order than they started add their maps in that order, so the last map of the scope is not this build's.
 */
export function mapBuild(db: Database.Database, input: Input, jobId?: string) {
  requireScope(db, input);
  const row = latestBuild<{
    jobId: string;
    state: string;
    progress: number;
    stepLabel: string | null;
    error: string | null;
    instruction: string | null;
    mapId: string | null;
  }>(
    db,
    input,
    "id AS jobId, state, CASE WHEN state = 'succeeded' THEN 1 ELSE COALESCE(1.0 * json_extract(params_json, '$.next') / NULLIF(json_array_length(params_json, '$.parts'), 0), progress) END AS progress, step_label AS stepLabel, error, json_extract(params_json, '$.instruction') AS instruction, CASE WHEN state = 'succeeded' THEN json_extract(params_json, '$.mapId') END AS mapId",
    undefined,
    jobId,
  );
  return row ?? null;
}
