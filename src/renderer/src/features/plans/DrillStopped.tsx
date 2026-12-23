import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Notice } from "../../components/Notice";
import { useEngineError } from "../../lib/engineError";
import type { useGapDrill } from "./useGapDrill";

/**
 * A targeted review that didn't get ready, with `failed` as the page's own words for it. When the AI tool is why (none
 * connected, signed out, out of requests), the notice says that and leads where it can be fixed, as every other AI action
 * does: trying again would fail the same way. The button pressed can be far from here, as on a long path, so the notice
 * scrolls into view when it appears, unless it is already there.
 */
export function DrillStopped({
  drill,
  failed,
  readFailed,
}: {
  drill: ReturnType<typeof useGapDrill>;
  failed: string;
  readFailed: string;
}) {
  const { t } = useTranslation();
  const describe = useEngineError();
  const ref = useRef<HTMLDivElement>(null);
  const stopped = drill.stopped !== null;
  useEffect(() => {
    if (!stopped) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    ref.current?.scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [stopped]);
  if (!stopped) return null;
  const retry = { label: t("components.notice.retry"), onClick: drill.retry };
  const view = drill.readFailed || !drill.error ? null : describe(drill.error.key, drill.error.provider, drill.error.params);
  return (
    <div ref={ref}>
      {view ? (
        <Notice tone={view.missing ? "warning" : "danger"} action={view.action ?? retry}>
          {view.text}
        </Notice>
      ) : (
        <Notice tone="danger" action={retry}>
          {drill.readFailed ? readFailed : failed}
        </Notice>
      )}
    </div>
  );
}
