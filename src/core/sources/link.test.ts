import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/connection";
import { articleFromHtml, fetchSnapshot, linkExcerpt } from "./link";
import { createRunner } from "../jobs/runner";
import { enqueueSourceData, registerSourceJobs } from "./jobs";
import { extractPlain } from "./documents";
import { sourceHandlers } from "./handlers";

type PinnedRequest = {
  dispatcher: {
    options: {
      connect: {
        lookup: (
          hostname: string,
          options: unknown,
          callback: (
            error: null,
            addresses: Array<{ address: string; family: number }>,
          ) => void,
        ) => void;
      };
    };
  };
  signal: AbortSignal;
};
const transport = vi.hoisted(() => ({
  calls: [] as PinnedRequest[],
  mode: "normal",
  cancelled: false,
}));
vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34" }],
}));
vi.mock("undici", () => ({
  Agent: class {
    constructor(public options: unknown) {}
    async close() {
      if (transport.mode === "error-stream" && !transport.cancelled)
        await new Promise(() => {});
    }
  },
  fetch: async (_url: string, options: PinnedRequest) => {
    transport.calls.push(options);
    if (transport.mode === "wait")
      return new Promise<Response>((_, reject) =>
        options.signal.addEventListener(
          "abort",
          () => reject(options.signal.reason),
          { once: true },
        ),
      );
    if (transport.mode === "error-stream")
      return new Response(
        new ReadableStream({
          cancel() {
            transport.cancelled = true;
          },
        }),
        { status: 503 },
      );
    return asResponse(article, 200, { "content-type": "text/html" });
  },
}));

const article = `<!doctype html><html><head><title>Cinematica</title>
<script>SECRET_TOKEN alert(1)</script></head><body>
<article><h1>Cinematica</h1>
<p>${"La velocità è la derivata dello spazio rispetto al tempo. ".repeat(30)}</p>
</article></body></html>`;

function asResponse(
  body: string,
  status: number,
  headers: Record<string, string> = {},
): Response {
  const bytes = new TextEncoder().encode(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: null,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

const publicHost = async () => ["93.184.216.34"];
afterEach(() => vi.restoreAllMocks());

describe("link import", () => {
  it("drops scripts and keeps the article", async () => {
    const page = await articleFromHtml(article, "https://example.com/c");
    expect(page.title).toBe("Cinematica");
    expect(page.markdown).toContain("velocità");
    expect(page.markdown).not.toContain("SECRET_TOKEN");
  });

  it("keeps a page's square brackets plain, so a footnote is not read as a formula", async () => {
    const page = await articleFromHtml(
      "<html><body><article><p>Water[1] is wet [edit] and costs $5 to $10. a[i] and \\[x\\] stay as written.</p>" +
        "<p>[2](not a link) and</p><p>[3]: not a definition, with a <a href=\"https://example.com/n\">real link</a>.</p></article></body></html>",
      "https://example.com/w",
    );
    expect(page.markdown).toContain("Water[1] is wet [edit] and costs $5 to $10. a[i] and \\\\[x\\\\] stay");
    expect(page.markdown).toContain("[2\\](not a link)");
    expect(page.markdown).toContain("[3\\]: not a definition");
    expect(page.markdown).toContain("[real link](https://example.com/n)");
  });

  it("keeps links whole when their text has brackets, and never makes one from brackets split across tags", async () => {
    const page = await articleFromHtml(
      "<html><body><article><p>A footnote<sup><a href=\"https://example.com/w#n1\">[1]</a></sup> and " +
        "<a href=\"https://example.org/a\">next ] section</a> and <a href=\"https://example.org/b\">array[i</a>, " +
        "then [x]<span>(https://example.org/c)</span> as plain text, long enough to keep.</p></article></body></html>",
      "https://example.com/w",
    );
    expect(page.markdown).toContain("[[1]](https://example.com/w#n1)");
    expect(page.markdown).toContain("[next &#93; section](https://example.org/a)");
    expect(page.markdown).toContain("[array&#91;i](https://example.org/b)");
    expect(page.markdown).toContain("[x\\](https://example.org/c)");
    expect(page.markdown).not.toContain("\\[");
  });

  it("follows a few redirects to the page it saves", async () => {
    let calls = 0;
    const fetchImpl = (async (url: string) => {
      calls += 1;
      if (calls === 1)
        return asResponse("", 302, { location: "https://example.com/final" });
      expect(url).toBe("https://example.com/final");
      return asResponse(article, 200, { "content-type": "text/html" });
    }) as typeof fetch;
    const page = await fetchSnapshot("https://example.com/start", fetchImpl, publicHost);
    expect(page.finalUrl).toBe("https://example.com/final");
    expect(page.markdown).toContain("derivata");
  });

  it("calls a host it cannot look up a link that failed, and looks up an IPv6 address without its brackets", async () => {
    // Offline, or a mistyped host: the student reads why the link failed, not a generic import error.
    const offline = Object.assign(new Error("getaddrinfo ENOTFOUND example.invalid"), { code: "ENOTFOUND" });
    await expect(
      fetchSnapshot("https://example.invalid/notes", fetch, async () => {
        throw offline;
      }),
    ).rejects.toThrow(/^link-failed$/);
    const looked: string[] = [];
    const page = await fetchSnapshot(
      "https://[2606:4700::1111]/notes",
      (async () => asResponse(article, 200, { "content-type": "text/html" })) as typeof fetch,
      async (hostname) => {
        looked.push(hostname);
        return ["2606:4700::1111"];
      },
    );
    expect(looked).toEqual(["2606:4700::1111"]);
    expect(page.markdown).toContain("velocità");
  });

  it("refuses a page that is almost empty", async () => {
    await expect(
      fetchSnapshot(
        "https://example.com/empty",
        (async () =>
          asResponse(
            "<html><body><p>Hi</p></body></html>",
            200,
          )) as typeof fetch,
        publicHost,
      ),
    ).rejects.toThrow(/page-empty/);
  });

  it("refuses a link that points at the local network", async () => {
    await expect(
      fetchSnapshot("http://127.0.0.1/notes", fetch, publicHost),
    ).rejects.toThrow(/link-private/);
    await expect(
      fetchSnapshot("http://10.0.0.4/notes", fetch, async () => ["10.0.0.4"]),
    ).rejects.toThrow(/link-private/);
    await expect(
      fetchSnapshot("http://[::ffff:127.0.0.1]/notes", fetch, async () => [
        "::ffff:127.0.0.1",
      ]),
    ).rejects.toThrow(/link-private/);
    await expect(
      fetchSnapshot("http://[fe90::1]/notes", fetch, async () => ["fe90::1"]),
    ).rejects.toThrow(/link-private/);
    await expect(
      fetchSnapshot("http://[ff02::1]/notes", fetch, async () => ["ff02::1"]),
    ).rejects.toThrow(/link-private/);
    await expect(
      fetchSnapshot("http://[fec0::1]/notes", fetch, async () => ["fec0::1"]),
    ).rejects.toThrow(/link-private/);
  });

  it("names a link to this computer or a private network apart from one that is not http", async () => {
    const db = openDatabase(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "pyxis-link-private-"));
    try {
      const handlers = sourceHandlers(db, dir, createRunner(db, () => {}));
      await expect(handlers.linkPreview({ url: "http://127.0.0.1:9111/limiti.html" })).rejects.toMatchObject({
        messageKey: "sources.linkPrivate",
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a non-http link", async () => {
    await expect(fetchSnapshot("file:///etc/passwd")).rejects.toThrow(
      /link-scheme/,
    );
  });
});

it("link import jobs keep DNS pinning while composing cancellation", async () => {
  const db = openDatabase(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "pyxis-link-job-"));
  transport.calls.length = 0;
  const unpinned = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unpinned transport must not run"));
  const runner = createRunner(db, () => {});
  registerSourceJobs(db, dir, runner, async () => ({
    document: extractPlain("Source text", false),
  }));
  const result = enqueueSourceData(
    db,
    dir,
    runner,
    new Uint8Array(),
    ".md",
    "Link",
    "https://rebind.example/article",
  );
  await expect
    .poll(() =>
      db.prepare("SELECT state FROM jobs WHERE id = ?").get(result.jobId),
    )
    .toEqual({ state: "succeeded" });
  expect(transport.calls).toHaveLength(1);
  expect(unpinned).not.toHaveBeenCalled();
  const call = transport.calls[0]!;
  expect(call.signal).toBeInstanceOf(AbortSignal);
  const callback = vi.fn();
  call.dispatcher.options.connect.lookup(
    "rebind.example",
    { all: true },
    callback,
  );
  expect(callback).toHaveBeenCalledWith(null, [
    { address: "93.184.216.34", family: 4 },
  ]);
  call.dispatcher.options.connect.lookup("rebind.example", {}, callback);
  expect(callback).toHaveBeenLastCalledWith(null, "93.184.216.34", 4);
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("caller cancellation reaches the pinned transport during the request", async () => {
  const controller = new AbortController();
  const before = transport.calls.length;
  transport.mode = "wait";
  try {
    const request = fetchSnapshot(
      "https://example.com/article",
      undefined,
      publicHost,
      controller.signal,
    );
    await vi.waitFor(() =>
      expect(transport.calls.length).toBeGreaterThan(before),
    );
    const signal = transport.calls.at(-1)!.signal;
    expect(signal.aborted).toBe(false);
    controller.abort();
    await expect(request).rejects.toThrow("link-timeout");
    expect(signal.aborted).toBe(true);
  } finally {
    transport.mode = "normal";
  }
});

it("cancels an endless failed-response body before closing its pinned agent", async () => {
  transport.mode = "error-stream";
  transport.cancelled = false;
  try {
    await expect(
      fetchSnapshot("https://example.com/article", undefined, publicHost),
    ).rejects.toThrow("link-failed");
    expect(transport.cancelled).toBe(true);
  } finally {
    transport.mode = "normal";
  }
});

describe("link details", () => {
  function bytesResponse(bytes: Uint8Array, headers: Record<string, string>): Response {
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      body: null,
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    } as unknown as Response;
  }
  // "velocità" in Latin-1: the à is the single byte 0xE0, which is not valid UTF-8.
  const latin1 = (text: string) => Uint8Array.from([...text].map((char) => char.charCodeAt(0)));
  const body = `<p>${"La velocità è la derivata dello spazio rispetto al tempo. ".repeat(10)}</p>`;

  it("names a PDF link after its file, decoded", async () => {
    const page = await fetchSnapshot(
      "https://example.com/corsi/Appunti%20di%20Fisica%20%C3%A8.pdf",
      (async () => bytesResponse(new Uint8Array([37, 80, 68, 70]), { "content-type": "application/pdf" })) as typeof fetch,
      publicHost,
    );
    expect(page.title).toBe("Appunti di Fisica è");
  });

  /** A PDF that arrives in `parts` pieces, `gapMs` apart, and stops sending after `stallAfter` of them. */
  const slowPdf = (parts: number, gapMs: number, stallAfter = parts) =>
    (async (_url: string, init: RequestInit) => {
      let sent = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            controller.error(new DOMException("The operation was aborted.", "AbortError"));
          });
        },
        pull(controller) {
          if (sent === parts) return controller.close();
          if (sent === stallAfter) return new Promise<void>(() => {});
          return new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              sent += 1;
              controller.enqueue(new Uint8Array(1024).fill(37));
              resolve();
            }, gapMs);
          });
        },
      });
      return new Response(body, { headers: { "content-type": "application/pdf" } });
    }) as unknown as typeof fetch;

  it("waits for a slow download as long as data keeps arriving, and gives up when it stops", async () => {
    const page = await fetchSnapshot("https://example.com/slow.pdf", slowPdf(8, 40), publicHost, undefined, 120);
    expect(page.pdf?.byteLength).toBe(8 * 1024);
    const started = Date.now();
    await expect(
      fetchSnapshot("https://example.com/stalled.pdf", slowPdf(8, 10, 2), publicHost, undefined, 120),
    ).rejects.toThrow("link-timeout");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reads a page in the charset its header names", async () => {
    const page = await fetchSnapshot(
      "https://example.com/latin",
      (async () =>
        bytesResponse(latin1(`<html><head><title>Cinematica</title></head><body>${body}</body></html>`), {
          "content-type": "text/html; charset=ISO-8859-1",
        })) as typeof fetch,
      publicHost,
    );
    expect(page.markdown).toContain("velocità");
  });

  it("reads a page in the charset its meta tag names", async () => {
    const page = await fetchSnapshot(
      "https://example.com/latin",
      (async () =>
        bytesResponse(
          latin1(`<html><head><meta charset="windows-1252"><title>Cinematica</title></head><body>${body}</body></html>`),
          { "content-type": "text/html" },
        )) as typeof fetch,
      publicHost,
    );
    expect(page.markdown).toContain("velocità");
  });

  it("calls text that is not a web address a link it cannot save", async () => {
    await expect(fetchSnapshot("appunti di fisica")).rejects.toThrow(/link-scheme/);
    const db = openDatabase(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "pyxis-link-invalid-"));
    try {
      const handlers = sourceHandlers(db, dir, createRunner(db, () => {}));
      await expect(handlers.link({ url: "appunti di fisica" })).rejects.toMatchObject({
        messageKey: "sources.linkScheme",
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("link preview text", () => {
  it("shows a page's Markdown as plain text, cut at a word", () => {
    const markdown =
      'In [matematica](https://it.wikipedia.org/wiki/Matematica "Matematica"), il **limite di una funzione** in un ' +
      "[punto di accumulazione](https://it.wikipedia.org/wiki/Punto_di_accumulazione)[[1]](#cite_note-1) per il suo " +
      "dominio esprime la quantità a cui tende il valore assunto dalla _funzione_ all'avvicinarsi del suo argomento.";
    const excerpt = linkExcerpt(markdown, 120);
    expect(excerpt).toBe(
      "In matematica, il limite di una funzione in un punto di accumulazione[1] per il suo dominio esprime la quantità a cui…",
    );
    expect([...excerpt].length).toBeLessThanOrEqual(120);
  });

  it("joins headings and paragraphs with a space and keeps a short page whole", () => {
    expect(linkExcerpt("# Limiti\n\nUna `f(x)` tende a $L$.\n\n- primo\n- secondo", 400)).toBe(
      "Limiti Una f(x) tende a L. primo secondo",
    );
  });

  it("writes a formula as signs, not as its code", () => {
    expect(linkExcerpt("L'insieme $A = \\{1, 2\\}$ e\n\n$$\n  x^{2}\n$$", 400)).toBe("L'insieme A = {1, 2} e x²");
    expect(linkExcerpt("La media $\\bar{x} = \\frac{1}{n}\\sum x_i$ e l'area\n\n$$\nA = \\pi r^{2}\n$$", 400)).toBe(
      "La media x\u0304 = 1/n ∑ xᵢ e l'area A = π r²",
    );
  });

  it("writes the formulas of a page as signs, however the page holds them", async () => {
    const tex = (latex: string) => `<annotation encoding="application/x-tex">${latex}</annotation>`;
    const page = (body: string) => `<html><body><article><p>${body}, che qui si usa per un corpo che si muove lungo una retta.</p></article></body></html>`;
    const read = async (body: string) => linkExcerpt((await articleFromHtml(page(body), "https://example.com/f")).markdown).split(", che qui")[0];
    // Typed for MathJax, which draws it in the browser.
    expect(await read("La legge \\(x_1 = \\frac{a}{b}\\) e \\[E = mc^2\\]")).toBe("La legge x₁ = a/b e E = mc²");
    // Drawn by KaTeX.
    expect(
      await read(
        `La legge <span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>x</mi><mn>1</mn></mrow>${tex("x_1")}</semantics></math></span><span class="katex-html" aria-hidden="true">x1</span></span> vale`,
      ),
    ).toBe("La legge x₁ vale");
    // Wikipedia's, with the MathML hidden behind a picture.
    expect(
      await read(
        `La legge <span class="mwe-math-element"><span style="display: none;"><math alttext="{\\displaystyle \\omega ^{2}}"><semantics><mi>w</mi>${tex("{\\displaystyle \\omega ^{2}}")}</semantics></math></span><img src="w.svg" alt="{\\displaystyle \\omega ^{2}}"></span> vale`,
      ),
    ).toBe("La legge ω² vale");
    // Left in a script by MathJax 2.
    expect(await read('La legge <script type="math/tex">v_0 % iniziale</script> vale')).toBe("La legge v₀ vale");
    // A price stays a price.
    expect(await read("Costa $5 in tutto")).toBe("Costa $5 in tutto");
  });

  it("cuts a single long word where it has to", () => {
    expect(linkExcerpt("a".repeat(50), 10)).toBe(`${"a".repeat(9)}…`);
  });
});
