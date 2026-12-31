import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { RequestOutput } from "../../../shared/ipc";
import { invoke } from "./ipc";
import { refreshPlan } from "./refreshPlan";

/** Puts a file of an exam into the Library and takes it out again, then reads again what shows either. */
export function useExamLibrary(planId: string) {
  const client = useQueryClient();
  return useMemo(() => {
    const refresh = () =>
      Promise.all([
        refreshPlan(client, planId),
        ...["sources", "subjects", "source-details"].map((key) => client.invalidateQueries({ queryKey: [key] })),
      ]);
    return {
      add: (sourceId: string): Promise<RequestOutput<"plans.toLibrary">> => invoke("plans.toLibrary", { planId, sourceId }),
      take: (sourceId: string) => invoke("plans.fromLibrary", { planId, sourceId }),
      refresh,
    };
  }, [client, planId]);
}

/** The message a failed request carries, or the general one. */
export const messageKeyOf = (error: unknown): string =>
  error && typeof error === "object" && "messageKey" in error ? String(error.messageKey) : "errors.internal";
