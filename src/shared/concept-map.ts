import { z } from "zod";
/**
 * The most concepts and links one map holds. A part of long material gives up to 25 concepts, and all the parts of one
 * request join into a single map, so the limit leaves room for many parts.
 */
export const MAP_LIMITS = { nodes: 2000, edges: 4000 } as const;
/** The longest instruction a student gives a map: how to build one (`maps.generate`) or what to change in one (`maps.edit`). */
export const MAP_INSTRUCTION_MAX = 2000;
const id = z.string().min(1).max(160);
const label = z.string().trim().min(1).max(500);
export const mapColors = [
  "surface-raised",
  "primary-soft",
  "mastery-soft",
  "star-soft",
  "danger-soft",
] as const;
const node = z.object({
  id,
  label,
  parent: id.nullable(),
  // Where the concept is in the map's layout. Only a concept the student dragged (`pinned`) keeps it: the page and the
  // export work out the place of any other.
  x: z.number().finite(),
  y: z.number().finite(),
  pinned: z.boolean(),
  /** Where the student dragged it in the other layout, the one the map is not in now. */
  other: z.object({ x: z.number().finite(), y: z.number().finite() }).optional(),
  color: z
    .string()
    .regex(
      /^(?:surface-raised|primary-soft|mastery-soft|star-soft|danger-soft|#[a-fA-F0-9]{6})$/,
    )
    .optional(),
  sources: z.array(id).max(500).optional(),
});
const edge = z.object({
  from: id,
  to: id,
  label: z.string().max(160).optional(),
});
/**
 * One step between two states of a map: the concepts and links that are new or different after it, each with its place in
 * the list, and the ones that are gone.
 */
const listStep = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    put: z.array(z.object({ at: z.number().int().nonnegative(), item })).max(MAP_LIMITS.edges),
    drop: z.array(z.string().max(400)).max(MAP_LIMITS.edges),
  });
const mapStep = z.object({
  layout: z.enum(["tree", "radial"]),
  nodes: listStep(node),
  edges: listStep(edge),
});
export const conceptGraphSchema = z.object({
  layout: z.enum(["tree", "radial"]),
  nodes: z.array(node).max(MAP_LIMITS.nodes),
  edges: z.array(edge).max(MAP_LIMITS.edges),
  undo: z
    .object({
      nodes: z.array(node).max(MAP_LIMITS.nodes),
      edges: z.array(edge).max(MAP_LIMITS.edges),
      layout: z.enum(["tree", "radial"]).optional(),
    })
    .nullable(),
  redo: z
    .object({
      nodes: z.array(node).max(MAP_LIMITS.nodes),
      edges: z.array(edge).max(MAP_LIMITS.edges),
      layout: z.enum(["tree", "radial"]).optional(),
    })
    .nullable()
    .optional(),
  /** The steps back from `undo`, oldest first, and on from `redo`, furthest first. A map without them has one step. */
  past: z.array(mapStep).optional(),
  future: z.array(mapStep).optional(),
});
export const mapOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_node"), id, label, parent: id }),
  z.object({ op: z.literal("rename"), id, label }),
  z.object({ op: z.literal("delete"), id }),
  z.object({
    op: z.literal("connect"),
    from: id,
    to: id,
    label: z.string().max(160).optional(),
  }),
  z.object({ op: z.literal("disconnect"), from: id, to: id }),
  z.object({ op: z.literal("recolor"), id, color: z.enum(mapColors) }),
]);
export const mapSummarySchema = z.object({
  id,
  title: label,
  passageCount: z.number().int().nonnegative(),
  grounding: z.enum(["sources", "general"]).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  /** What the student asked for when they had the map built; maps made without a request have none. */
  instruction: z.string().optional(),
});
export type ConceptGraph = z.infer<typeof conceptGraphSchema>;
export type MapStep = z.infer<typeof mapStep>;
export type MapOp = z.infer<typeof mapOpSchema>;
export type MapSummary = z.infer<typeof mapSummarySchema>;
/** The most branches, and concepts on a branch, that a map's tile draws. */
export const MAP_SHAPE = { branches: 6, leaves: 4 } as const;

/**
 * Which maps a request is about: a topic of an exam (`topicId`, with its `planId` or without it), a whole exam
 * (`planId` alone) or a whole subject (`subjectId` alone). A topic also names its subject, which core ignores, since
 * the topic's exam decides it.
 */
const mapAddressBase = z.object({
  subjectId: id.optional(),
  planId: id.optional(),
  topicId: id.optional(),
});
type AddressFields = z.infer<typeof mapAddressBase>;
const namesMaps = (value: AddressFields) =>
  Boolean(value.topicId) || Boolean(value.subjectId) !== Boolean(value.planId);
/** A map request's input: the address and the request's own fields, checked to name a topic, an exam or a subject. */
export function mapAddressInput<T extends z.ZodRawShape>(fields: T) {
  return mapAddressBase
    .extend(fields)
    .refine((value) => namesMaps(value as AddressFields), {
      message: "A map needs a topic, or one of an exam or a subject",
    });
}
export const mapAddressSchema = mapAddressInput({});
export type MapAddress = z.infer<typeof mapAddressSchema>;

/** A map in the Maps section, with its subject, exam and topic. An exam's map has no topic, a subject's no exam either. */
export const mapEntrySchema = z.object({
  id,
  title: z.string(),
  planId: z.string().nullable(),
  planTitle: z.string().nullable(),
  topicId: z.string().nullable(),
  topicTitle: z.string().nullable(),
  subjectId: z.string().nullable(),
  subjectName: z.string().nullable(),
  nodeCount: z.number().int().nonnegative(),
  /** How many concepts sit under each branch of the root, for the tile's small drawing of the map. */
  shape: z.array(z.number().int().nonnegative().max(MAP_SHAPE.leaves)).max(MAP_SHAPE.branches),
  grounding: z.enum(["sources", "general"]),
  /** What the student asked for when they had the map built, null for a map made without a request. */
  instruction: z.string().nullable(),
});
export type MapEntry = z.infer<typeof mapEntrySchema>;
