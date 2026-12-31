import type Database from "better-sqlite3";
import { latestDocument } from "./documents";

export type PassageLocator = {
  chapter?: number;
  paragraph?: string;
  page?: number;
  slide?: number;
  /** A picture of a Word file or deck read by OCR: its number among the file's pictures. */
  picture?: number;
  /** The heading of the passage in a text or Word file. */
  heading?: string;
};

export type PassageHit = {
  id: string;
  sourceId: string;
  text: string;
  sectionPath: string | null;
  locator: PassageLocator;
};

export type Embedder = (text: string) => Float32Array;

let modelEmbed:
  | ((text: string, signal?: AbortSignal) => Promise<Float32Array | null>)
  | undefined;
export function setRetrievalModel(embed: typeof modelEmbed): void {
  modelEmbed = embed;
}

/** The local model's vector for a short text, or null when the model is unavailable. */
export async function embedWithModel(
  text: string,
  signal?: AbortSignal,
): Promise<Float32Array | null> {
  return modelEmbed ? modelEmbed(text, signal) : null;
}

/**
 * The embedder for searches of this one query: the one given, or the local model's vector for it, computed once so
 * several searches of the same text share it. Undefined when there is neither.
 */
export async function queryEmbedder(
  query: string,
  embed: Embedder | null | undefined,
  signal?: AbortSignal,
): Promise<Embedder | null | undefined> {
  if (embed !== undefined || !modelEmbed) return embed;
  const vector = await modelEmbed(`query: ${query}`, signal);
  return vector ? () => vector : null;
}

export async function retrieveWithModel(
  db: Database.Database,
  query: string,
  options?: {
    sourceIds?: string[];
    /** Search the whole Library as well as `sourceIds`, which then only adds sources outside it (a chat's attachments). */
    withLibrary?: boolean;
    limit?: number;
    embed?: Embedder | null;
    signal?: AbortSignal;
    /** The vector distance a hit must be within to count as relevant, VECTOR_COVERED_MAX_DISTANCE by default. */
    nearDistance?: number;
  },
) {
  return retrieve(db, query, {
    ...options,
    embed: await queryEmbedder(query, options?.embed, options?.signal),
  });
}

/** The passage columns a hit is made from. */
export type PassageRow = {
  id: string;
  source_id: string | null;
  text: string;
  section_path: string | null;
  locator_json: string | null;
};

type Row = PassageRow & { rank: number };

/** Passages this near (L2 on normalized e5 vectors) join the fused ranking. Recall only; coverage uses the stricter bound below. */
const VECTOR_MAX_DISTANCE = 0.8;
/**
 * SRC-23: the best vector alone calls a question covered at or under this L2 distance (cosine about 0.82).
 * ponytail: measured, not tuned to a target. With the pinned multilingual-e5-small on 3 small sources, short passages and
 * 1,400-character chunks (`retrieve-real-model.test.ts`): same-language related questions in Italian and English
 * landed at 0.37-0.58, obviously unrelated ones (cooking, history, sport, marketing, geography) at 0.66-0.75, so 0.60
 * splits those with room on both sides. The old 0.8 admitted all of them. Limits: a question in the other language than
 * the source (0.59-0.67) and a neighbouring subject (maths asked of a physics source, 0.59-0.66) fall in the same
 * band, so the former can read as "not covered" and the latter as covered. A larger source probably pulls unrelated
 * questions nearer (not measured). Chat no longer stops on this flag: it sends the passages found and the model decides which to cite. The flag only widens a follow-up's search.
 */
const VECTOR_COVERED_MAX_DISTANCE = 0.6;

export function fuseRanks(lists: string[][], k = 60): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id]) => id);
}

function trimToBudget(
  hits: PassageHit[],
  maxTokens = 12_000,
): PassageHit[] {
  const kept: PassageHit[] = [];
  let tokens = 0;
  for (const hit of hits) {
    const cost = Math.max(1, Math.ceil(hit.text.length / 4));
    if (kept.length > 0 && tokens + cost > maxTokens) break;
    kept.push(hit);
    tokens += cost;
  }
  return kept;
}

const STOP = new Set([
  "che",
  "cos",
  "cosa",
  "come",
  "il",
  "lo",
  "la",
  "i",
  "gli",
  "le",
  "un",
  "una",
  "di",
  "del",
  "della",
  "dei",
  "the",
  "what",
  "how",
  "and",
  "per",
  "con",
  "non",
  "ancora",
  "sulla",
  "sullo",
  "sulle",
  "sul",
  "su",
  "spiega",
  "explain",
  "again",
  "about",
  "tell",
  "me",
  "definition",
  "definizione",
]);

/** A word long enough to name something: three letters, or two with a capital after the first, as pH, UV or AI. */
function namesSomething(word: string): boolean {
  return word.length >= 3 || (word.length === 2 && /\p{Lu}/u.test(word[1]!));
}

/**
 * The eight words a keyword search looks for. Each line of the query gives one in turn, so a query made of several texts
 * (the opening of each file of a message) searches them all, not only the first one's words.
 */
export function contentWords(query: string): string[] {
  const lines = query.split("\n").map((line) => line.match(/\p{L}[\p{L}\p{N}]*/gu) ?? []);
  const kept = lines.map((words) => words.filter((word) => namesSomething(word) && !STOP.has(word.toLocaleLowerCase("it"))));
  const from = kept.some((words) => words.length > 0) ? kept : lines;
  const taken: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; taken.length < 8 && from.some((words) => index < words.length); index += 1)
    for (const words of from) {
      const word = words[index];
      if (word === undefined || seen.has(word.toLocaleLowerCase("it"))) continue;
      seen.add(word.toLocaleLowerCase("it"));
      taken.push(word);
    }
  return taken.slice(0, 8);
}

/**
 * The words of a query that name a topic: its content words without the stop words and the words in `skip`. Unlike
 * `contentWords` it has no fallback, so a query made only of such words has none.
 */
export function topicWords(query: string, skip: ReadonlySet<string>): string[] {
  return (query.match(/\p{L}[\p{L}\p{N}]*/gu) ?? []).filter((word) => {
    const lower = word.toLocaleLowerCase("it");
    return namesSomething(word) && !STOP.has(lower) && !skip.has(lower);
  });
}

export function hitOf(row: PassageRow): PassageHit {
  return {
    id: row.id,
    sourceId: row.source_id ?? "",
    text: row.text,
    sectionPath: row.section_path,
    locator: row.locator_json
      ? (JSON.parse(row.locator_json) as PassageLocator)
      : {},
  };
}

/**
 * The passages a search may return: those of `sourceIds`, or with no ids every Library passage. With `withLibrary` it is
 * the student's whole material, the Library and the files their exams study (a plan file's copies are kept out of the
 * Library), plus the given ids. Passages with no source (none are written today) count as the Library's.
 */
function scopeClause(sourceIds: string[] | undefined, withLibrary: boolean): { sql: string; params: string[] } {
  const ids = sourceIds ?? [];
  const listed = ids.length > 0 ? `p.source_id IN (${ids.map(() => "?").join(", ")})` : "";
  if (ids.length > 0 && !withLibrary) return { sql: ` AND ${listed}`, params: ids };
  const exams = withLibrary ? " OR p.source_id IN (SELECT source_id FROM plan_sources WHERE role = 'material')" : "";
  return {
    sql: ` AND (p.source_id IS NULL OR s.library = 1${exams}${listed ? ` OR ${listed}` : ""})`,
    params: ids,
  };
}

function lexical(
  db: Database.Database,
  query: string,
  sourceIds?: string[],
  withLibrary = false,
): Row[] {
  const words = contentWords(query);
  if (words.length === 0) return [];
  const match = words
    .map((word) => `"${word.replaceAll('"', "")}"`)
    .join(" OR ");
  const scope = scopeClause(sourceIds, withLibrary);
  return db
    .prepare(
      `SELECT p.id, p.source_id, p.text, p.section_path, p.locator_json,
              bm25(passages_fts) AS rank
       FROM passages_fts
       JOIN passages p ON p.rowid = passages_fts.rowid
       LEFT JOIN sources s ON s.id = p.source_id
       WHERE passages_fts MATCH ?${scope.sql}
         AND (p.source_id IS NULL OR s.status NOT IN ('removed', 'failed', 'cancelled', 'interrupted'))
         AND (
           p.source_id IS NULL
           OR p.document_id = ${latestDocument("p.source_id")}
         )
       ORDER BY rank
       LIMIT 30`,
    )
    .all(match, ...scope.params) as Row[];
}

function vectorHits(
  db: Database.Database,
  embed: Embedder,
  query: string,
  sourceIds?: string[],
  withLibrary = false,
  nearDistance = VECTOR_COVERED_MAX_DISTANCE,
): { ids: string[]; near: string[]; bestDistance: number | null } {
  const vector = embed(`query: ${query}`);
  const bytes = Buffer.from(
    vector.buffer,
    vector.byteOffset,
    vector.byteLength,
  );
  // Scope before KNN ranking. Filtering a global top 30 can hide all scoped hits.
  const scope = scopeClause(sourceIds, withLibrary);
  // The scope already keeps only live, latest-version passages in the chosen sources, so each hit only needs its ID.
  const rows = db
    .prepare(
      `SELECT p.id, v.distance FROM (
         SELECT passage_rowid, distance FROM passages_vec
         WHERE embedding MATCH ? AND k = 30 AND passage_rowid IN (
           SELECT p.rowid FROM passages p LEFT JOIN sources s ON s.id = p.source_id
           WHERE (p.source_id IS NULL OR s.status NOT IN ('removed', 'failed', 'cancelled', 'interrupted'))${scope.sql}
           AND (p.source_id IS NULL OR p.document_id = ${latestDocument("p.source_id")}))
       ) v
       JOIN passages p ON p.rowid = v.passage_rowid
       ORDER BY v.distance`,
    )
    .all(bytes, ...scope.params) as Array<{
    id: string;
    distance: number;
  }>;
  const ids = rows
    .filter((row) => row.distance <= VECTOR_MAX_DISTANCE)
    .map((row) => row.id);
  const near = rows
    .filter((row) => row.distance <= nearDistance)
    .map((row) => row.id);
  return { ids, near, bestDistance: rows[0]?.distance ?? null };
}

/**
 * `relevant` lists the hits that pass the bar `covered` is made of: a lexical match with enough of the question's words,
 * or a vector at or under VECTOR_COVERED_MAX_DISTANCE. The rest are near enough to rank, not to count as on topic.
 */
export function retrieve(
  db: Database.Database,
  query: string,
  options?: { sourceIds?: string[]; withLibrary?: boolean; limit?: number; embed?: Embedder | null; nearDistance?: number },
): { hits: PassageHit[]; covered: boolean; usedVectors: boolean; relevant: string[] } {
  const limit = options?.limit ?? 8;
  const withLibrary = options?.withLibrary ?? false;
  const lexicalRows = lexical(db, query, options?.sourceIds, withLibrary);
  const byId = new Map(lexicalRows.map((row) => [row.id, hitOf(row)]));
  const lists = [lexicalRows.map((row) => row.id)];
  let usedVectors = false;
  let bestDistance: number | null = null;
  const onTopic = new Set<string>();
  if (options?.embed) {
    const vectors = vectorHits(db, options.embed, query, options.sourceIds, withLibrary, options.nearDistance);
    bestDistance = vectors.bestDistance;
    for (const id of vectors.near) onTopic.add(id);
    const vectorNear =
      bestDistance != null && bestDistance <= VECTOR_MAX_DISTANCE;
    if (vectorNear) {
      usedVectors = true;
      lists.push(vectors.ids);
      const missing = vectors.ids.filter((id) => !byId.has(id));
      if (missing.length > 0) {
        const placeholders = missing.map(() => "?").join(", ");
        const extra = db
          .prepare(
            `SELECT id, source_id, text, section_path, locator_json, 0 AS rank
             FROM passages WHERE id IN (${placeholders})`,
          )
          .all(...missing) as Row[];
        for (const row of extra) byId.set(row.id, hitOf(row));
      }
    }
  }
  // SRC-23: inspect raw BM25 and term coverage, before rank fusion.
  const words = [
    ...new Set(
      contentWords(query).map((word) =>
        word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase(),
      ),
    ),
  ];
  for (const row of lexicalRows) {
    const tokens = new Set(
      row.text
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .match(/\p{L}[\p{L}\p{N}]*/gu) ?? [],
    );
    const matches = words.filter((word) => tokens.has(word)).length;
    if (-row.rank >= 1e-7 && matches >= Math.max(1, Math.ceil(words.length * 0.4))) onTopic.add(row.id);
  }
  const lexicalOk = lexicalRows.some((row) => onTopic.has(row.id));
  const vectorOk =
    bestDistance != null && bestDistance <= VECTOR_COVERED_MAX_DISTANCE;
  const covered = options?.embed ? lexicalOk || vectorOk : lexicalOk;
  const hits = trimToBudget(
    fuseRanks(lists)
      .map((id) => byId.get(id))
      .filter((hit): hit is PassageHit => hit != null),
  ).slice(0, limit);
  return { hits, covered, usedVectors, relevant: hits.filter((hit) => onTopic.has(hit.id)).map((hit) => hit.id) };
}
