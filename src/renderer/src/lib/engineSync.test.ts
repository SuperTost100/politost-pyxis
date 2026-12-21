import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { syncEngines } from "./engineSync";

describe("syncEngines", () => {
  it("reads the tools, features, choice, names and roles again when core's automatic choice finishes", () => {
    const client = new QueryClient();
    // The keys of enginesQuery, engineFeaturesQuery and the switched-off tasks under it, engineChoiceQuery, engineNamesQuery
    // and one tool's roles.
    const keys = [["engines"], ["engine-features"], ["engine-features", "off"], ["engine-choice"], ["engine-names"], ["engine-roles", "claude"]];
    for (const key of keys) client.setQueryData(key, {});
    client.setQueryData(["plans"], []);
    const listeners = new Map<string, () => void>();
    const off = syncEngines(client, (name, listener) => {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    });
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    listeners.get("engine.auto")!();
    for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    // Nothing else is read again.
    expect(client.getQueryState(["plans"])?.isInvalidated).toBe(false);
    off();
    expect(listeners.size).toBe(0);
  });
});
