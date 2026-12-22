import { useTranslation } from "react-i18next";
import { Notice } from "../../components/Notice";
import { useEngineError } from "../../lib/engineError";
import type { useGapDrill } from "./useGapDrill";

/**
 * A targeted review that didn't get ready, with `failed` as the page's own words for it. When the AI tool is why (none
 * connected, signed out, out of requests), the notice says that and leads where it can be fixed, as every other AI action
 * does: trying again would fail the same way.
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
  if (drill.stopped === null) return null;
  const retry = { label: t("components.notice.retry"), onClick: drill.retry };
  if (drill.readFailed || !drill.error)
    return (
      <Notice tone="danger" action={retry}>
        {drill.readFailed ? readFailed : failed}
      </Notice>
    );
  const view = describe(drill.error.key, drill.error.provider, drill.error.params);
  return (
    <Notice tone={view.missing ? "warning" : "danger"} action={view.action ?? retry}>
      {view.text}
    </Notice>
  );
}
