import { Button, Input } from "antd";
import { FileText, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { BookChoiceRow } from "../../components/BookChoiceRow";
import { Dialog } from "../../components/Dialog";
import { ScanNotice, scanPending } from "../../components/ScanNotice";
import type { RequestOutput } from "@shared/ipc";
import type { SharedFile } from "@shared/shared-file";
import { searchMatcher } from "../../lib/search";
import { shownStatus } from "../../lib/sharedFile";
import { useSourceNames } from "../../lib/sourceNames";
import { LibraryPanel } from "../home/LibraryPanel";

/** The free book offered for the exam: ticked unless the student left it out. */
export type BookOffer = {
  book: RequestOutput<"sources.books">[number];
  on: boolean;
  busy: boolean;
  onToggle: (on: boolean) => void;
  onOpen: () => void;
};

export type WizardSource = {
  id: string;
  title: string;
  kind: string;
  status: string;
  /** From the library list. A scan waiting for text shows how to read it here, without going to the Library. */
  sections?: number;
  blobSha?: string | null;
  /** A file read in place from a linked folder: it has no stored copy, and its scan is read from the folder. */
  linked?: { missing: boolean } | null;
  /** What a shared exam's file still lacks. */
  shared?: SharedFile | null;
  scanJobId?: string;
  error?: string;
};

/** Smartbooks first, then by title, so the books a student studies from lead the picker. */
const byKindThenTitle = (language: string) => (a: WizardSource, b: WizardSource) =>
  Number(b.kind === "smartbook") - Number(a.kind === "smartbook") ||
  a.title.localeCompare(b.title, language);

/** `beyondType` is what tells the file from another with the same title and type (`useSourceNames`). */
function SourceMeta({ source, beyondType }: { source: WizardSource; beyondType: string[] }) {
  const { t } = useTranslation();
  return (
    <span className="meta">
      {[
        t(`sources.kind.${source.kind}`, { defaultValue: source.kind }),
        ...beyondType,
        t(`sources.status.${shownStatus(source)}`, { defaultValue: source.status }),
      ].join(" · ")}
    </span>
  );
}

/**
 * The material step. A plan starts with no sources. Whatever the student imports here goes in at once,
 * and the library picker pulls in sources that were added earlier.
 */
export function WizardSources({
  library,
  picked,
  onPick,
  onRemove,
  onGuided,
  offer,
  blocked,
}: {
  library: WizardSource[];
  picked: string[];
  /** Adds ids to the plan. The caller skips any that are already in it. */
  onPick: (sourceIds: string[]) => void;
  onRemove: (sourceId: string) => void;
  onGuided: () => void;
  /** A free PoliTost book about the exam, offered as one more source. */
  offer?: BookOffer;
  blocked: boolean;
}) {
  const { t } = useTranslation();
  const names = useSourceNames();
  const [adding, setAdding] = useState(false);
  const [picking, setPicking] = useState(false);
  // Files dropped on the zone go to the import panel, which opens on them and reads them at once.
  const [dropped, setDropped] = useState<File[] | undefined>();
  const [dragging, setDragging] = useState(false);
  const inPlan = picked
    .map((id) => library.find((source) => source.id === id))
    .filter((source): source is WizardSource => source != null);
  const count = inPlan.length + (offer?.on ? 1 : 0);
  return (
    <>
      <p className="small ink-muted" role="status">
        {t("wizard.sourcesInPlan", { count })}
      </p>
      {inPlan.length ? (
        <ul
          className="px-wizard-source-list"
          aria-label={t("wizard.sourcesListLabel")}
        >
          {inPlan.map((source) => (
            <li key={source.id} className="px-wizard-source-row">
              <span className="px-wizard-source-text">
                <span className="body-strong">{source.title}</span>
                <SourceMeta source={source} beyondType={names.beyondType(source.id)} />
              </span>
              <Button
                type="text"
                shape="circle"
                aria-label={t("wizard.removeSource", { title: names.name(source) })}
                icon={<X size={16} />}
                onClick={() => onRemove(source.id)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {offer ? (
        <BookChoiceRow book={offer.book} on={offer.on} busy={offer.busy} onToggle={offer.onToggle} onOpen={offer.onOpen} />
      ) : null}
      <div
        className={dragging ? "px-wizard-drop is-dragging" : "px-wizard-drop"}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          const files = Array.from(event.dataTransfer.files);
          if (!files.length) return;
          setDropped(files);
          setAdding(true);
        }}
      >
        <FileText size={28} strokeWidth={1.75} aria-hidden />
        <p className="body">{dragging ? t("sources.dropActive") : t("wizard.dropHint")}</p>
        <div className="px-wizard-material-actions">
          <Button
            shape="round"
            onClick={() => {
              setDropped(undefined);
              setAdding(true);
            }}
          >
            {t("exams.addSources")}
          </Button>
          <Button shape="round" onClick={() => setPicking(true)}>
            {t("wizard.fromLibrary")}
          </Button>
        </div>
      </div>
      {count === 0 ? (
        <p className="small">
          {t("wizard.noMaterial")}{" "}
          <Button type="link" size="small" onClick={onGuided}>
            {t("wizard.noMaterialLink")}
          </Button>
        </p>
      ) : null}
      {inPlan.map((source) => {
        const scan = { ...source, sections: source.sections ?? 0, blobSha: source.blobSha ?? null };
        return scanPending(scan) ? <ScanNotice key={source.id} source={scan} /> : null;
      })}
      {blocked ? (
        <p className="small" role="alert">
          {t("wizard.sourceNotReady")}
        </p>
      ) : null}
      {adding ? (
        <LibraryPanel
          importOnly
          droppedFiles={dropped}
          onClose={() => setAdding(false)}
          onImported={onPick}
        />
      ) : null}
      <LibraryPicker
        open={picking}
        library={library}
        picked={picked}
        onClose={() => setPicking(false)}
        onAdd={(ids) => {
          onPick(ids);
          setPicking(false);
        }}
      />
    </>
  );
}

/** Library sources that are not in the plan yet, with a search box. Nothing is added until the student confirms. */
function LibraryPicker({
  open,
  library,
  picked,
  onClose,
  onAdd,
}: {
  open: boolean;
  library: WizardSource[];
  picked: string[];
  onClose: () => void;
  onAdd: (sourceIds: string[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const names = useSourceNames();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const free = library.filter((source) => !picked.includes(source.id));
  const titleMatches = searchMatcher(query);
  const shown = free
    .filter((source) => titleMatches(source.title))
    .sort(byKindThenTitle(i18n.language));
  const count = chosen.filter((id) => free.some((s) => s.id === id)).length;
  const reset = () => {
    setQuery("");
    setChosen([]);
  };
  return (
    <Dialog
      open={open}
      width="md"
      title={t("wizard.pickerTitle")}
      className="px-wizard-picker"
      // Enter in the search field filters, it does not add what is ticked.
      enterConfirms={false}
      onClose={onClose}
      // What was typed and ticked goes once it has shrunk away.
      onClosed={reset}
      actions={[
        {
          label: t("wizard.pickerAdd", { count }),
          disabled: count === 0,
          onClick: () => {
            const ids = chosen.filter((id) => free.some((s) => s.id === id));
            onAdd(ids);
          },
        },
      ]}
    >
      <Input
        allowClear
        value={query}
        aria-label={t("wizard.pickerSearch")}
        placeholder={t("wizard.pickerSearch")}
        onChange={(event) => setQuery(event.target.value)}
      />
      {shown.length ? (
        <ul className="px-wizard-source-list px-wizard-picker-list">
          {shown.map((source) => (
            <li key={source.id}>
              <label className="px-wizard-source-row is-pickable">
                <input
                  type="checkbox"
                  checked={chosen.includes(source.id)}
                  onChange={(event) =>
                    setChosen((current) =>
                      event.target.checked
                        ? [...current, source.id]
                        : current.filter((id) => id !== source.id),
                    )
                  }
                />
                <span className="px-wizard-source-text">
                  <span className="body-strong">{source.title}</span>
                  <SourceMeta source={source} beyondType={names.beyondType(source.id)} />
                </span>
              </label>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small ink-muted" role="status">
          {t(
            library.length === 0
              ? "wizard.pickerLibraryEmpty"
              : free.length === 0
                ? "wizard.pickerEmpty"
                : "wizard.pickerNoMatch",
          )}
        </p>
      )}
    </Dialog>
  );
}
