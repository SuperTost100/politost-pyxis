import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "antd";
import { SlidersHorizontal } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RequestOutput } from "@shared/ipc";
import {
  isInstallable,
  offersPage,
  type InstallableProvider,
} from "@shared/installers";
import { TOOL_NAMES } from "@shared/tool-names";
import {
  EngineNoticePanel,
  unacknowledged,
} from "../../components/EngineNotice";
import { EngineRow } from "../../components/EngineRow";
import { EngineUseChoice, engineBox } from "../../components/EngineUseChoice";
import { LocalModelCard, useLocalModel } from "../../components/LocalModel";
import { Notice } from "../../components/Notice";
import {
  engineStatus,
  keyStatus,
  manualChoice,
} from "../../lib/engineStatus";
import { useEngineNames } from "../../lib/useEngineNames";
import { invoke } from "../../lib/ipc";
import { useEngineSetup } from "../settings/useEngineSetup";
import { AiToolRow, type Tool } from "./AiToolRow";
import "../settings/EnginesPanel.css";

type Engine = RequestOutput<"engines.overview">[number];

/**
 * The AI tools setup offers, named after the account the student has rather than the program Pyxis runs (`TOOL_NAMES`,
 * the same names as in Settings): Codex is ChatGPT and Antigravity is Gemini.
 */
const tools: readonly Tool[] = [
  { engine: "claude", name: TOOL_NAMES.claude!, copy: "claude" },
  { engine: "codex", name: TOOL_NAMES.codex!, copy: "chatgpt" },
  { engine: "antigravity", name: TOOL_NAMES.antigravity!, copy: "gemini" },
];

/** The name setup shows for an engine: the tool's name for a CLI, the engine's own for an API key. */
function toolName(row: Pick<Engine, "id" | "name">): string {
  return tools.find((tool) => tool.engine === row.id)?.name ?? row.name;
}

/** What the page needs to know about the step: its buttons and title follow it. */
export type EnginesState = {
  /** Some engine is ready and confirmed, or the local model is on. Null until the engines are read. */
  ready: boolean | null;
  /** The notice of what leaves this computer waits for "I understand", which Continue waits for too. */
  notice: boolean;
  /** The tools that are connected, by name, for the title. */
  connected: string[];
  /** Every AI tool setup offers is already connected, so there is no other AI left to invite. */
  allConnected: boolean;
};

/**
 * The AI step of setup: one list with a row per tool and its real state. The picked row opens in place on the install
 * and the sign-in (`AiToolRow`), and with one tool connected the others are offered as a second. Under the list, what
 * leaves this computer, which the student confirms once a tool is connected. "Advanced" holds which engines Pyxis may
 * use, the model each one gets and the local model. The step never
 * calls a model: core picks the models (`engines.autoConfigure`). On a rerun (`again`) the engines the student already
 * set up stay as they are: Pyxis recomputes the automatic choices only if the set of ready engines changes while the
 * screen is open.
 */
export function EnginesStep({
  onState,
  again = false,
}: {
  onState: (state: EnginesState) => void;
  again?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const client = useQueryClient();
  const { overview, features, choice, choose, refresh } = useEngineSetup();
  const engineNames = useEngineNames();
  const [picked, setPicked] = useState<InstallableProvider | null>(null);
  const [advanced, setAdvanced] = useState<boolean | null>(null);
  const local = useLocalModel();
  const localOn = local.data?.enabled === true;
  const allowed = choice.data?.allowed ?? null;
  const rows = (overview.data ?? []).filter((row) => !row.disabled);
  const readyRows = rows.filter((row) => row.installed && row.loggedIn && !row.outdated);
  // The engines Pyxis will really use: ready, and left in by the student.
  const usable = readyRows.filter((row) => row.allowed);
  const cliRows = rows.filter(
    (row): row is Engine & { id: InstallableProvider } =>
      row.kind === "cli" && isInstallable(row.id),
  );
  const installedCli = cliRows.filter((row) => row.installed);
  // Every engine the student can tick: the CLIs and each API provider with a saved key (a rerun of setup can have one).
  const keys = useQuery({
    queryKey: ["engine-key-status"],
    queryFn: () => window.pyxis.keys.status(),
  });
  // Until the keys are read, "I choose" waits: a pick without the keyed API engines would drop them and their tasks.
  const manual = manualChoice(
    [...cliRows, ...rows.filter((row) => row.kind === "api")],
    keyStatus(keys),
  );
  const pickable = manual.rows;
  const usableKey = usable.map((row) => row.id).join(",");
  // One notice for every engine Pyxis may use, shown here so no task ever has to ask.
  const toAcknowledge = unacknowledged(rows);
  const noticeOpen = toAcknowledge.length > 0;
  // An installed engine that still needs a sign-in is most likely the one the student uses, so it is offered first.
  const signedOut =
    installedCli.find((row) => !row.loggedIn && row.allowed)?.id ?? null;
  const engine =
    picked ?? (overview.isSuccess && usable.length === 0 ? signedOut : null);
  const connected = (row: Engine | undefined) =>
    !!row && row.installed && row.loggedIn && !row.refused && !row.outdated;
  const connectedNames = tools
    .filter((tool) => connected(rows.find((row) => row.id === tool.engine)))
    .map((tool) => tool.name);
  // The picked row's sign-in is the step's primary action until an engine is ready.
  const pickPrimary = usable.length === 0 && !localOn && !noticeOpen;

  const ready = overview.isSuccess
    ? (usableKey !== "" || localOn) && toAcknowledge.length === 0
    : null;
  // The names travel as one string, so the page hears a change once rather than on every render.
  const connectedKey = connectedNames.join("\n");
  const allConnected = connectedNames.length === tools.length;
  useEffect(() => {
    onState({
      ready,
      notice: noticeOpen,
      connected: connectedKey ? connectedKey.split("\n") : [],
      allConnected,
    });
  }, [ready, noticeOpen, connectedKey, allConnected, onState]);

  const openedWith = useRef<string | null>(null);
  // Let core choose the models once the set of usable engines is known, and again when it changes.
  useEffect(() => {
    if (!overview.isSuccess) return;
    if (again) {
      openedWith.current ??= usableKey;
      if (usableKey === openedWith.current) return;
    }
    let live = true;
    void invoke("engines.autoConfigure", {})
      .then(() => {
        if (live)
          void client.invalidateQueries({ queryKey: ["engine-features"] });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [overview.isSuccess, usableKey, again, client]);

  const names = (list: string[]) =>
    new Intl.ListFormat(i18n.language.startsWith("it") ? "it" : "en-GB", {
      style: "long",
      type: "conjunction",
    }).format(list);
  let found: string | null = null;
  if (overview.isSuccess) {
    if (readyRows.length > 0) {
      found = t("onboarding.engines.found", {
        names: names(readyRows.map(toolName)),
      });
    } else if (installedCli.length > 0) {
      found = t("onboarding.engines.foundSignedOut", {
        names: names(installedCli.map(toolName)),
      });
    } else {
      found = t("onboarding.engines.foundNone");
    }
  }

  const named = (list: Engine[]) =>
    list.map((row) => ({ ...row, name: toolName(row) }));
  const openOffers = () =>
    void window.pyxis.openExternal(offersPage(i18n.language));
  const advancedOpen = advanced ?? (allowed !== null || localOn);
  const advancedId = useId();

  return (
    <div className="px-onboarding-engines">
      {overview.isPending ? (
        <p className="body" role="status">
          {t("engines.loading")}
        </p>
      ) : null}
      {overview.isError ? (
        <Notice tone="danger">{t("engines.loadFailed")}</Notice>
      ) : null}
      {/* The rows show the same thing; this line tells a screen reader what was found once the engines are read. */}
      <p className="visually-hidden" role="status">
        {found ?? ""}
      </p>
      {/* Kept through a reading that fails, so a sign-in under way is not dropped with its row. */}
      {overview.data ? (
        <>
          <ul className="px-ai-list" aria-label={t("onboarding.ai.listLabel")}>
            {tools.map((tool) => {
              const row = rows.find((item) => item.id === tool.engine);
              return (
                <AiToolRow
                  key={tool.engine}
                  tool={tool}
                  row={row}
                  done={connected(row)}
                  picked={engine === tool.engine}
                  others={connectedNames.length > 0}
                  primary={pickPrimary}
                  readAt={overview.dataUpdatedAt}
                  onPick={() => setPicked(tool.engine)}
                  onClose={() =>
                    // Only this row: another one may be signing in.
                    setPicked((now) => (now === tool.engine ? null : now))
                  }
                  onPlans={openOffers}
                  onChanged={refresh}
                />
              );
            })}
          </ul>
          <EngineNoticePanel
            waiting={named(toAcknowledge)}
            confirmed={named(
              usable.filter((row) => !toAcknowledge.includes(row)),
            )}
          />
        </>
      ) : null}
      {overview.isSuccess ? (
        <div className="px-onboarding-advanced">
          <Button
            type="text"
            className="px-onboarding-advanced-toggle"
            icon={<SlidersHorizontal size={16} aria-hidden />}
            aria-expanded={advancedOpen}
            aria-controls={advancedId}
            onClick={() => setAdvanced(!advancedOpen)}
          >
            {t("onboarding.ai.advanced")}
          </Button>
          {advancedOpen ? (
            <div
              className="px-onboarding-advanced-body px-grow"
              id={advancedId}
            >
              <EngineUseChoice
                allowed={allowed}
                rows={pickable.map((row) => ({ ...row, name: toolName(row) }))}
                keys={manual.state}
                onRetryKeys={() => void keys.refetch()}
                disabled={choose.isPending || choice.isPending}
                onChange={(next) => choose.mutate(next)}
              />
              <div
                className="engines-list"
                role="list"
                aria-label={t("onboarding.engines.listLabel")}
              >
                {pickable.map((row) => {
                  const status = engineStatus(row);
                  return (
                    <div role="listitem" key={row.id}>
                      <EngineRow
                        kind={row.kind}
                        name={toolName(row)}
                        model={
                          row.outdated
                            ? t("engines.outdatedLine", { name: toolName(row) })
                            : engineNames.modelsLine(
                                row.id,
                                features.data,
                                row.refusedModels,
                                row.allowed,
                              )
                        }
                        status={status.tone}
                        statusText={t(status.label)}
                        use={engineBox(
                          allowed,
                          row.id,
                          (next) => choose.mutate(next),
                          choose.isPending,
                        )}
                      />
                    </div>
                  );
                })}
              </div>
              <p className="small engines-hint">
                {t(
                  allowed === null
                    ? "onboarding.engines.autoHint"
                    : "onboarding.engines.chosenHint",
                )}
              </p>
              <LocalModelCard place="onboarding" />
              <p className="small px-onboarding-note">
                {t("onboarding.ai.apiKeyLater", {
                  section: t("settings.pages.engines"),
                })}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
