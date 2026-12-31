import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ocrScratchRoot } from "./ocr-data";
import { ReusableWorker } from "./reusable-worker";

let workerDirectory = resolve("out/main");
export function setSourceWorkerDirectory(dir: string): void { workerDirectory = dir; }

// resourceLimits bound the V8 heap only. Buffers, WebAssembly memory and native decoders sit outside it, so the real
// bounds on those are the byte caps at each read and the archive limits in `zip-bounded.ts`, not this number.
const spawn = (name: string, data?: unknown) =>
  new Worker(join(workerDirectory, `${name}.js`), {
    workerData: data,
    ...(name === "extract-worker" ? { resourceLimits: { maxOldGenerationSizeMb: 2048, maxYoungGenerationSizeMb: 64 } } : {}),
  });
// A parked worker must not keep the process alive.
const spawnShared = (name: string, data?: unknown) => {
  const worker = spawn(name, data);
  worker.unref();
  return worker;
};

/**
 * Holds the ONNX Runtime addon open on this thread for the life of the process.
 *
 * Node keeps a process-wide table of the addons that worker threads have loaded and drops an addon's entry when the
 * last thread that loaded it closes (nodejs/node#48353, closed as not planned). `onnxruntime_binding.node` registers
 * itself from a static constructor, and the OS does not really unload it when Node asks: glibc pins an object that
 * defines a GNU_UNIQUE symbol (it has `Ort::Global<void>::api_`), and macOS dyld pins one that has thread-local
 * variables (libonnxruntime has them). So once every embed worker had exited (now only after a stuck or crashed one),
 * the next worker found the addon still mapped, no entry and no constructor run, and failed with
 * "Module did not self-register". Loading it here first keeps one reference, so every worker finds the entry.
 * It must run before the first embed worker is spawned. It only maps the addon: no session or environment is created.
 */
let pinnedAddon = false;
function pinInferenceAddon(): void {
  if (pinnedAddon) return;
  try {
    createRequire(join(workerDirectory, "embed-worker.js"))("onnxruntime-node/dist/binding.js");
    pinnedAddon = true;
  } catch {
    // Not installed here, such as a test pointing at stand-in workers. A real worker reports its own load error.
  }
}

/**
 * Holds the canvas addon that draws scanned pages open on this thread for the life of the process. A worker that loaded
 * it and then stopped could otherwise leave the addon's own thread running after the library was unloaded, which ends
 * the process on Windows; with this reference the library stays loaded. It only maps the addon.
 */
let pinnedCanvas = false;
function pinCanvasAddon(): void {
  if (pinnedCanvas) return;
  try {
    createRequire(join(workerDirectory, "extract-worker.js"))("@napi-rs/canvas");
    pinnedCanvas = true;
  } catch {
    // Not installed here; the worker reports its own load error.
  }
}

/**
 * Caps how many one-shot workers of a kind run at once, so a burst of requests queues instead of spawning a thread
 * and a model or a decoded photo for each. A waiting call can be cancelled.
 */
export class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async hold<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    while (this.active >= this.limit) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", leave);
          resolve();
        };
        const leave = () => {
          this.waiting.splice(this.waiting.indexOf(wake), 1);
          reject(signal?.reason);
        };
        this.waiting.push(wake);
        signal?.addEventListener("abort", leave, { once: true });
      });
    }
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}

/**
 * Reading an imported file holds a worker with up to 2 GiB of heap, and the job runner allows one local job per core,
 * so a drop of many large PDFs could start one per core. Two at a time, apart from the decode gate, so a chat photo
 * does not wait behind an import.
 */
const importGate = new Gate(2);
/** Decoding a photo, or reading a chat attachment, can take hundreds of MB, so two at a time. */
const decodeGate = new Gate(2);
/**
 * How long the reading of a Word or PowerPoint file may take. Their XML is parsed by libraries that can take minutes over a
 * damaged file: 400 KB of unclosed comments take half a minute, and twice as many take four times as long. The slowest
 * healthy files measured on a desktop computer took 4 s (3,000 pages of text, or 30 MB of XML) and 8 s (a table of 20,000
 * rows), so this is about ten times more than any of them needs, for a slow or busy computer. The time counts from the
 * worker's start, not from when the file joined the queue. PDFs and OCR have no limit: a long book rightly takes minutes.
 */
export const OFFICE_READ_LIMIT_MS = 90_000;
const OFFICE_EXTS = [".docx", ".pptx"];

/**
 * The one embedding thread. It keeps the model loaded between calls and serves them one at a time, in order. It
 * stays up for the life of core and releases the model after a minute without work: a thread with ONNX Runtime that
 * is terminated, or that exits near another one loading it, can abort the process (#58).
 */
const embedder = new ReusableWorker<{ dir: string; texts: string[] }, number[][]>(() => spawnShared("embed-worker"));

/** Fails embedding calls in flight and has the embedding thread release its model now, as it does after a minute idle. For tests. */
export function closeSourceWorkers(): void {
  embedder.unload();
}

/** Workers own extraction and inference; only core writes the database. */
export function runSourceWorker<T>(name: "extract-worker" | "embed-worker", input: unknown, signal?: AbortSignal): Promise<T> {
  if (name === "embed-worker") {
    const { dir, texts, urgent } = input as { dir: string; texts: string[]; urgent?: boolean };
    pinInferenceAddon();
    // Indexing jobs wait in turn, so the model loads once however many run. An urgent call (a search) goes before
    // them and waits only for the batch already running.
    return embedder.run({ dir, texts }, signal, urgent) as Promise<T>;
  }
  const mode = (input as { mode?: string }).mode;
  if (name === "extract-worker" && mode === "ocr-pdf") {
    pinCanvasAddon();
    // A batch of pages holds its worker for many seconds, so it waits with imports, not ahead of a chat photo.
    return importGate.hold(() => oneShot<T>(name, input, signal), signal);
  }
  if (name === "extract-worker" && (mode === "vision" || mode === "pixels" || mode === "quality" || mode === "ocr" || mode === "extract"))
    return decodeGate.hold(() => oneShot<T>(name, input, signal), signal);
  // A folder hash streams each file, so only the read of a whole file waits for the import gate.
  if (name === "extract-worker" && mode !== "hash") return importGate.hold(() => oneShot<T>(name, input, signal), signal);
  return oneShot<T>(name, input, signal);
}

/**
 * Local OCR of an image's bytes in the extract worker, behind the decode gate. The recognizer turns a sideways JPEG
 * upright inside the worker, so the EXIF decode never runs on the core thread. The stored original is not touched.
 */
export function ocrBytes(bytes: Uint8Array, tess: string, signal?: AbortSignal): Promise<string> {
  return runSourceWorker<string>("extract-worker", { path: "", ext: "", tess, mode: "ocr", bytes }, signal);
}

function oneShot<T>(name: string, input: unknown, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // A worker that can OCR gets a scratch folder named here, under the workspace. It is removed once the worker has
    // stopped, whether it finished, failed, was cancelled or timed out, so a terminated run leaves nothing behind.
    const tess = (input as { tess?: unknown } | null)?.tess;
    const scratch = name === "extract-worker" && typeof tess === "string" && tess ? join(ocrScratchRoot(tess), randomUUID()) : undefined;
    let worker: Worker;
    try {
      worker = spawn(name, scratch ? { ...(input as object), scratch } : input);
    } catch (cause) {
      // Node has no thread to give, for example when memory is short.
      throw new Error("source-worker-exited", { cause });
    }
    let settled = false;
    let limit: ReturnType<typeof setTimeout> | undefined;
    // The first outcome (answer, failure, cancel, time limit or exit) is the result, but it is only handed back once the thread has
    // really stopped: the caller cannot consume this worker's answer, and its decode-gate slot is not released, while the
    // worker is still tearing down its heap, wasm memory and native addons. `terminate()` resolves on the worker's exit
    // and has no timeout here: a thread stuck in native code keeps its gate slot (and the caller waits) instead of being
    // reported as stopped. If `terminate()` itself rejects, the stop is unconfirmed, so even a good answer is refused
    // with "source-worker-stop-failed", and the scratch folder is left alone because the worker may still use it.
    const finish = (error: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      signal?.removeEventListener("abort", abort);
      void (async () => {
        let stopError: Error | undefined;
        try {
          await worker.terminate();
        } catch (cause) {
          stopError = new Error("source-worker-stop-failed", { cause });
        }
        if (scratch && !stopError) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        if (error) reject(error);
        else if (stopError) reject(stopError);
        else resolve(value as T);
      })();
    };
    const abort = () => finish(new DOMException("Cancelled", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    const { ext, mode } = (input ?? {}) as { ext?: string; mode?: string };
    if (name === "extract-worker" && OFFICE_EXTS.includes(ext ?? "") && (!mode || mode === "extract"))
      limit = setTimeout(() => finish(new Error("source-read-timeout")), OFFICE_READ_LIMIT_MS);
    worker.on("message", (message: { value?: T; error?: string }) => {
      finish(message.error ? new Error(message.error) : null, message.value);
    });
    worker.on("error", (error) =>
      // The worker answers with whatever goes wrong while it reads, so any other error is of the worker itself.
      finish(new Error((error as { code?: string }).code === "ERR_WORKER_OUT_OF_MEMORY" ? "source-worker-memory" : "source-worker-exited", { cause: error })),
    );
    worker.on("exit", () => {
      if (!settled) finish(new Error("source-worker-exited"));
    });
  });
}
