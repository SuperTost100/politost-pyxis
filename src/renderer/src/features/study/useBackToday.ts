import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { RequestInput } from "@shared/ipc";
import { dateFormat } from "../../lib/dates";
import { invoke } from "../../lib/ipc";

type Only = Extract<RequestInput<"study.dueLater">, { scope: "everywhere" }>["only"];

/**
 * When the next flashcard of an exam or a subject comes back later today, as "15:30", for a page whose count of due
 * cards is `none`: a card answered a moment ago is due again in a few minutes, so there is something to review today.
 * Null when none does, and undefined while that is read. At that time the count, read under `counted`, is read again.
 */
export function useBackToday(only: Only, none: boolean, counted: QueryKey): string | null | undefined {
  const { i18n } = useTranslation();
  const client = useQueryClient();
  const later = useQuery({
    queryKey: ["back-today", only],
    enabled: none,
    // Read with the count and never shown from before it.
    gcTime: 0,
    queryFn: () => invoke("study.dueLater", { scope: "everywhere", only }),
  });
  const at = later.data?.later[0]?.at;
  useEffect(() => {
    if (!none || at === undefined) return;
    const timer = window.setTimeout(
      () => void Promise.all([counted, ["back-today", only]].map((queryKey) => client.invalidateQueries({ queryKey }))),
      Math.max(0, at - Date.now()) + 500,
    );
    return () => window.clearTimeout(timer);
  }, [none, at]);
  if (later.isPending) return none ? undefined : null;
  return at === undefined ? null : dateFormat(i18n.language, { hour: "numeric", minute: "2-digit" })(at);
}
