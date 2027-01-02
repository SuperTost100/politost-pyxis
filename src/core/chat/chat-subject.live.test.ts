import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { acknowledgeProviders, configureDisclosure, endConversations, setScratch } from "../engine/funnel";
import { createRunner } from "../jobs/runner";
import { registerMapJobs } from "../maps/generate";
import { setRetrievalModel } from "../sources/retrieve";
import { registerQuizJobs } from "../study/quizJobs";
import { tempDir } from "../test-temp";
import { setToolRunner } from "../tools/jobs";
import { chatToolList } from "../tools/registry";
import { SOLVER_TOOL } from "../tools/solver";
import { setTools, stopToolServer, type Tool } from "../tools/server";
import { askTurn, chatSubject } from "./turn";

/**
 * Chats about a book the Library holds without a subject, while another subject exists, on a signed-in CLI with made-up
 * books, a throwaway workspace and the pinned embedding model. It spends subscription usage, so it runs only with
 * PYXIS_LIVE_SUBJECT=1:
 *
 *   PYXIS_LIVE_SUBJECT=1 PYXIS_LIVE_ENGINE=claude/claude-sonnet-5-5/medium PYXIS_LIVE_SCENARIOS=followups,change \
 *   PYXIS_LIVE_RUNS=3 PYXIS_LIVE_OUT=.tmp/chat-subject npm test -- src/core/chat/chat-subject.live.test.ts
 *
 * Scenarios: `followups` asks for an example, one line and the formula of what was just explained; `change` moves to the
 * other book's topic and follows up there; `book-map` asks for a map of the loose book, then names the subject, and waits
 * for the build; `topic-map` asks for a map of what was just explained; `building` asks about an exam still being built;
 * `foreign-names` has subjects named in English in an Italian chat, and answers with the first follow-up the reply offers.
 * The stronger model is not offered, so every call runs on the engine named. Each turn's reply, the chat's subject after
 * it and the tool calls with what Pyxis answered go to PYXIS_LIVE_OUT as JSON.
 */
const live = process.env["PYXIS_LIVE_SUBJECT"] === "1";
const modelDir = resolve(process.env["PYXIS_TEST_E5"] ?? process.env["PYXIS_E5_DIR"] ?? ".tmp/e5");

const PHYSICS = [
  "Il lavoro di una forza costante è il prodotto scalare della forza per lo spostamento. Si misura in joule.",
  "Teorema dell'energia cinetica. Il lavoro della forza risultante su un punto materiale è uguale alla variazione della sua energia cinetica: $W = \\frac{1}{2} m v_f^2 - \\frac{1}{2} m v_i^2$.",
  "Dal teorema dell'energia cinetica segue lo spazio di frenata: un corpo di massa $m$ e velocità $v$ fermato da un attrito $\\mu m g$ percorre $d = v^2 / (2 \\mu g)$.",
  "La potenza è il lavoro compiuto nell'unità di tempo e si misura in watt.",
  "Nell'urto elastico si conservano la quantità di moto e l'energia cinetica; in quello anelastico solo la quantità di moto.",
  "Il momento angolare di un corpo rigido attorno a un asse fisso è il momento d'inerzia per la velocità angolare.",
];
const CALCULUS = [
  "Esempio numerico. Per il teorema della funzione implicita si calcola la derivata nel punto e si sostituiscono i valori: un esempio breve chiarisce l'enunciato del teorema.",
  "Matrice jacobiana. In ogni riga della matrice stanno le derivate parziali di una sola componente: una riga per componente, una colonna per variabile.",
  "Il teorema di Schwarz vale quando le derivate miste sono continue. Un esempio numerico mostra che senza questa ipotesi il teorema non vale.",
  "Campi conservativi. Un campo $F$ è conservativo se esiste un potenziale $\\varphi$ con $F = \\nabla \\varphi$; in un aperto semplicemente connesso basta che sia irrotazionale.",
  "Formula finale del lavoro di un campo conservativo: il potenziale nel punto finale meno il potenziale nel punto iniziale, $\\varphi(b) - \\varphi(a)$.",
  "Per i campi conservativi il lavoro lungo una curva chiusa è nullo. Esempio: $F = (2x, 2y)$ ha potenziale $x^2 + y^2$.",
  "Serie numeriche. Una serie geometrica converge quando la ragione ha modulo minore di uno.",
  "Riassumendo in una riga: la riga $i$ della matrice jacobiana è il gradiente della componente $i$. Una sola riga basta per una funzione scalare.",
  "Esempio breve. Il teorema di Fubini riduce un integrale doppio a due integrali semplici: ecco un esempio numerico del teorema sul quadrato unitario.",
  "Il teorema della divergenza, con un esempio numerico: il flusso uscente dal cubo è l'integrale della divergenza.",
  "Il teorema di Stokes e un breve esempio numerico sulla semisfera. Il teorema lega circuitazione e flusso del rotore.",
  "Il teorema di Weierstrass garantisce massimo e minimo su un compatto. Esempio numerico breve: una funzione su un disco.",
  "Riga per riga: riduzione di una matrice. Si somma a una riga un multiplo di una sola altra riga.",
  "La formula finale dell'integrale in coordinate polari ha lo jacobiano $\\rho$. Si usa solo la formula finale, senza rifare la dimostrazione.",
  "Formula finale per il volume in coordinate sferiche: lo jacobiano vale $\\rho^2 \\sin\\theta$.",
  "La formula di Taylor in due variabili usa il gradiente e la matrice hessiana. La formula finale si ferma al secondo ordine.",
];
const HEAT = [
  "La conduzione segue la legge di Fourier: il flusso termico è proporzionale al gradiente di temperatura.",
  "La convezione segue la legge di Newton del raffreddamento, con il coefficiente convettivo $h$.",
  "L'irraggiamento di un corpo nero segue la legge di Stefan-Boltzmann, $q = \\sigma T^4$.",
  "Il numero di Biot confronta la resistenza conduttiva interna con quella convettiva esterna.",
];

/** In a scenario's questions: what the student sends by pressing the first follow-up of the reply before. */
const FIRST_FOLLOWUP = "@first-followup";

type Book = { title: string; subject: string | null; texts: string[] };

async function embedder() {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.useFSCache = false;
  const extractor = await pipeline("feature-extraction", modelDir, { dtype: "q8", device: "cpu" });
  return async (text: string) => Float32Array.from((await extractor(text, { pooling: "mean", normalize: true })).data as Float32Array);
}

describe.skipIf(!live)("chats about a book without a subject, live", () => {
  it("stay on their book, file nothing in an unrelated subject and know the exam being built", { timeout: 120 * 60_000 }, async () => {
    const out = process.env["PYXIS_LIVE_OUT"] ?? ".tmp/chat-subject";
    mkdirSync(out, { recursive: true });
    setScratch(tempDir("pyxis-live-scratch-"));
    const embed = await embedder();
    setRetrievalModel(embed);
    const [provider, model, effort] = (process.env["PYXIS_LIVE_ENGINE"] ?? "claude/claude-sonnet-5-5/medium").split("/") as [string, string, string?];

    const open = async (books: Book[]) => {
      const db = openDatabase(":memory:");
      const pinned = JSON.stringify({ provider, model, ...(effort ? { effort } : {}) });
      const engines = db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES (?, ?, 1)");
      for (const feature of ["default", "chat", "plan", "map", "lesson", "cards"]) engines.run(feature, pinned);
      for (const [n, book] of books.entries()) {
        if (book.subject) db.prepare("INSERT OR IGNORE INTO subjects (id, name, created_at) VALUES (?, ?, 1)").run(`s-${book.subject}`, book.subject);
        db.prepare("INSERT INTO sources (id, subject_id, kind, title, status, library, created_at, updated_at) VALUES (?, ?, 'text', ?, 'ready', 1, 1, 1)").run(`b${n}`, book.subject ? `s-${book.subject}` : null, book.title);
        db.prepare("INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, 1, '{}', 1)").run(`d${n}`, `b${n}`);
        for (const [i, text] of book.texts.entries()) {
          const row = db.prepare("INSERT INTO passages (id, source_id, document_id, text, section_path, created_at) VALUES (?, ?, ?, ?, ?, 1)").run(`b${n}-p${i}`, `b${n}`, `d${n}`, text, `cap. ${i + 1}`);
          db.prepare("INSERT INTO passages_vec (passage_rowid, embedding) VALUES (?, ?)").run(BigInt(row.lastInsertRowid), Buffer.from((await embed(`passage: ${text}`)).buffer));
        }
      }
      configureDisclosure(db);
      acknowledgeProviders([provider]);
      const runner = createRunner(db, () => undefined);
      registerMapJobs(db, runner);
      registerQuizJobs(db, runner);
      setToolRunner(runner);
      const calls: Array<{ tool: string; args: unknown; text: string }> = [];
      setTools(
        chatToolList(db, true)
          .filter((tool) => tool.name !== SOLVER_TOOL)
          .map((tool): Tool => ({
            ...tool,
            async run(turn, args) {
              const outcome = await tool.run(turn, args);
              calls.push({ tool: tool.name, args, text: outcome.text });
              return outcome;
            },
          })),
      );
      return { db, calls };
    };

    const loosePhysics = [
      { title: "Fisica 1", subject: null, texts: PHYSICS },
      { title: "Analisi Matematica 2", subject: "Analisi 2", texts: CALCULUS },
    ];
    const looseCalculus = [
      { title: "Trasmissione del calore", subject: "Fisica tecnica", texts: HEAT },
      { title: "Analisi Matematica 2", subject: null, texts: CALCULUS },
    ];
    const scenarios: Record<string, { books: Book[]; questions: string[]; building?: true }> = {
      followups: {
        books: loosePhysics,
        questions: ["Qual è l'enunciato del teorema dell'energia cinetica?", "Fammi un esempio numerico breve del teorema", "Riassumi in una sola riga", "Dammi solo la formula finale"],
      },
      change: {
        books: loosePhysics,
        questions: ["Qual è l'enunciato del teorema dell'energia cinetica?", "Ora parliamo di campi conservativi: quando un campo è conservativo?", "Fammi un esempio breve", "Riassumi in una sola riga"],
      },
      "book-map": {
        books: looseCalculus,
        questions: ["Fammi una mappa molto dettagliata del libro Analisi Matematica 2, con almeno 50 concetti su tutti i capitoli", "Mettila in Fisica tecnica"],
      },
      "topic-map": {
        books: loosePhysics,
        questions: ["Qual è l'enunciato del teorema dell'energia cinetica?", "Fammi una mappa su questo argomento"],
      },
      building: {
        books: looseCalculus,
        questions: ["Fammi un quiz di 4 domande sulla trasmissione del calore", "A che punto è il mio esame di Fisica tecnica?"],
        building: true,
      },
      // No passages: nothing points to a subject, so the tool has to ask.
      "foreign-names": {
        books: [
          { title: "Dispense di fisica", subject: "Physics", texts: [] },
          { title: "Dispense di analisi", subject: "Calculus", texts: [] },
        ],
        questions: [
          "Fammi 3 flashcard da questo testo: The work done by the net force on a body equals the change of its kinetic energy. When the force is conservative, a potential exists whose gradient is the force, so the work depends only on the two end points. Along a closed curve that work is zero, and the sum of kinetic and potential energy stays the same.",
          FIRST_FOLLOWUP,
        ],
      },
    };
    const names = process.env["PYXIS_LIVE_SCENARIOS"]?.split(",") ?? Object.keys(scenarios);
    const wanted = names.flatMap((name) => Array.from({ length: Number(process.env["PYXIS_LIVE_RUNS"] ?? 1) }, () => name));
    const report: unknown[] = [];
    const failed: string[] = [];
    for (const name of wanted) {
      const { books, questions, building } = scenarios[name]!;
      const { db, calls } = await open(books);
      if (building) {
        db.prepare("INSERT INTO plans (id, subject_id, title, status, created_at, updated_at) VALUES ('exam', 's-Fisica tecnica', 'Fisica tecnica', 'building', 1, 1)").run();
        db.prepare("INSERT INTO plan_sources (plan_id, source_id) VALUES ('exam', 'b0')").run();
        db.prepare("INSERT INTO jobs (id, kind, state, params_json, created_at, updated_at) VALUES ('build', 'plan-build', 'running', '{\"planId\":\"exam\"}', 1, 1)").run();
      }
      let chatId: string | undefined;
      const turns: unknown[] = [];
      let offered: string[] = [];
      for (const question of questions) {
        const text = question === FIRST_FOLLOWUP ? (offered[0] ?? "(no follow-up)") : question;
        const before = calls.length;
        let body: string;
        try {
          const result = await askTurn(db, { chatId, text });
          chatId = result.chatId;
          body = result.message?.body ?? "";
          offered = result.message?.followups ?? [];
        } catch (err) {
          offered = [];
          failed.push(`${name}: ${text}`);
          body = `(failed) ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
        }
        turns.push({ text, body, offered, subject: chatId ? chatSubject(db, chatId) : null, tools: calls.slice(before) });
      }
      // A map the chat started is built for real, so its material shows.
      const builds = () => db.prepare("SELECT state, error, json_extract(params_json, '$.parts[0].passages[0].id') AS first FROM jobs WHERE kind = 'map-build'").all() as Array<{ state: string }>;
      while (builds().some((job) => job.state === "queued" || job.state === "running")) await new Promise((done) => setTimeout(done, 500));
      const maps = db.prepare("SELECT s.name AS subject, m.graph_json AS graph FROM maps m JOIN subjects s ON s.id = m.subject_id").all() as Array<{ subject: string; graph: string }>;
      report.push({
        scenario: name,
        turns,
        builds: builds(),
        maps: maps.map((map) => ({ subject: map.subject, labels: (JSON.parse(map.graph) as { maps: Array<{ graph: { nodes: Array<{ label: string }> } }> }).maps.map((one) => one.graph.nodes.map((node) => node.label)) })),
      });
      writeFileSync(join(out, `${provider}-${model}.json`), JSON.stringify(report, null, 2));
      endConversations();
      await stopToolServer();
      db.close();
    }
    // What the answers say is read in the report. A call that failed measured nothing.
    expect(failed).toEqual([]);
    expect(report.length).toBe(wanted.length);
  });
});
