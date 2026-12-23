import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { RequestOutput } from "@shared/ipc";
import {
  installCommand,
  installers,
  type InstallableProvider,
} from "@shared/installers";
import { Button } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { Logo } from "../../components/Logo";
import { useProviderSetup } from "../../components/ProviderSetup";
import { engineStatus } from "../../lib/engineStatus";

type Engine = RequestOutput<"engines.overview">[number];

/** One AI setup offers: the engine behind it, the name of the account the student has, and the key of its texts. */
export type Tool = {
  engine: InstallableProvider;
  name: string;
  copy: "claude" | "chatgpt" | "gemini";
};

/**
 * One AI in setup's list. Its button connects it: the row opens in place on the two steps, install and sign-in, each
 * with its own state, and closes once the tool is connected. The command and the installer's output show only after a
 * failure, under "Technical details".
 *
 * One row is picked at a time. Picking another cancels a sign-in still waiting, as leaving the step does. An install
 * goes on, so its row stays open to show it, and it no longer starts a sign-in when it ends.
 */
export function AiToolRow({
  tool,
  row,
  done,
  picked,
  others,
  primary,
  readAt,
  onPick,
  onClose,
  onPlans,
  onChanged,
}: {
  tool: Tool;
  row: Engine | undefined;
  /** Connected: installed, signed in, not refused and recent enough. */
  done: boolean;
  picked: boolean;
  /** Another tool is connected, so this one is offered as a second. */
  others: boolean;
  /** The sign-in is the step's primary action. */
  primary: boolean;
  /** When the list of engines was last read: an install that ended is checked against the next reading. */
  readAt: number;
  onPick: () => void;
  onClose: () => void;
  onPlans: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const latest = useRef({ picked, readAt });
  latest.current = { picked, readAt };
  // The reading of the list that was on screen when the install ended well. Until a newer one the install step still
  // runs, and if the newer one has no such program, the install did not work.
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const setup = useProviderSetup(tool.engine, row, onChanged, tool.name, () => {
    setEndedAt(latest.current.readAt);
    return latest.current.picked;
  });
  const { install, signIn, installed, vendor, account, terminalSignIn } = setup;
  const outdated = !done && row?.outdated === true;
  const waiting = signIn.waiting;
  const ended = endedAt !== null && !installed;
  let installStep: "running" | "failed" | "done" = "done";
  if (install.state === "running") installStep = "running";
  // A tool found after its install failed was put there by hand, as the failure's hint says.
  else if (install.state === "failed" && !installed) installStep = "failed";
  else if (ended && !waiting)
    installStep = readAt === endedAt ? "running" : "failed";
  const open =
    !done &&
    !outdated &&
    (installStep !== "done" || (picked && (installed || waiting)));

  // Picking another tool walks away from this one's sign-in.
  useEffect(() => {
    if (!picked && waiting) signIn.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, waiting]);

  // A button that was pressed goes away with its state, and the focus would fall back to the page: it moves to the
  // steps, or to the row's button once they close.
  const root = useRef<HTMLLIElement>(null);
  const acted = useRef(false);
  useEffect(() => {
    if (!acted.current || document.activeElement !== document.body) return;
    root.current
      ?.querySelector<HTMLElement>(open ? ".px-ai-work" : ".px-ai-connect")
      ?.focus({ preventScroll: true });
  }, [open, installStep, waiting, signIn.failed]);
  const act = (action: () => void) => () => {
    acted.current = true;
    action();
  };

  const runInstall = act(() => {
    setEndedAt(null);
    void install.run();
  });
  const startSignIn = act(() => {
    void (terminalSignIn ? setup.openAntigravity() : signIn.start());
  });
  const connect = () => {
    onPick();
    if (!installed) runInstall();
    // A terminal sign-in opens on its written steps, which the student reads before the terminal covers them.
    else if (terminalSignIn) acted.current = true;
    else startSignIn();
  };

  const status = row ? engineStatus(row) : null;
  const needsSignIn = status?.fix === "signIn";
  let word: { text: string; tone?: "ok" | "bad" } | null = null;
  if (done) word = { text: t("onboarding.ai.state.connected"), tone: "ok" };
  else if (open && installStep === "running")
    word = { text: t("onboarding.ai.state.installing") };
  else if (open && installStep === "failed")
    word = { text: t("engines.notInstalled"), tone: "bad" };
  else if (open && waiting) word = { text: t("onboarding.ai.state.signingIn") };
  else if (outdated || needsSignIn)
    word = {
      text: t(status!.label),
      tone: open && signIn.failed ? "bad" : undefined,
    };

  return (
    <li className="px-ai-row" ref={root}>
      <div className="px-ai-head">
        <div className="px-ai-about">
          <h2 className="px-ai-name">{tool.name}</h2>
          <p className="px-ai-desc">
            {done ? (
              t("onboarding.ai.signedInWith", { account })
            ) : (
              <>
                {outdated
                  ? t("engines.outdatedLine", { name: tool.name })
                  : t(`onboarding.ai.tools.${tool.copy}`)}{" "}
                <button
                  type="button"
                  className="px-ai-link"
                  aria-label={t("onboarding.ai.plansOf", { name: tool.name })}
                  onClick={onPlans}
                >
                  {t("onboarding.ai.plans")}
                </button>
              </>
            )}
          </p>
        </div>
        <div className="px-ai-side">
          {/* Always present, so screen readers announce each new state of the row. */}
          <span role="status">
            {word ? (
              <span
                className={["px-ai-state", word.tone && `is-${word.tone}`]
                  .filter(Boolean)
                  .join(" ")}
              >
                {word.tone ? (
                  <Icon
                    name={word.tone === "ok" ? "circle-check" : "circle-alert"}
                    size={16}
                  />
                ) : null}
                {word.text}
              </span>
            ) : null}
          </span>
          {done || open || outdated ? null : (
            <Button
              variant="secondary"
              size="sm"
              className="px-ai-connect"
              aria-label={
                needsSignIn
                  ? t("engines.signInTo", { name: tool.name })
                  : t(
                      others
                        ? "onboarding.ai.connectMoreNamed"
                        : "onboarding.ai.connectNamed",
                      { name: tool.name },
                    )
              }
              onClick={connect}
            >
              {needsSignIn
                ? t("engines.signIn")
                : t(others ? "onboarding.ai.connectMore" : "onboarding.ai.connect")}
            </Button>
          )}
        </div>
      </div>
      {open ? (
        <section
          className="px-ai-work"
          tabIndex={-1}
          aria-label={t("setup.title", { name: tool.name })}
        >
          <ol className="px-ai-steps">
            {installStep === "running" ? (
              <Step
                state="running"
                title={t("onboarding.ai.steps.install", { name: tool.name })}
              >
                <div
                  className="px-ai-bar"
                  role="progressbar"
                  aria-label={t("onboarding.ai.steps.progress", {
                    name: tool.name,
                  })}
                />
                <p>{t("onboarding.ai.steps.installHint")}</p>
                {install.state === "running" ? (
                  <div className="px-ai-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={act(() => {
                        onClose();
                        install.cancel();
                      })}
                    >
                      {t("engines.cancel")}
                    </Button>
                  </div>
                ) : null}
              </Step>
            ) : installStep === "failed" ? (
              <Step
                state="failed"
                title={t("setup.install.failed", { name: tool.name })}
              >
                <p>
                  {t("onboarding.ai.steps.installFailedHint", {
                    name: tool.name,
                    vendor,
                  })}
                </p>
                <div className="px-ai-actions">
                  <Button variant="secondary" size="sm" onClick={runInstall}>
                    {t("setup.install.retry")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void window.pyxis.openExternal(
                        installers[tool.engine].page,
                      )
                    }
                  >
                    {t("setup.install.page", { vendor })}
                  </Button>
                </div>
                <Technical
                  text={[
                    installCommand(tool.engine, window.pyxis.platform),
                    install.detail || install.line,
                  ]}
                />
              </Step>
            ) : (
              <Step
                state="done"
                title={t("onboarding.ai.steps.installed", { name: tool.name })}
              />
            )}
            {installStep === "done" ? (
              <SignInStep setup={setup} primary={primary} onStart={startSignIn} act={act} />
            ) : (
              <Step
                state="todo"
                title={t("onboarding.ai.steps.then", { account })}
              >
                {terminalSignIn ? (
                  <p>{t("onboarding.ai.terminalNote")}</p>
                ) : null}
              </Step>
            )}
          </ol>
        </section>
      ) : null}
    </li>
  );
}

/** The second step once the tool is installed: sign in, the wait for the browser or the terminal, or what went wrong. */
function SignInStep({
  setup,
  primary,
  onStart,
  act,
}: {
  setup: ReturnType<typeof useProviderSetup>;
  primary: boolean;
  onStart: () => void;
  act: (action: () => void) => () => void;
}) {
  const { t } = useTranslation();
  const { signIn, terminalSignIn, vendor, account } = setup;
  const cancel = (
    <Button variant="ghost" size="sm" onClick={act(signIn.cancel)}>
      {t("engines.cancel")}
    </Button>
  );
  // Antigravity signs in inside its own terminal program, so its steps are written out and stay through the wait.
  const written = terminalSignIn ? (
    <>
      <ol className="px-ai-howto">
        <li>{t("onboarding.ai.terminal.open")}</li>
        <li>{t("setup.antigravity.choose")}</li>
        <li>{t("setup.antigravity.browser")}</li>
        <li>{t("setup.antigravity.back")}</li>
      </ol>
      {setup.terminalNote ? (
        <Command text={setup.terminalNote} command="agy" />
      ) : null}
    </>
  ) : null;

  if (signIn.waiting)
    return (
      <Step
        state="running"
        title={t(
          terminalSignIn || signIn.terminal
            ? "onboarding.ai.steps.waitTerminal"
            : "onboarding.ai.steps.waitBrowser",
        )}
      >
        {written ??
          (signIn.terminal ? (
            <Command
              text={t("engines.terminalInstructions")}
              command={signIn.terminal}
            />
          ) : (
            <p>
              {t(
                signIn.url
                  ? "onboarding.ai.steps.waitBrowserHint"
                  : "onboarding.ai.steps.opening",
                { vendor },
              )}
            </p>
          ))}
        <div className="px-ai-actions">
          {signIn.url ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void window.pyxis.openExternal(signIn.url!)}
            >
              {t("setup.signIn.reopen")}
            </Button>
          ) : null}
          {cancel}
        </div>
        <div className={signIn.codeForm ? "px-ai-code" : undefined}>
          {/* Always present, so screen readers announce that a code is asked for. */}
          <p role="status">
            {signIn.codeForm ? t("setup.signIn.codeHint") : null}
          </p>
          {signIn.codeForm}
        </div>
      </Step>
    );

  if (signIn.failed)
    return (
      <Step state="failed" title={t("onboarding.ai.steps.signInFailed")}>
        {written ?? (
          <p>{t("onboarding.ai.steps.signInFailedHint", { vendor })}</p>
        )}
        <div className="px-ai-actions">
          <Button variant="secondary" size="sm" onClick={onStart}>
            {t(
              terminalSignIn
                ? "onboarding.ai.terminalSignIn"
                : "setup.install.retry",
            )}
          </Button>
        </div>
        {signIn.detail ? <Technical text={[signIn.detail]} /> : null}
      </Step>
    );

  return (
    <Step state="now" title={t("onboarding.ai.steps.signIn", { account })}>
      {written ?? <p>{t("onboarding.ai.steps.signInHint", { vendor })}</p>}
      <div className="px-ai-actions">
        <Button
          variant={primary ? "primary" : "secondary"}
          onClick={onStart}
        >
          {terminalSignIn
            ? t("onboarding.ai.terminalSignIn")
            : t("setup.signIn.action", { account })}
        </Button>
      </div>
    </Step>
  );
}

/** One step: its mark, what it is, and what it needs. The mark differs by shape as well as colour. */
function Step({
  state,
  title,
  children,
}: {
  /** `todo` waits for the step before it, `now` waits for the student. */
  state: "todo" | "now" | "running" | "done" | "failed";
  title: string;
  children?: ReactNode;
}) {
  return (
    <li
      className={`px-ai-step is-${state}`}
      aria-current={state === "now" || state === "running" ? "step" : undefined}
    >
      <span className="px-ai-mark">
        {state === "running" ? (
          <Logo size={20} working decorative />
        ) : (
          <Icon
            name={
              state === "done"
                ? "circle-check"
                : state === "failed"
                  ? "circle-x"
                  : "circle"
            }
            size={18}
          />
        )}
      </span>
      <div className="px-ai-step-body">
        {state === "failed" ? (
          <div role="alert">
            <h3>{title}</h3>
          </div>
        ) : (
          <h3>{title}</h3>
        )}
        {children}
      </div>
    </li>
  );
}

/** A command the student has to run by hand, with the sentence that says so. */
function Command({ text, command }: { text: string; command: string }) {
  return (
    <>
      <p>{text}</p>
      <code className="code px-setup-command">{command}</code>
    </>
  );
}

/** What a failed step ran and what it answered, folded away until asked for. */
function Technical({ text }: { text: string[] }) {
  const { t } = useTranslation();
  return (
    <details className="px-ai-technical">
      <summary>{t("onboarding.ai.steps.technical")}</summary>
      <pre
        className="code"
        tabIndex={0}
        aria-label={t("onboarding.ai.steps.technical")}
      >
        {text.filter(Boolean).join("\n")}
      </pre>
    </details>
  );
}
