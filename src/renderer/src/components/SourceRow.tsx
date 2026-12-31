import type { MenuProps } from "antd";
import {
  AlertCircle,
  BookMarked,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FileText,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useJobs } from "../features/jobs/queries";
import { i18n } from "../locales/i18n";
import "./SourceRow.css";
import { formatBytes } from "@shared/format-bytes";
import type { SharedFile } from "@shared/shared-file";
import { shownStatus, sourceWords } from "../lib/sharedFile";
import { wasPicked } from "../lib/useAddSharedFile";
import { useSharedReading } from "../lib/useSharedReading";
import { Logo } from "./Logo";
import { MenuButton, useItemMenu } from "./ItemMenu";

export const sizeText = (bytes: number) => formatBytes(bytes, i18n.language);

const PROBLEM = new Set(["failed", "needs-ocr", "interrupted", "cancelled"]);

/** The parts of a source a row shows. Whatever a caller does not know is left out of the meta line. */
export type SourceRowData = {
  id: string;
  title: string;
  kind: string;
  status: string;
  bytes?: number | null;
  sections?: number;
  planCount?: number;
  /** The subject the source belongs to, such as one found from a linked folder. */
  subject?: string | null;
  /** The job reading this scan, whose progress the row shows. */
  scanJobId?: string;
  /** What tells it from another source with the same title and type (`useSourceNames`). */
  beyondType?: string[];
  /** What a shared exam's file still lacks, when it or part of its text isn't here. */
  shared?: SharedFile | null;
  /** The file is in this exam and nowhere else in Pyxis. */
  onlyHere?: boolean;
};

/** A source's state as an icon and a word. */
function RowStatus({ status, children }: { status: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const problem = PROBLEM.has(status);
  return (
    <span className={problem ? "small px-source-row-status is-problem" : "small px-source-row-status"} data-status={status}>
      {status === "ready" ? (
        <CheckCircle2 size={16} strokeWidth={1.75} aria-hidden />
      ) : status === "missing" ? (
        <CircleDashed size={16} strokeWidth={1.75} aria-hidden />
      ) : problem ? (
        <AlertCircle size={16} strokeWidth={1.75} aria-hidden />
      ) : (
        <Logo working decorative size={16} />
      )}
      {t(`sources.status.${status}`, { defaultValue: status })}
      {children}
    </span>
  );
}

/** The state of a shared exam's file whose text is still to be read. Only such a row follows the jobs. */
function SharedStatus({ source, shared }: { source: SourceRowData; shared: SharedFile }) {
  return <RowStatus status={shownStatus({ ...source, shared: useSharedReading(source.id, shared) })} />;
}

/** How far a scan's reading is. Only a row being read renders it, so the other rows skip job updates. */
function ScanPercent({ jobId }: { jobId: string }) {
  const { data: jobs = [] } = useJobs();
  const job = jobs.find((item) => item.id === jobId);
  if (!job || job.state !== "running") return null;
  return <> · {Math.round(job.progress * 100)}%</>;
}

/** One source in a list: the Library and a plan's Sources tab show the same row. */
export function SourceRow(props: {
  source: SourceRowData;
  /** Opens the source. Without it the title is plain text. */
  onOpen?: () => void;
  selected?: boolean;
  /** A class for a passing state, such as a row that just landed in its list. */
  className?: string;
  /** Shown in place of the state, such as the subject picker of a file waiting for one. */
  aside?: ReactNode;
  /** Lines under the meta line, such as a failed import's reason or a new book version. */
  notes?: ReactNode;
  /** At the end of the meta line, announced when it changes: what just happened to the source, with its way back. */
  said?: ReactNode;
  actions: {
    items: NonNullable<MenuProps["items"]>;
    onSelect: (key: string) => void;
    disabled?: boolean;
  };
}) {
  const { t } = useTranslation();
  const { source } = props;
  const words = sourceWords(source, t, wasPicked(source.id));
  const meta = [
    words.kind,
    ...(source.beyondType ?? []),
    source.subject ?? null,
    words.text,
    source.bytes == null ? null : sizeText(source.bytes),
    source.planCount ? t("sources.usedIn", { count: source.planCount }) : null,
    source.onlyHere && !source.shared && !props.said ? t("sources.sharedFile.onlyHere") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // The three-dots menu, which a right-click on the row opens too.
  const menu: MenuProps = {
    items: props.actions.items,
    // A submenu's arrow is drawn, not read: its title is named by its label alone.
    expandIcon: <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="px-source-row-submenu" />,
    onClick: ({ key }) => props.actions.onSelect(key),
  };
  const rowMenu = useItemMenu({ menu, region: t("sources.actionsColumn"), disabled: props.actions.disabled });
  return (
    <li
      className={["px-source-row", props.selected ? "is-selected" : "", props.className ?? ""].filter(Boolean).join(" ")}
      data-source-id={source.id}
      {...rowMenu.bind}
    >
      <span className="px-source-row-icon" aria-hidden>
        {source.kind === "smartbook" ? (
          <BookMarked size={18} strokeWidth={1.75} />
        ) : (
          <FileText size={18} strokeWidth={1.75} />
        )}
      </span>
      <div className="px-source-row-main">
        {props.onOpen ? (
          // One control for the whole row: its ::after covers the row, so the meta line opens it too and the name stays the only tab stop.
          <button
            type="button"
            className="px-source-row-open"
            onClick={props.onOpen}
          >
            <span className="body-strong px-source-row-title">
              {source.title}
            </span>
          </button>
        ) : (
          <span className="body-strong px-source-row-title">
            {source.title}
          </span>
        )}
        <span className="small px-source-row-meta">
          {meta}
          {props.said === undefined ? null : (
            <span role="status">
              {props.said ? (
                <>
                  {" · "}
                  <span className="px-source-row-said">{props.said}</span>
                </>
              ) : null}
            </span>
          )}
        </span>
        {props.notes}
      </div>
      {props.aside ??
        (source.shared?.state === "partial" ? (
          <SharedStatus source={source} shared={source.shared} />
        ) : (
          <RowStatus status={shownStatus(source)}>
            {source.status === "ocr-queued" && source.scanJobId ? <ScanPercent jobId={source.scanJobId} /> : null}
          </RowStatus>
        ))}
      <MenuButton
        menu={menu}
        label={t("sources.actionsFor", { title: source.title })}
        region={t("sources.actionsColumn")}
        disabled={props.actions.disabled}
      />
      {rowMenu.popup}
    </li>
  );
}
