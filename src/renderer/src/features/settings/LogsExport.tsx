import { Button } from "antd";
import { useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { reportProblemLink } from "@shared/menu";
import { ControlRow } from "../../components/Controls";
import { Dialog } from "../../components/Dialog";
import { invoke } from "../../lib/ipc";
import { saveErrorKey } from "../../lib/saveError";

type Note = { tone: "done" | "failed"; text: string };

/**
 * "Esporta i log": asks core for the zip and saves it through the save dialog. When debug mode left detailed logs, a
 * dialog first says they hold the text of the student's material and questions, and offers the export without them.
 * Settings shows the outcome under its row; the Help menu in a message.
 */
export function useLogsExport(onNote?: (note: Note) => void) {
  const { t } = useTranslation();
  const [asking, setAsking] = useState(false);
  const [running, setRunning] = useState<"with" | "without" | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [starting, setStarting] = useState(false);
  const busy = useRef(false);

  const tell = (next: Note | null) => {
    setNote(next);
    if (next) onNote?.(next);
  };

  async function run(detailed: boolean) {
    setRunning(detailed ? "with" : "without");
    try {
      const out = await invoke("logs.export", { detailed });
      const saved = await window.pyxis.saveArtifactWhere({ filename: out.filename, base64: out.base64 });
      setAsking(false);
      // The message names the folder the student picked, so they know where to find the file to attach. The app log
      // records the export only now that the file is on disk; a line it cannot write does not undo the saved file.
      if (saved) {
        void invoke("logs.saved", { filename: out.filename }).catch(() => undefined);
        const where = t("logs.saved", { folder: saved.folder });
        tell({
          tone: "done",
          text: out.leftOut > 0 ? `${where} ${t("logs.leftOut", { count: out.leftOut })}` : where,
        });
      }
    } catch (error) {
      setAsking(false);
      tell({ tone: "failed", text: t(saveErrorKey(error, "logs.failed")) });
    } finally {
      setRunning(null);
      busy.current = false;
    }
  }

  async function start() {
    if (busy.current) return;
    busy.current = true;
    setStarting(true);
    tell(null);
    let detailed = false;
    try {
      detailed = (await invoke("logs.status", {})).detailed;
    } catch {
      // Without the status the export runs without the detailed logs, which is never more than the student expects.
    }
    setStarting(false);
    if (detailed) {
      // The dialog's buttons run the export; until then nothing is busy.
      busy.current = false;
      setAsking(true);
      return;
    }
    await run(false);
  }

  const dialog: ReactNode = (
    <Dialog
      open={asking}
      title={t("logs.detailedTitle")}
      description={t("logs.detailedBody")}
      busy={running !== null}
      onClose={() => setAsking(false)}
      actions={[
        {
          label: t("logs.withoutDetailed"),
          tone: "secondary",
          working: running === "without",
          disabled: running !== null,
          onClick: () => void run(false),
        },
        {
          label: t("logs.withDetailed"),
          working: running === "with",
          disabled: running !== null,
          onClick: () => void run(true),
        },
      ]}
    />
  );

  return { start, dialog, note, working: running !== null || starting };
}

/** The row under "Show technical details and debug". */
export function LogsExportRow() {
  const { t } = useTranslation();
  const id = useId();
  const logs = useLogsExport();
  return (
    <ControlRow
      id={id}
      title={t("engines.exportLogs")}
      description={t("engines.exportLogsHint")}
      below={
        logs.note ? (
          <p
            className={logs.note.tone === "failed" ? "small engines-logs-note engines-warning" : "small engines-logs-note"}
            role={logs.note.tone === "failed" ? "alert" : "status"}
          >
            {logs.note.text}
          </p>
        ) : null
      }
    >
      <Button size="small" aria-label={t("engines.exportLogs")} loading={logs.working} onClick={() => void logs.start()}>
        {t("engines.exportLogsButton")}
      </Button>
      {logs.dialog}
    </ControlRow>
  );
}

/**
 * Help > Report a problem: says what the form gets and offers the log export before the browser opens. The form opens
 * with the version and the system filled in.
 */
export function ReportProblemDialog({ open, onClose, onExport }: { open: boolean; onClose: () => void; onExport: () => void }) {
  const { t } = useTranslation();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  async function openForm() {
    setOpening(true);
    setFailed(false);
    const status = await invoke("logs.status", {}).catch(() => null);
    const body = t("logs.issueBody", { version: status?.version ?? "?", system: status?.system ?? window.pyxis.platform });
    const opened = await window.pyxis.openExternal(reportProblemLink(body)).then(
      () => true,
      () => false,
    );
    setOpening(false);
    // A browser that did not open leaves the dialog, which says so, for another try.
    if (opened) onClose();
    else setFailed(true);
  }
  return (
    <Dialog
      open={open}
      title={t("logs.reportTitle")}
      description={t("logs.reportBody")}
      busy={opening}
      onClose={() => {
        setFailed(false);
        onClose();
      }}
      actions={[
        {
          label: t("logs.exportFirst"),
          tone: "secondary",
          side: "start",
          disabled: opening,
          onClick: () => {
            setFailed(false);
            onClose();
            onExport();
          },
        },
        { label: t("logs.openForm"), working: opening, onClick: () => void openForm() },
      ]}
    >
      {failed ? (
        <p className="small engines-warning" role="alert">
          {t("logs.openFormFailed")}
        </p>
      ) : null}
    </Dialog>
  );
}
