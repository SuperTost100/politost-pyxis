import { runTurn, type EngineResult } from "../engine/funnel";
import type { GenerateInput } from "../engine/generate";

/**
 * The engine call with each passage id the model miscopied by a character or two written as the id it was given.
 * Passage ids are UUIDv7s that share their first characters, and a model writing at low effort miscopies one now and
 * then; the schema would refuse the whole reply for it and ask again, at the price of a second call.
 */
export function snappingPassageIds(run: GenerateInput["run"], ids: readonly string[]): typeof runTurn {
  return async (call) => snapPassageIds(await (run ?? runTurn)(call), ids);
}

/** The result with every quoted string that is one or two characters off exactly one of `ids` written as that id. */
export function snapPassageIds<T extends Pick<EngineResult, "text" | "structured">>(result: T, ids: readonly string[]): T {
  const known = new Set(ids);
  const snap = (json: string) =>
    json.replace(/"([^"\\]{30,40})"/g, (quoted, value: string) => {
      if (known.has(value)) return quoted;
      const near = ids.filter((id) => editDistance(value, id) <= 2);
      return near.length === 1 ? `"${near[0]}"` : quoted;
    });
  return {
    ...result,
    text: snap(result.text),
    ...(result.structured === undefined ? {} : { structured: JSON.parse(snap(JSON.stringify(result.structured))) }),
  };
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}
