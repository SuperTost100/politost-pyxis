import { useQueries, useQuery } from "@tanstack/react-query";
import { stripCheckFences, type AnchoredCheck, type MathCheck } from "@shared/math-check";
import { createContext, Fragment, isValidElement, memo, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import { checkQuery, textClaims } from "../lib/mathChecks";
import { reachScrollingFormulas } from "../lib/scrollingFormulas";
import { citedPassage, type KnownPassage } from "../markdown/citations";
import { KnownPassages } from "../markdown/knownPassages";
import { rehypeBareSubscripts } from "../markdown/bareSubscripts";
import { rehypeBoxes } from "../markdown/boxes";
import { rehypeMarks } from "../markdown/marks";
import { splitPieces } from "../markdown/pieces";
import { rehypePlugins, remarkPlugins } from "../markdown/plugins";
import { markdownSource } from "../markdown/source";
import { BoxHead } from "./BookBox";
import { CheckBadge } from "./CheckBadge";
import { PythonBlock, RunnablePython } from "./PythonBlock";
import { Figure } from "./Figure";
import { darkFigureKey, figureKey, parseFigure } from "@shared/smart-text";
import { TOOL_FENCE } from "@shared/tool-blocks";
import { CHART_FENCE, QUESTION_FENCE, chatQuestion } from "@shared/chat-blocks";
import { ChartBlock } from "./ChartBlock";
import { QuestionBlock } from "./QuestionBlock";
import "./MarkdownView.css";

export type { KnownPassage };

/** After KaTeX: a book's boxes, each check beside its step, and paragraphs of nothing but marks hidden. */
const viewRehypePlugins = [...rehypePlugins, rehypeBoxes, rehypeMarks];
/** For a text whose formulas may come without dollar signs, such as a grader's feedback. */
const looseRehypePlugins = [...viewRehypePlugins, rehypeBareSubscripts];

const urlTransform = (url: string) =>
  /^(?:cite:p|mathcheck:)\d+$/.test(url) || HELD_MATH.test(url) ? url : defaultUrlTransform(url);

/** The link `holdOpenMath` writes for a formula whose closing delimiter has not arrived: its kind and the characters so far. */
const HELD_MATH = /^pyxis-math:(inline|display):(\d+)$/;

/** What the shared renderers below need from the message they draw. */
type MarkdownScope = {
  claims: MathCheck[];
  canRun: boolean;
  knownPassage?: KnownPassage;
  figures?: Record<string, string>;
  drawing: boolean;
  toolBlock?: (line: string) => ReactNode;
  blocks?: ChatBlocks;
};

/**
 * A chat reply's own blocks (```pyxis-chart, ```pyxis-question): the student's stored answers by question id, and what
 * «Controlla» and «Un'altra domanda» do. Without it the view draws those fences as code, as anywhere else.
 */
export type ChatBlocks = {
  answers?: Record<string, number>;
  onCheck?: (questionId: string, pick: number) => Promise<number>;
  onAnother?: () => void;
  /** The question «Un'altra domanda» is offered on: the chat's latest one, so a request never refers to an older card. */
  anotherFor?: string;
  /** A question has an option picked and not checked yet (true), or no longer (false). */
  onPicking?: (questionId: string, picking: boolean) => void;
};
const Scope = createContext<MarkdownScope>({ claims: [], canRun: false, drawing: false });


const components: Components = {
  a: function Link({ href, children: linkChildren, node: _node, ...rest }) {
    const { claims, knownPassage } = useContext(Scope);
    const held = href?.match(HELD_MATH);
    if (held) return <FormulaPending display={held[1] === "display"} size={Number(held[2])} />;
    const check = href?.match(/^mathcheck:(\d+)$/);
    if (check) {
      const claim = claims[Number(check[1])];
      return claim ? <AsyncCheck claim={claim} /> : null;
    }
    // A citation mark: nothing to read or click in the text, only the place the sources row tints the words before.
    const id = knownPassage ? citedPassage(href, knownPassage) : null;
    if (id !== null) return <span className="px-cite-mark" data-cite={id} />;
    // A cite: link the reply wrote for a passage it was never given: its text, not a mark and not a link.
    if (href?.startsWith("cite:")) return <>{linkChildren}</>;
    return (
      <a href={href} {...rest} rel="noreferrer" target="_blank">
        {linkChildren}
      </a>
    );
  },
  // The first line of a book's box (`rehypeBoxes`); Markdown itself has no `header`.
  header: BoxHead,
  // The checks of one step (`rehypeMarks`): its failures each say so, and its passes share one mark.
  div: function Div({ node, children: divChildren, ...rest }) {
    const classes = node?.properties?.["className"];
    if (Array.isArray(classes) && classes.includes("px-check-slot")) {
      const indexes = (node?.children ?? []).flatMap((child) => {
        const href = child.type === "element" ? String(child.properties?.["href"] ?? "") : "";
        const index = href.match(/^mathcheck:(\d+)$/)?.[1];
        return index === undefined ? [] : [Number(index)];
      });
      return <CheckSlot indexes={indexes} />;
    }
    return <div {...rest}>{divChildren}</div>;
  },
  // The corner of a table, or a heading merged with the one before it, is empty: a heading with no name says nothing to a
  // screen reader, so it is drawn as a cell.
  th: ({ children: headChildren, node, ...rest }) => (node?.children.length ? <th {...rest}>{headChildren}</th> : <td {...rest} />),
  // A wide table scrolls in its own box instead of pushing the page sideways.
  table: ({ children: tableChildren, node: _node, ...rest }) => (
    <div className="px-table-scroll" tabIndex={0}>
      <table {...rest}>{tableChildren}</table>
    </div>
  ),
  pre: function Pre({ children: preChildren, node: _node, ...rest }) {
    const { canRun, figures, drawing, toolBlock, blocks } = useContext(Scope);
    let codeText = "";
    let lang = "";
    const child = Array.isArray(preChildren) ? preChildren[0] : preChildren;
    if (isValidElement(child) && child.props) {
      const props = child.props as {
        className?: string;
        children?: unknown;
      };
      lang = props.className?.replace("language-", "") ?? "";
      codeText = String(props.children ?? "").replace(/\n$/, "");
    }
    if (lang === "python" && canRun) return <PythonBlock code={codeText} />;
    // What a Pyxis tool did, which the page that shows the reply draws; elsewhere nothing.
    if (lang === TOOL_FENCE) return <>{toolBlock?.(codeText.trim()) ?? null}</>;
    // A chart or a practice question the reply wrote: drawn by the app, never shown as its JSON.
    if (blocks && lang === CHART_FENCE) return <ChartBlock body={codeText} drawing={drawing} />;
    if (blocks && lang === QUESTION_FENCE) {
      const question = chatQuestion(codeText);
      return (
        <QuestionBlock
          question={question}
          pick={question ? blocks.answers?.[question.id] : undefined}
          drawing={drawing}
          onCheck={blocks.onCheck}
          onAnother={question && question.id === blocks.anotherFor ? blocks.onAnother : undefined}
          onPicking={blocks.onPicking}
        />
      );
    }
    // Figure code is for the sandbox, never shown: the image, a placeholder while it is drawn, or nothing.
    if (lang === "pyxis-figure") {
      const figure = parseFigure(codeText);
      const key = figure ? figureKey(figure.code, figure.figureKind) : undefined;
      const image = key ? figures?.[key] : undefined;
      const darkImage = key ? figures?.[darkFigureKey(key)] : undefined;
      // While the reply is being drawn each figure shows its picture the moment it is there, and keeps its working state
      // until then. One left out is told as an empty picture, and its place goes.
      return <Figure caption={figure?.caption ?? ""} image={image} darkImage={darkImage} drawing={drawing && image === undefined} />;
    }
    return (
      <div className="px-code-block">
        <pre className="px-code-pre" tabIndex={0} {...rest}>
          {preChildren}
        </pre>
      </div>
    );
  },
};

/** Memoized: a long chat re-renders around its messages, and parsing Markdown and math again is the costly part. */
export const MarkdownView = memo(function MarkdownView({
  children,
  variant = "reading",
  knownPassage,
  runnable,
  checks,
  figures,
  drawing = false,
  cut = false,
  toolBlock,
  blocks,
  bareSubscripts = false,
}: {
  children: string;
  checks?: AnchoredCheck[];
  /** Images of the answer's ```pyxis-figure blocks, by `figureKey`. A block without one shows nothing. */
  figures?: Record<string, string>;
  /**
   * The answer is still being written: a figure without an image is still to be drawn, and a formula whose closing
   * delimiter has not arrived is a placeholder until it closes.
   */
  drawing?: boolean;
  /** The answer was stopped before its end: a formula it left unfinished is not drawn. */
  cut?: boolean;
  variant?: "reading" | "body";
  /**
   * Which [Pn] marks name a passage the page knows: those become anchors for the sources row, and a mark for any other is
   * left out. Without it (or `KnownPassages` around the view) the text's [Pn] is shown as it is stored.
   */
  knownPassage?: KnownPassage;
  /** Python blocks get an editor and a Run button; defaults to on inside tutor messages. */
  runnable?: boolean;
  /** Draws a ```pyxis-tool block from its one line (a tool result's id, or `pending:<tool>`). Without it they show nothing. */
  toolBlock?: (line: string) => ReactNode;
  /** Draws the chat's chart and question blocks; see `ChatBlocks`. */
  blocks?: ChatBlocks;
  /** A model's words outside a lesson or a chat: a formula left in plain text ("C_V") still gets its subscript. */
  bareSubscripts?: boolean;
}) {
  const inherited = useContext(RunnablePython);
  const pageKnows = useContext(KnownPassages);
  const known = knownPassage ?? pageKnows;
  const canRun = runnable ?? inherited;
  const claims = useMemo(() => textClaims(children, checks), [children, checks]);
  const source = useMemo(
    () =>
      markdownSource(
        stripCheckFences(children),
        known,
        drawing,
        claims.map((claim) => claim.step),
        cut,
      ),
    [children, known, claims, drawing, cut],
  );
  const scope = useMemo(
    () => ({ claims, canRun, knownPassage: known, figures, drawing, toolBlock, blocks }),
    [claims, canRun, known, figures, drawing, toolBlock, blocks],
  );
  const parts = useMemo(() => [source], [source]);
  return <MarkdownParts parts={parts} scope={scope} variant={variant} bareSubscripts={bareSubscripts} />;
});

/** Memoized: the same text skips the parse, and the renderers read a changed scope from context. */
const MarkdownPart = memo(function MarkdownPart({ source, bareSubscripts }: { source: string; bareSubscripts?: boolean }) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={bareSubscripts ? looseRehypePlugins : viewRehypePlugins}
      skipHtml
      urlTransform={urlTransform}
      components={components}
    >
      {source}
    </ReactMarkdown>
  );
});

/** One text drawn from its parts in order; `first` is the place of the first one in the whole text. */
function MarkdownParts({
  parts,
  first = 0,
  scope,
  variant,
  bareSubscripts,
}: {
  parts: readonly string[];
  first?: number;
  scope: MarkdownScope;
  variant: "reading" | "body";
  bareSubscripts?: boolean;
}) {
  const text = useRef<HTMLDivElement>(null);
  useEffect(() => (text.current ? reachScrollingFormulas(text.current) : undefined), [parts]);
  return (
    <div ref={text} className={["px-markdown", `is-${variant}`].join(" ")}>
      <Scope.Provider value={scope}>
        {parts.map((part, index) => (
          <Fragment key={first + index}>
            {index > 0 ? "\n" : null}
            <MarkdownPart source={part} bareSubscripts={bareSubscripts} />
          </Fragment>
        ))}
      </Scope.Provider>
    </div>
  );
}

/** A text read and cut for `MarkdownPieces`. */
export type ReadMarkdown = { claims: MathCheck[]; pieces: string[] };

/** Reads a text for `MarkdownPieces`. A math check goes beside the step before it, so a text with checks is one piece. */
export function readMarkdown(text: string): ReadMarkdown {
  const claims = textClaims(text);
  const source = markdownSource(stripCheckFences(text), undefined, false, claims.map((claim) => claim.step));
  return { claims, pieces: claims.length > 0 ? [source] : splitPieces(source) };
}

/** The pieces `from` to `to` of a text, drawn as `MarkdownView` draws the whole. */
export const MarkdownPieces = memo(function MarkdownPieces({ read, from, to }: { read: ReadMarkdown; from: number; to: number }) {
  const canRun = useContext(RunnablePython);
  const scope = useMemo(() => ({ claims: read.claims, canRun, drawing: false }), [read, canRun]);
  const parts = useMemo(() => read.pieces.slice(from, to), [read, from, to]);
  return <MarkdownParts parts={parts} first={from} scope={scope} variant="reading" />;
});

/** A formula still being written: a quiet bar of about its size, in the place the formula will be drawn. */
function FormulaPending({ display, size }: { display: boolean; size: number }) {
  return (
    <span
      className={display ? "px-formula-pending is-display" : "px-formula-pending"}
      style={display ? undefined : { width: `${Math.min(2 + size * 0.5, 14)}em` }}
      aria-hidden
    />
  );
}

/** A step's check, run when the step is drawn. While it runs nothing shows: the sources row says the checks are running. */
function AsyncCheck({ claim }: { claim: MathCheck }) {
  const result = useQuery(checkQuery(claim));
  return result.data || result.isError ? <CheckBadge state={result.data?.state ?? "none"} reason={result.data?.reason} /> : null;
}

/**
 * The checks of one step, run when the step is drawn: each failure under the step with its reason, and one mark beside it
 * for the ones that passed, however many, so the student sees one icon and the keyboard stops once. While they run
 * nothing shows: the sources row says the checks are running.
 */
function CheckSlot({ indexes }: { indexes: number[] }) {
  const { claims } = useContext(Scope);
  const own = indexes.map((index) => claims[index]).filter((claim): claim is MathCheck => claim !== undefined);
  const results = useQueries({ queries: own.map(checkQuery) });
  const passed = results.filter((result) => result.data?.state === "verified").length;
  return (
    <div className="px-check-slot">
      {results.map((result, index) =>
        result.data?.state === "failed" ? <CheckBadge key={index} state="failed" reason={result.data.reason} /> : null,
      )}
      {passed > 0 ? <CheckBadge state="verified" count={passed} /> : null}
    </div>
  );
}
