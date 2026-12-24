import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { EngineProvider } from "@shared/limits";
import { invoke } from "../lib/ipc";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";
import "./EngineNotice.css";

const vendors: Record<EngineProvider, string> = {
  claude: "Anthropic",
  "anthropic-api": "Anthropic",
  codex: "OpenAI",
  "openai-api": "OpenAI",
  antigravity: "Google",
};

/** An engine that is ready and whose notice has not been read yet, or was read before it named the student's results. */
export type NoticeEngine = { id: string; name: string; acknowledged: boolean; current?: boolean };

/**
 * Ready engines the student lets Pyxis use and has not confirmed the notice for, or confirmed only before it named the
 * student's results. One left out never needs it.
 */
export function unacknowledged<
  T extends NoticeEngine & {
    installed: boolean;
    loggedIn: boolean;
    outdated?: boolean;
    allowed?: boolean;
  },
>(rows: readonly T[] | undefined): T[] {
  return (rows ?? []).filter(
    (row) =>
      row.installed &&
      row.loggedIn &&
      !row.outdated &&
      row.allowed !== false &&
      (!row.acknowledged || row.current === false),
  );
}

/**
 * Records the acknowledgement for every listed engine in one call. The notice appears at setup, in Settings and once at
 * launch, never while a task runs, because a task cannot reach an engine that was not acknowledged.
 */
function useAcknowledge(onDone: () => void) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function acknowledge(engines: readonly NoticeEngine[]) {
    if (busy || engines.length === 0) return;
    setBusy(true);
    setFailed(false);
    try {
      await invoke("engines.acknowledge", {
        providers: engines.map((engine) => engine.id as EngineProvider),
      });
      // The reload can take seconds while engines are probed; show the answer now and let the reload confirm it.
      const ids = new Set<string>(engines.map((engine) => engine.id));
      client.setQueryData<NoticeEngine[]>(["engines"], (rows) =>
        rows?.map((row) =>
          ids.has(row.id) ? { ...row, acknowledged: true, current: true } : row,
        ),
      );
      for (const queryKey of [["engines"], ["engine-features"]])
        void client.invalidateQueries({ queryKey });
      onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return { acknowledge, busy, failed };
}

/** Who gets it: one line for each engine, with the company behind it. */
function Recipients({ engines }: { engines: readonly NoticeEngine[] }) {
  const { t } = useTranslation();
  return (
    <ul className="engine-notice-list">
      {engines.map((engine) => {
        const vendor = vendors[engine.id as EngineProvider] ?? engine.name;
        return (
          <li key={engine.id}>
            {t("engines.notice.item", {
              name: engine.name,
              vendor,
              // Italian says "ad Anthropic" before a vowel; the `_vowel` strings carry that.
              context: /^[aeiouàèéìòù]/i.test(vendor) ? "vowel" : undefined,
            })}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * What happens until the student confirms. A tool never confirmed gets nothing; one confirmed with an earlier version
 * of the notice keeps working. `others` says that some tools outside `engines` work already.
 */
function UntilConfirmed({
  engines,
  others = false,
  className,
}: {
  engines: readonly NoticeEngine[];
  others?: boolean;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const blocked = engines.filter((engine) => !engine.acknowledged);
  if (!blocked.length) return <p className={className}>{t("engines.notice.works")}</p>;
  if (!others && blocked.length === engines.length) return <p className={className}>{t("engines.notice.waits")}</p>;
  const names = new Intl.ListFormat(i18n.language.startsWith("it") ? "it" : "en-GB", {
    style: "long",
    type: "conjunction",
  }).format(blocked.map((engine) => engine.name));
  return <p className={className}>{t("engines.notice.waitsNamed", { count: blocked.length, names })}</p>;
}

/** One panel for all engines: what leaves the computer, and where each engine sends it. */
function EngineNoticeBody({
  engines,
  failed,
}: {
  engines: readonly NoticeEngine[];
  failed?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <p className="body">{t("engines.notice.intro")}</p>
      <Recipients engines={engines} />
      <UntilConfirmed engines={engines} className="body" />
      {failed ? <p role="alert">{t("engines.disclosureFailed")}</p> : null}
    </>
  );
}

/**
 * The same facts as a panel of the setup step, there from the start. With no tool connected it says what will leave;
 * with one connected (`waiting`) it names the company and asks to confirm; once every tool in use is confirmed
 * (`confirmed`) it folds to one line that opens again. The facts are those of `engines.notice.intro`: a change to one
 * is a change to both.
 */
export function EngineNoticePanel({
  waiting,
  confirmed,
}: {
  waiting: readonly NoticeEngine[];
  confirmed: readonly NoticeEngine[];
}) {
  const { t } = useTranslation();
  const [reading, setReading] = useState(false);
  const root = useRef<HTMLElement>(null);
  const again = useRef(false);
  const { acknowledge, busy, failed } = useAcknowledge(() => {
    again.current = true;
  });
  const asks = waiting.length > 0;
  const folded = !asks && confirmed.length > 0;
  const factsId = useId();
  // A tool that has just connected brings the question: it scrolls into view, as it can be below the window's edge.
  const asked = useRef(asks);
  useEffect(() => {
    if (asks && !asked.current)
      root.current?.scrollIntoView({ block: "nearest" });
    asked.current = asks;
    if (asks) setReading(false);
  }, [asks]);
  // The button that confirmed is gone with the panel, so the focus goes to the one that took its place.
  useEffect(() => {
    if (!folded || !again.current) return;
    again.current = false;
    root.current
      ?.querySelector<HTMLElement>(".engine-notice-again")
      ?.focus({ preventScroll: true });
  }, [folded]);
  const facts = (
    <>
      <p>{t("engines.notice.leaves")}</p>
      <ul className="engine-notice-what">
        {(["text", "passages", "attachments", "flashcards", "results", "answers", "profile"] as const).map(
          (item) => (
            <li key={item}>{t(`engines.notice.what.${item}`)}</li>
          ),
        )}
      </ul>
    </>
  );
  return (
    <section
      ref={root}
      className="engine-notice"
      aria-label={t("engines.notice.title")}
    >
      {folded ? (
        <>
          <div className="engine-notice-done">
            <Icon name="circle-check" size={18} />
            <p>{t("engines.notice.confirmed")}</p>
            <Button
              variant="ghost"
              size="sm"
              className="engine-notice-again"
              expanded={reading}
              controls={factsId}
              onClick={() => setReading(!reading)}
            >
              {t(reading ? "engines.notice.close" : "engines.notice.again")}
            </Button>
          </div>
          {reading ? (
            <div className="engine-notice-facts" id={factsId}>
              {facts}
              <Recipients engines={confirmed} />
            </div>
          ) : null}
        </>
      ) : (
        <>
          <h2 className="engines-summary-title">
            {t("engines.notice.title")}
          </h2>
          {facts}
          {asks ? (
            <div className="engine-notice-ask">
              <Recipients engines={waiting} />
              <UntilConfirmed engines={waiting} others={confirmed.length > 0} />
              {failed ? (
                <p role="alert">{t("engines.disclosureFailed")}</p>
              ) : null}
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void acknowledge(waiting)}
              >
                {t("engines.acknowledge")}
              </Button>
            </div>
          ) : (
            <p>{t("engines.notice.nothingYet")}</p>
          )}
        </>
      )}
    </section>
  );
}

/** The same notice as a dialog, for Settings and for the one check at launch. */
export function EngineNoticeDialog({
  engines,
  onDone,
  onLater,
}: {
  engines: readonly NoticeEngine[];
  onDone: () => void;
  onLater: () => void;
}) {
  const { t } = useTranslation();
  const { acknowledge, busy, failed } = useAcknowledge(onDone);
  return (
    <Dialog
      open={engines.length > 0}
      width="md"
      title={t("engines.notice.title")}
      // A stray click must not stand for "later": the student answers it.
      outside="none"
      busy={busy}
      cancel={t("engines.notice.later")}
      onClose={onLater}
      actions={[{ label: t("engines.acknowledge"), working: busy, onClick: () => void acknowledge(engines) }]}
    >
      <EngineNoticeBody engines={engines} failed={failed} />
    </Dialog>
  );
}
