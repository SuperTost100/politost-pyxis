import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { RequestOutput } from "@shared/ipc";
import { engineErrorView, quotaReset } from "./engineErrorView";
import { engineFeaturesQuery, enginesQuery } from "./queries";
import { limitBack } from "./toolOrder";

export { errorProvider, isEngineMissing } from "./engineErrorView";

/**
 * The text of an engine error and, for a refused sign-in, a "Sign in to …" action that opens that engine's sign-in in
 * Settings › AI engines. A model the subscription refused gets "Choose another model", which opens that page. A tool
 * out of requests is named, with when they are back if Pyxis knows (the error's `until`, or the tool's row as Settings
 * reads it), and gets "Choose another tool", which opens that page too. With no
 * tool connected, every screen gets the same sentence and "Connect a tool", which opens that page too; `missing` tells
 * the screen to offer that in place of trying again, which cannot work. Once a tool is connected, a failure stored from
 * before says it can run now and offers nothing, so the screen shows its own Riprova. `params` are the message's own values for
 * every other error. A popover passes `go`, its own way to leave, so it closes before the page changes.
 */
export function useEngineError(go?: (to: string) => void) {
  const { t, i18n } = useTranslation();
  // Dialogs such as Make cards render outside the router, so the default goes through the router itself. Its navigate
  // runs the page's leave guard, which a change of the address's hash would skip. The router is read when the action
  // runs, since it imports the pages that use this hook.
  const navigate = go ?? ((to: string) => void import("../app/router").then(({ router }) => router.navigate(to)));
  const client = useQueryClient();
  // Core runs AI work when it has a default engine, which it records as soon as a tool is connected (selectionFor).
  const features = useQuery(engineFeaturesQuery);
  const connectedNow = Boolean(features.data?.default);
  return (
    key: string,
    provider?: string,
    params: Record<string, unknown> = {},
  ): { text: string; action?: { label: string; onClick: () => void }; missing?: boolean } => {
    const rows = client.getQueryData<RequestOutput<"engines.overview">>(
      enginesQuery.queryKey,
    );
    const row = rows?.find((item) => item.id === provider);
    // A request's error carries the reset core marked when it failed; a tools list read after that replaces it.
    const until = quotaReset(params, row, client.getQueryState(enginesQuery.queryKey)?.dataUpdatedAt);
    const view = engineErrorView(key, provider, row?.name, connectedNow, until);
    const text = t(view.key, {
      ...params,
      ...view.params,
      ...(view.until ? { back: limitBack(t, i18n.language, view.until).text } : {}),
    });
    if (view.connect)
      return {
        text,
        missing: true,
        action: { label: t("engines.connectTool"), onClick: () => navigate("/settings/engines") },
      };
    if (view.chooseTool)
      return {
        text,
        action: { label: t("engines.chooseTool"), onClick: () => navigate("/settings/engines") },
      };
    if (view.chooseModel)
      return {
        text,
        action: {
          label: t("engines.chooseModel"),
          onClick: () => navigate("/settings/engines"),
        },
      };
    if (!view.signIn) return { text };
    return {
      text,
      action: {
        label: t("engines.signInTo", { name: view.params.name }),
        onClick: () => navigate(`/settings/engines?signIn=${view.signIn}`),
      },
    };
  };
}
