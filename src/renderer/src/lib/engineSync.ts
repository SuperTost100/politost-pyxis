import type { QueryClient } from "@tanstack/react-query";

/**
 * What core's automatic engine choice (`engine.auto`) can change, by query key: the tools (`enginesQuery`), the engine
 * each feature runs on (`engineFeaturesQuery`, with the switched-off tasks under it), the student's choice
 * (`engineChoiceQuery`), the model names (`engineNamesQuery`) and each tool's roles. A screen that read the features
 * before the choice finished, such as one that decides whether a stored "no AI tool" failure can be retried, reads them
 * again.
 */
const AUTO_KEYS = [["engines"], ["engine-features"], ["engine-choice"], ["engine-names"], ["engine-roles"]];

/** Listens for `engine.auto` with `on` and marks what it changes as stale. Returns the way to stop listening. */
export function syncEngines(client: QueryClient, on: (name: "engine.auto", listener: () => void) => () => void): () => void {
  return on("engine.auto", () => {
    for (const queryKey of AUTO_KEYS) void client.invalidateQueries({ queryKey });
  });
}
