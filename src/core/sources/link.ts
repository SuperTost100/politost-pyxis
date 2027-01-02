import { lookup } from "node:dns/promises";
import { readerText } from "../../shared/markdown-text";
import { spokenFormula } from "../../shared/spoken-math";
import { idleTimeout, readCapped } from "./capped-body";
import { allowed, fetchPinned, publicAddresses } from "./public-fetch";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;
/** How long a link import waits for the next response or part of the body before it gives up. */
const IDLE_MS = 15_000;

export type PageSnapshot = {
  finalUrl: string;
  title: string;
  markdown: string;
  pdf: Uint8Array | null;
};

/** The address a student typed, as a URL. Text that is not an http or https address is refused as `link-scheme`. */
export function parseLinkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("link-scheme");
  }
  allowed(url);
  return url;
}

/** How much of a page is parsed for its preview. A preview shows a few hundred characters of its start. */
const PREVIEW_SOURCE_CHARS = 20_000;

/**
 * The start of a page's Markdown as a reader sees it: a link's words without its address, no emphasis marks, and at
 * most `max` characters cut at a word with an ellipsis. A formula the page typed between `\(…\)` or `\[…\]`, which its Markdown
 * keeps as text, is written as signs like the others.
 */
export function linkExcerpt(markdown: string, max = 400): string {
  const text = readerText(markdown, PREVIEW_SOURCE_CHARS).replace(
    /\\\((.+?)\\\)|\\\[(.+?)\\\]/g,
    (_, inline?: string, display?: string) => spokenFormula((inline ?? display)!, true),
  );
  const chars = [...text];
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max - 1).join("");
  // A cut that falls just before a space keeps its last word; otherwise that word is left out, not shown in part.
  const word = chars[max - 1] === " " ? cut.length : cut.lastIndexOf(" ");
  return `${(word > 0 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

/** A PDF link is named after its file, decoded and without the extension: `.../Appunti%20di%20Fisica.pdf` is "Appunti di Fisica". */
function pdfTitle(url: URL): string {
  const name = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    /* A malformed escape keeps the name as written. */
  }
  return decoded.replace(/\.pdf$/i, "").trim() || url.hostname;
}

/**
 * Page text in the charset the page declares: the Content-Type header first, then a `<meta>` tag near the top.
 * Without one, or with a label the decoder does not know, the bytes are read as UTF-8.
 */
function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const declared = (text: string) => /charset\s*=\s*["']?([\w.:-]+)/i.exec(text)?.[1];
  const label =
    declared(contentType) ??
    declared(new TextDecoder("latin1").decode(bytes.subarray(0, 1024)));
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

async function readLinkBody(response: Response, onPart: () => void): Promise<Uint8Array> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_BYTES) throw new Error("link-too-big");
    return bytes;
  }
  return readCapped(response.body, MAX_BYTES, () => new Error("link-too-big"), { onPart });
}

/**
 * Fetch a page as data. Scripts in the HTML are never run. The request gives up as `link-timeout` when no response or
 * part of the body arrives for `idleMs`, so a slow connection can still bring a large PDF.
 */
export async function fetchSnapshot(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  resolve: (hostname: string) => Promise<string[]> = async (hostname) => {
    const found = await lookup(hostname, { all: true });
    return found.map((item) => item.address);
  },
  signal?: AbortSignal,
  idleMs = IDLE_MS,
): Promise<PageSnapshot> {
  let current = parseLinkUrl(rawUrl);
  const pin = fetchImpl === fetch;
  let response: Response | null = null;
  let agent: { close: () => Promise<void> } | null = null;
  const controller = new AbortController();
  const idle = idleTimeout(idleMs);
  const requestSignal = AbortSignal.any(
    signal ? [controller.signal, idle.signal, signal] : [controller.signal, idle.signal],
  );
  requestSignal.throwIfAborted();
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // A host that cannot be looked up (offline, or mistyped) is a link that failed; a refused address keeps its reason.
      const addresses = await publicAddresses(current, resolve).catch((err: unknown) => {
        throw err instanceof Error && err.message.startsWith("link-") ? err : new Error("link-failed", { cause: err });
      });
      const init: RequestInit = {
        redirect: "manual",
        signal: requestSignal,
        headers: { accept: "text/html,application/pdf;q=0.9,*/*;q=0.1" },
      };
      try {
        const target = addresses[0];
        if (pin && target) {
          await agent?.close();
          agent = null;
          const pinned = await fetchPinned(current, target, init);
          agent = pinned.agent;
          response = pinned.response;
        } else {
          response = await fetchImpl(current.toString(), init);
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError")
          throw new Error("link-timeout");
        throw new Error("link-failed");
      }
      idle.touch();
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || hop === MAX_REDIRECTS)
          throw new Error("link-redirect");
        current = new URL(location, current);
        continue;
      }
      break;
    }
    if (!response || !response.ok) {
      await response?.body?.cancel();
      throw new Error("link-failed");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readLinkBody(response, idle.touch);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError")
        throw new Error("link-timeout");
      throw err;
    }
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (
      type.includes("application/pdf") ||
      current.pathname.toLowerCase().endsWith(".pdf")
    ) {
      return {
        finalUrl: current.toString(),
        title: pdfTitle(current),
        markdown: "",
        pdf: bytes,
      };
    }
    const html = decodeHtml(bytes, type);
    const article = await articleFromHtml(html, current.toString());
    return {
      finalUrl: current.toString(),
      title: article.title,
      markdown: article.markdown,
      pdf: null,
    };
  } finally {
    controller.abort();
    idle.clear();
    await agent?.close();
  }
}

/** A text node's square brackets while a page is written, before `placeBrackets` decides how each is kept. */
const OPEN = "\uE000";
const CLOSE = "\uE001";

/**
 * The text's marked brackets, plain where they make no link: a `]` before `(`, `[` or `:` keeps its escape, and the text
 * of a link keeps them as `&#91;` and `&#93;` unless they pair up. Never as `\[`, which would pair with a `\]` as math.
 */
function placeBrackets(text: string, linkText: boolean): string {
  if (linkText) {
    let depth = 0;
    for (const char of text) {
      if (char === OPEN) depth++;
      else if (char === CLOSE && --depth < 0) break;
    }
    if (depth !== 0) return text.replaceAll(OPEN, "&#91;").replaceAll(CLOSE, "&#93;");
  }
  return text
    .replace(new RegExp(`${CLOSE}(?=[(\\[:${OPEN}])`, "g"), linkText ? "&#93;" : "\\]")
    .replaceAll(OPEN, "[")
    .replaceAll(CLOSE, "]");
}

/** Stands for a formula of a page until the page is written, so that its LaTeX is neither escaped nor read as text. */
const FORMULA = "\uE002";

/**
 * Puts a mark in the place of each formula a page draws, and returns what each mark stands for, as `$…$` or `$$…$$`. KaTeX,
 * MediaWiki and MathJax keep a formula's LaTeX beside the drawing or in a script, so the page's text would hold both or neither.
 */
function takeFormulas(document: ReturnType<typeof import("linkedom").parseHTML>["document"]): string[] {
  const formulas: string[] = [];
  for (const node of document.querySelectorAll('math, script[type^="math/tex"]')) {
    const drawn = node.localName === "math";
    const source = drawn
      ? (node.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? node.getAttribute("alttext"))
      : node.textContent;
    const latex = (source ?? "")
      .replace(/(?<!\\)%.*$/gm, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\{\\(?:display|text)style\s*(.*)\}$/, "$1")
      .trim();
    if (!latex || latex.includes("$")) continue;
    const display = drawn ? node.getAttribute("display") === "block" : /mode\s*=\s*display/.test(node.getAttribute("type") ?? "");
    const mark = `${FORMULA}${formulas.push(display ? `$$${latex}$$` : `$${latex}$`) - 1}${FORMULA}`;
    const whole = drawn ? (node.closest(".katex, .mwe-math-element, mjx-container") ?? node) : node;
    whole.replaceWith(document.createTextNode(mark));
  }
  return formulas;
}

/** The parsers load on the first page a student imports, not when the app starts. */
export async function articleFromHtml(
  html: string,
  pageUrl: string,
): Promise<{ title: string; markdown: string }> {
  const [{ parseHTML }, { Readability }, { default: TurndownService }] =
    await Promise.all([
      import("linkedom"),
      import("@mozilla/readability"),
      import("turndown"),
    ]);
  const { document } = parseHTML(html);
  const formulas = takeFormulas(document);
  const withFormulas = (text: string) =>
    text.replace(new RegExp(`${FORMULA}(\\d+)${FORMULA}`, "g"), (_, at: string) => formulas[Number(at)] ?? "");
  for (const node of document.querySelectorAll("script, style, noscript"))
    node.remove();
  const article = new Readability(document, { charThreshold: 20 }).parse();
  const title = withFormulas(
    article?.title?.trim() ||
      document.querySelector("title")?.textContent?.trim() ||
      pageUrl,
  );
  const content = article?.content ?? document.body?.innerHTML ?? "";
  const service = new TurndownService({ headingStyle: "atx" });
  // Turndown escapes every square bracket, and `\[ … \]` is display math to the viewer, so a footnote such as `[1]` was
  // drawn as a formula. A text node's brackets are marked here and placed once the whole page is written (`placeBrackets`),
  // because whether a `]` could make a link depends on what follows it, which may be the next node.
  const escape = service.escape.bind(service);
  service.escape = (text) =>
    escape(text.replace(/[\uE000\uE001]/g, ""))
      .replace(/\\\[/g, OPEN)
      .replace(/\\\]/g, CLOSE);
  const link = service.rules.forNode(parseHTML('<a href="x">x</a>').document.querySelector("a")!);
  service.addRule("linkWithBrackets", {
    filter: (node, options) => typeof link.filter === "function" && link.filter(node, options),
    replacement: (text, node, options) => link.replacement!(placeBrackets(text, true), node, options),
  });
  const markdown = withFormulas(placeBrackets(service.turndown(content), false)).trim();
  if (markdown.replace(/\s/g, "").length < 40) throw new Error("page-empty");
  return { title, markdown };
}
