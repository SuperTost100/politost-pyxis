import type Database from "better-sqlite3";
import {
  holdOpenMath,
  mapOutsideCode,
  normalizeMathDelimiters,
} from "../../shared/math-delimiters";
import { exportPlace } from "../share/markdown";
import { chatContext, chatTitle, heldSources, readChat } from "./turn";
import { visibleText } from "./visible";
import { safeFileName } from "../../shared/file-name";
import { withArticle } from "../../shared/italian-article";
import { mapToolBlocks } from "../../shared/tool-blocks";
import type { ProposalView, ToolResultView } from "../../shared/ipc";

export type ChatExportLanguage = "en" | "it";

const labels = {
  en: {
    student: "Student",
    pyxis: "Pyxis",
    untitled: "Untitled",
    context: "Context",
    documents: "Documents in this chat",
    attached: "Attached",
    photo: "photo",
    sources: "Sources",
    stopped: "This reply was stopped.",
  },
  it: {
    student: "Studente",
    pyxis: "Pyxis",
    untitled: "Senza titolo",
    context: "Contesto",
    documents: "Documenti in questa chat",
    attached: "Allegato",
    photo: "foto",
    sources: "Fonti",
    stopped: "Questa risposta è stata interrotta.",
  },
} as const;

/** What a chat tool made, in the export's language, where the reply showed its card. */
function toolLine(view: Exclude<ToolResultView, { tool: "ask_stronger_model" }>, language: ChatExportLanguage): string {
  const it = language === "it";
  if (view.tool === "propose_path_change" || view.tool === "propose_exam" || view.tool === "propose_delete" || view.tool === "propose_card_edit")
    return proposalLine(view, it);
  if (view.tool === "create_map") {
    const map = it
      ? `la mappa «${view.topic}» in Mappe, sotto ${view.subject}`
      : `the concept map "${view.topic}" in Maps, under ${view.subject}`;
    if (view.undone) return it ? `Pyxis ha creato ${map}, poi annullata: non è più in Mappe.` : `Pyxis created ${map}, then undone: it is no longer in Maps.`;
    if (view.gone) return it ? `Pyxis ha creato ${map}, poi eliminata.` : `Pyxis created ${map}, later deleted.`;
    if (view.job === "done") return it ? `Pyxis ha creato ${map}.` : `Pyxis created ${map}.`;
    if (view.job === "working") return it ? `Pyxis sta creando ${map}.` : `Pyxis is building ${map}.`;
    return it ? `Pyxis non è riuscito a creare ${map}.` : `Pyxis could not build ${map}.`;
  }
  if (view.tool === "create_quiz") {
    const quiz = it
      ? `un quiz di ${view.count} domand${view.count === 1 ? "a" : "e"} su ${view.topic} nell'esame ${view.exam}`
      : `a ${view.count}-question quiz on ${view.topic} in the exam ${view.exam}`;
    if (view.undone) return it ? `Pyxis ha creato ${quiz}, poi annullato: non è più nell'esame.` : `Pyxis created ${quiz}, then undone: it is no longer in the exam.`;
    if (view.gone) return it ? `Pyxis ha creato ${quiz}, poi eliminato.` : `Pyxis created ${quiz}, later deleted.`;
    if (view.job === "done") return it ? `Pyxis ha creato ${quiz}.` : `Pyxis created ${quiz}.`;
    if (view.job === "working") return it ? `Pyxis sta scrivendo ${quiz}.` : `Pyxis is writing ${quiz}.`;
    return it ? `Pyxis non è riuscito a scrivere ${quiz}.` : `Pyxis could not write ${quiz}.`;
  }
  const one = view.count === 1;
  const what = view.title ? ` ${view.title}` : "";
  if (it) {
    const made = `Pyxis ha creato ${view.count} flashcard${what} nel mazzo di ${view.deck}`;
    return view.undone === null
      ? `${made}.`
      : `${made}, poi ${one ? "annullata: non è più nel mazzo" : "annullate: non sono più nel mazzo"}.`;
  }
  const made = `Pyxis created ${view.count} flashcard${one ? "" : "s"}${what} in the ${view.deck} deck`;
  return view.undone === null
    ? `${made}.`
    : `${made}, then undone: ${one ? "it is" : "they are"} no longer in the deck.`;
}

/** A proposal of an "ask first" tool: what it proposed, and what the student chose. */
function proposalLine(view: ProposalView, it: boolean): string {
  const day = (at: number) =>
    new Intl.DateTimeFormat(it ? "it-IT" : "en-GB", { day: "numeric", month: "long", year: "numeric" }).format(at);
  let what: string;
  let done: string;
  /** For an undo that brought back fewer flashcards than the proposal changed: what it says instead. */
  let partly: string | null = null;
  if (view.tool === "propose_path_change") {
    what = it ? `di cambiare il percorso di ${view.exam}` : `a change to the path of ${view.exam}`;
    const parts = [
      view.date ? (it ? `esame ${withArticle("il", day(view.date.to))}` : `exam on ${day(view.date.to)}`) : "",
      view.hours ? (it ? `${view.hours.to} ore a settimana` : `${view.hours.to} hours a week`) : "",
      view.changed ? (it ? `${view.changed} argoment${view.changed === 1 ? "o cambiato" : "i cambiati"}` : `${view.changed} topic${view.changed === 1 ? "" : "s"} changed`) : "",
    ].filter(Boolean);
    done = it ? `hai applicato la modifica (${parts.join(", ")})` : `you applied it (${parts.join(", ")})`;
  } else if (view.tool === "propose_exam") {
    what = it ? `un nuovo esame, «${view.title}»` : `a new exam, "${view.title}"`;
    done = it ? "l'hai creato" : "you created it";
  } else if (view.tool === "propose_card_edit") {
    const count = view.cards.length;
    what = it ? `di modificare ${count} flashcard` : `new text for ${count} flashcard${count === 1 ? "" : "s"}`;
    done = it ? "hai applicato la modifica" : "you applied it";
    if (view.back !== null && view.back < count)
      partly = it
        ? `${done}, poi l'hai annullata per ${view.back} flashcard su ${count}: le altre hanno tenuto il testo che hai dato dopo`
        : `${done}, then undid it for ${view.back} of the ${count} flashcards: the others kept the newer text you gave them`;
  } else {
    const which =
      view.set === "ids"
        ? it ? " scelte una per una" : " picked one by one"
        : view.set === "chats"
          ? it ? ` create dalla chat in ${view.place}` : ` made by the chat in ${view.place}`
          : view.set === "all"
            ? it ? ` di ${view.place}, tutte` : ` of ${view.place}, all of them`
            : view.name
              ? it ? ` di ${view.name}` : ` of ${view.name}`
              : it ? " create in questa chat" : " made in this chat";
    const thing =
      view.kind === "flashcards"
        ? it
          ? `${view.count} flashcard${which}`
          : `${view.count} flashcard${view.count === 1 ? "" : "s"}${which}`
        : view.kind === "map"
          ? it
            ? `la mappa «${view.name}»`
            : `the concept map "${view.name}"`
          : it
            ? `il quiz${view.name ? ` su ${view.name}` : ""} non consegnato`
            : `the unfinished quiz${view.name ? ` on ${view.name}` : ""}`;
    what = it ? `di eliminare ${thing}` : `deleting ${thing}`;
    done = it ? "hai confermato" : "you confirmed";
    if (view.kind === "flashcards" && view.back !== null && view.back < view.count)
      partly = it
        ? `${done}, poi hai annullato, ma sono tornate solo ${view.back} flashcard su ${view.count}: le altre erano già state ripristinate o eliminate di nuovo`
        : `${done}, then undid it, but only ${view.back} of the ${view.count} flashcards came back: the others had been restored or deleted again`;
  }
  const after: Record<ProposalView["state"], string> = it
    ? {
        pending: "non hai ancora deciso",
        applied: done,
        restored: `${done}, poi hai annullato`,
        declined: "hai scelto di no",
        stale: "i dati sono cambiati prima che decidessi, quindi non è cambiato niente",
        expired: "la proposta è stata sostituita da una successiva",
      }
    : {
        pending: "you have not decided yet",
        applied: done,
        restored: `${done}, then undid it`,
        declined: "you chose not to",
        stale: "the data changed before you decided, so nothing changed",
        expired: "a later proposal replaced it",
      };
  const outcome = view.state === "restored" && partly ? partly : after[view.state];
  return it ? `Pyxis ha proposto ${what}: ${outcome}.` : `Pyxis proposed ${what}: ${outcome}.`;
}

export type ChatExport = {
  title: string | null;
  /** The passage or answer a chat was started from, which the tutor read with every question. */
  context?: { title: string; body: string } | null;
  /** Titles of the documents the chat holds. */
  documents: string[];
  messages: Array<{
    role: "user" | "assistant";
    text: string;
    stopped: boolean;
    photos: number;
    /** One entry per cited source and section, in citation order. */
    sources: Array<{ title: string; section: string | null }>;
  }>;
};

/** A heading inside a message must not outrank the message labels, so it moves down to level 3 or lower. */
function demoteHeadings(markdown: string): string {
  return mapOutsideCode(markdown, (text) =>
    text.replace(/^(#{1,6})(?=[ \t])/gm, (hashes) =>
      "#".repeat(Math.min(6, hashes.length + 2)),
    ),
  );
}

/**
 * A fence left open, by a reply cut short or a stray ``` in a message, would turn every later block of the export into
 * code. The closing line is added at the end of the text, with the fence's own character and length.
 */
function closeFences(markdown: string): string {
  let open: { char: string; width: number } | null = null;
  for (const line of markdown.split("\n")) {
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!run) continue;
    const char = run[1]![0]!;
    if (!open) {
      // A backtick fence's info string cannot hold a backtick: "```x```" is inline code.
      if (char !== "`" || !run[2]!.includes("`")) open = { char, width: run[1]!.length };
    } else if (char === open.char && run[1]!.length >= open.width && run[2]!.trim() === "") {
      open = null;
    }
  }
  return open ? `${markdown}\n${open.char.repeat(open.width)}` : markdown;
}

export function chatMarkdown(
  chat: ChatExport,
  language: ChatExportLanguage = "en",
): string {
  const words = labels[language];
  const blocks = [`# ${chat.title?.trim() || words.untitled}`];
  if (chat.context) {
    blocks.push(`**${words.context}:** ${chat.context.title.trim()}`);
    const body = closeFences(
      demoteHeadings(normalizeMathDelimiters(chat.context.body)).trim(),
    );
    if (body) blocks.push(body.replace(/^/gm, "> ").replace(/^> $/gm, ">"));
  }
  if (chat.documents.length > 0)
    blocks.push(`${words.documents}: ${chat.documents.join(", ")}`);
  for (const message of chat.messages) {
    blocks.push(`## ${message.role === "user" ? words.student : words.pyxis}`);
    const text = closeFences(
      demoteHeadings(normalizeMathDelimiters(message.text)).trim(),
    );
    if (text) blocks.push(text);
    if (message.photos > 0)
      blocks.push(
        `${words.attached}: ${Array.from({ length: message.photos }, (_, i) => `${words.photo} ${i + 1}`).join(", ")}`,
      );
    if (message.stopped) blocks.push(`*${words.stopped}*`);
    if (message.sources.length > 0)
      blocks.push(
        `**${words.sources}**`,
        message.sources
          .map(
            (source) =>
              `- ${source.section ? `${source.title}, ${source.section}` : source.title}`,
          )
          .join("\n"),
      );
  }
  return `${blocks.join("\n\n")}\n`;
}

/** The photos a message carries. A HEIC original or a full-size copy sits beside the fitted photo and is not another one. */
function photoCounts(
  db: Database.Database,
  chatId: string,
): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT a.message_id AS id, a.mime AS mime FROM attachments a
       JOIN messages m ON m.id = a.message_id WHERE m.chat_id = ? AND a.kind IS NOT 'document'`,
    )
    .all(chatId) as Array<{ id: string; mime: string }>;
  const counts = new Map<string, number>();
  for (const { id, mime } of rows) {
    if (mime.endsWith(";original") || /^image\/hei[cf]$/.test(mime)) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export function exportChat(
  db: Database.Database,
  chatId: string,
  language: ChatExportLanguage,
  /** `drawn` keeps each valid chart as its block, for the PDF, whose page draws it; a Markdown file gets its table. */
  charts: "table" | "drawn" = "table",
): { filename: string; markdown: string } {
  const title = chatTitle(db, chatId);
  if (title === undefined) throw new Error("chat-missing");
  const photos = photoCounts(db, chatId);
  const titleOf = db.prepare(`SELECT title FROM sources WHERE id = ?`);
  const data: ChatExport = {
    title,
    context: chatContext(db, chatId),
    documents: heldSources(db, chatId).map((source) => source.title),
    messages: readChat(db, chatId).map((message) => {
      const seen = new Set<string>();
      const sources = [...message.citations]
        .sort((a, b) => a.index - b.index)
        .flatMap((cite) => {
          const title = (
            titleOf.get(cite.sourceId) as { title: string } | undefined
          )?.title;
          if (!title) return [];
          const section = exportPlace(cite.sectionPath, cite.locator, language) || null;
          const key = `${cite.sourceId}\n${section ?? ""}`;
          if (seen.has(key)) return [];
          seen.add(key);
          return [{ title, section }];
        });
      // In a reply, a tool's card becomes one line on what it made. A student's own message stays as typed.
      const text = visibleText(
        message.role,
        message.role === "assistant"
          ? mapToolBlocks(message.body, (id) => {
              const view = message.tools?.[id];
              // A sub-call to the stronger model made nothing: the reply holds what came of it.
              return view && view.tool !== "ask_stronger_model" ? `*${toolLine(view, language)}*` : "";
            })
          : message.body,
        language,
        message.answers,
        charts === "drawn",
      );
      return {
        role: message.role,
        // The printed chat draws its formulas, so one a stopped reply left unfinished stays out of it.
        text: charts === "drawn" && message.stopped ? holdOpenMath(text, true) : text,
        stopped: message.stopped,
        photos: photos.get(message.id) ?? 0,
        sources,
      };
    }),
  };
  const name = safeFileName(title ?? "", labels[language].untitled);
  return { filename: `${name}.md`, markdown: chatMarkdown(data, language) };
}
