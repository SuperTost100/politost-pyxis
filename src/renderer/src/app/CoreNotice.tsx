import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CorePause } from "../../../shared/bridge";
import { Notice } from "../components/Notice";

/** A page that waits less than this for a paused core says nothing, so a short pause never flashes a notice. */
const PAUSE_SHOWN_MS = 400;

export function CoreNotice() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [pause, setPause] = useState<CorePause | null>(null);
  useEffect(() => window.pyxis.onCoreUnavailable(setUnavailable), []);

  useEffect(() => window.pyxis.onCoreRestarted(() => setOpen(true)), []);

  // Pyxis stopped core on purpose, for a backup copy or a move, and something on the page waits for it.
  useEffect(() => {
    let timer = 0;
    const off = window.pyxis.onCorePaused((why) => {
      window.clearTimeout(timer);
      if (why) timer = window.setTimeout(() => setPause(why), PAUSE_SHOWN_MS);
      else setPause(null);
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, []);

  if (pause && !unavailable)
    return (
      <div className="core-notice">
        <Notice tone="info" working>
          {t(pause === "backup" ? "errors.pausedForBackup" : "errors.pausedForData")}
        </Notice>
      </div>
    );
  if (!open && !unavailable) return null;
  return (
    <div className="core-notice">
      <Notice
        tone={unavailable ? "danger" : "warning"}
        action={{
          label: t("errors.retry"),
          onClick: () => {
            setOpen(false);
            if (unavailable)
              void window.pyxis
                .retryCore()
                .then(() => client.invalidateQueries());
            else void client.invalidateQueries();
          },
        }}
      >
        {t(unavailable ? "errors.coreUnavailable" : "errors.coreRestarted")}
      </Notice>
    </div>
  );
}
