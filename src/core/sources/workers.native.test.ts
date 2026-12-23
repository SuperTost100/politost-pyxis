import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drawnPdf, onePagePdf, manyPagePdf } from "./test-pdf";
import { extractPdf } from "./documents";
import { embeddingReady, embedTexts } from "./embed";
import { ocrDataDir } from "./ocr-data";
import { hashFiles } from "./quality";
import { loadVisionImage, VISION_MAX_BYTES, VISION_MAX_EDGE } from "./vision-image";
import { closeSourceWorkers, ocrBytes, runSourceWorker, setSourceWorkerDirectory } from "./worker-client";

// These start the built workers, so they need `npx electron-vite build` first and report a skip without it.
// Real embedding inference also needs the pinned model, from PYXIS_E5_DIR or .tmp/e5.
const built = resolve(process.env.PYXIS_WORKER_DIR ?? "out/main");
const have = existsSync(join(built, "extract-worker.js")) && existsSync(join(built, "embed-worker.js"));
const model = resolve(process.env.PYXIS_E5_DIR ?? ".tmp/e5");

let dir = "";
beforeAll(() => {
  setSourceWorkerDirectory(built);
  dir = mkdtempSync(join(tmpdir(), "pyxis-native-workers-"));
});
afterAll(() => {
  closeSourceWorkers();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!have)("built extract worker", () => {
  it("hashes files by streaming and gives null to one it cannot read", async () => {
    const file = join(dir, "a.txt");
    writeFileSync(file, "alpha");
    const hashes = await runSourceWorker<Array<string | null>>("extract-worker", { mode: "hash", paths: [file, join(dir, "gone.txt")], maxBytes: 1000 });
    expect(hashes).toEqual([...(await hashFiles([file], 1000)), null]);
  });

  it("fits a phone-size photo in the worker and refuses a file over its size cap", async () => {
    const width = 3000;
    const height = 2000;
    const data = Buffer.alloc(width * height * 4, 255);
    let seed = 11;
    for (let at = 0; at < data.length; at += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      data.fill(seed % 256, at, at + 3);
    }
    const file = join(dir, "phone.jpg");
    writeFileSync(file, jpeg.encode({ data, width, height }, 90).data);
    const image = await loadVisionImage(file, ".jpg");
    expect(image.mediaType).toBe("image/jpeg");
    expect(image.bytes.length).toBeLessThanOrEqual(VISION_MAX_BYTES);
    expect(Math.max(image.width!, image.height!)).toBeLessThanOrEqual(VISION_MAX_EDGE);
    expect(image.resizedFrom).toMatchObject({ width, height });
    const quality = await runSourceWorker<{ sha: string; variance: number | null }>("extract-worker", { path: file, ext: ".jpg", mode: "quality", maxBytes: 1000 }).catch((error: Error) => error);
    expect((quality as Error).message).toBe("source-too-big");
    const measured = await runSourceWorker<{ sha: string; variance: number | null }>("extract-worker", { path: file, ext: ".jpg", mode: "quality", maxBytes: 1 << 30 });
    expect(measured.sha).toMatch(/^[a-f0-9]{64}$/);
    expect(measured.variance).toBeGreaterThan(40);
  }, 60_000);
});

describe.skipIf(!have)("built extract worker, native addons", () => {
  // Every probe runs the built worker in a fresh process, with process.dlopen hooked inside the worker thread itself
  // (a parent's hook does not reach a worker), so it records each addon that thread maps.
  const wrapper = `import { parentPort, workerData } from "node:worker_threads";
    const seen = [], open = process.dlopen;
    process.dlopen = function (m, file, ...rest) { seen.push(file); return open.call(this, m, file, ...rest); };
    const post = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (message) => post({ ...message, seen });
    await import(workerData.target);`;
  const probe = (jobs: Array<{ target: string; path?: string; paths?: string[]; maxBytes?: number; ext?: string; mode?: string }>) => {
    const script = `import { Worker } from "node:worker_threads";
      const jobs = ${JSON.stringify(jobs)};
      const results = [];
      for (const job of jobs) {
        const worker = new Worker(new URL(${JSON.stringify("data:text/javascript," + encodeURIComponent(wrapper))}), { workerData: job });
        const message = await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
        await worker.terminate();
        results.push(message);
      }
      console.log(JSON.stringify(results));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout.trim().split("\n").pop()!) as Array<{ value?: { document: { pages: Array<{ text: string }>; scanned: boolean } }; error?: string; seen: string[] }>;
  };
  const canvasOrFonts = (files: string[]) => files.filter((file) => /napi-rs[\\/]canvas|systemfonts/.test(file));
  const worker = pathToFileURL(join(built, "extract-worker.js")).href;

  it("loads no canvas or font addon for a hash job", () => {
    const [idle] = probe([{ target: worker, paths: [join(dir, "a.txt")], maxBytes: 1000, mode: "hash" }]);
    expect(idle!.error).toBeUndefined();
    expect(canvasOrFonts(idle!.seen)).toEqual([]);
  });

  it("reads real PDFs, text and scanned, in repeated workers without mapping the canvas or font addon", () => {
    // An image-only page exercises the scanned-PDF path with actual embedded pixels.
    const paint = "q 200 0 0 100 0 0 cm /Im1 Do Q";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>",
      `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`,
      "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 7 >>\nstream\nff0000>\nendstream",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = objects.map((object, index) => {
      const offset = pdf.length;
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      return offset;
    });
    const xref = pdf.length;
    pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
    const files = [
      ["text.pdf", onePagePdf("probe words long enough to count as text")],
      ["pages.pdf", manyPagePdf(4, "page words long enough to count as text")],
      ["scan.pdf", new Uint8Array(Buffer.from(pdf))],
    ] as const;
    for (const [name, bytes] of files) writeFileSync(join(dir, name), bytes);
    const results = probe(Array.from({ length: 10 }, () => files).flat().map(([name]) => ({ target: worker, path: join(dir, name), ext: ".pdf", mode: "extract" })));
    for (const result of results) {
      expect(result.error).toBeUndefined();
      expect(canvasOrFonts(result.seen)).toEqual([]);
    }
    const docs = results.map((result) => result.value!.document);
    expect(docs.map((doc) => doc.pages.length)).toEqual(Array.from({ length: 10 }, () => [1, 4, 1]).flat());
    // The one-page fixture clips its last characters, the same under the legacy build.
    expect(docs[0]!.pages[0]!.text).toMatch(/^probe words long enough to count a/);
    expect(docs[1]!.pages.map((page) => page.text)).toEqual([1, 2, 3, 4].map((n) => `page words long enough to count as text ${n}`));
    expect(docs.map((doc) => doc.scanned)).toEqual(Array.from({ length: 10 }, () => [false, false, true]).flat());
  }, 65_000);
});

describe.skipIf(!have)("built extract worker beside a parent that has loaded pdf.js", () => {
  // The legacy pdf.js build loads @napi-rs/canvas the moment it is imported. documents.ts no longer uses it, but the
  // renderer's build and other hosts do, so this keeps the control: photo workers beside a thread that has the canvas
  // addon mapped. The other tests here start workers from a parent that never loaded it. A native crash (Windows
  // 0xC0000005) takes the whole test process down, which is how this shows up.
  it("decodes a HEIC photo in repeated one-shot workers", async () => {
    await import("pdfjs-dist/legacy/build/pdf.mjs");
    const photo = resolve("tests/fixtures/synthetic-note.heic");
    for (let run = 0; run < 5; run += 1) {
      const png = await runSourceWorker<Uint8Array>("extract-worker", { path: photo, ext: ".heic", mode: "pixels" });
      expect(Buffer.from(png).subarray(1, 4).toString()).toBe("PNG");
    }
  }, 60_000);
});

describe.skipIf(!have)("built extract worker, local OCR", () => {
  it("refuses a picture that declares a huge size before the recognizer decodes it, and honours a cancel", async () => {
    const bomb = new Uint8Array(PNG.sync.write(new PNG({ width: 1, height: 1 })));
    new DataView(bomb.buffer).setUint32(16, 20_000);
    new DataView(bomb.buffer).setUint32(20, 20_000);
    await expect(ocrBytes(bomb, join(dir, "tess"))).rejects.toThrow("vision-image-too-large");
    const controller = new AbortController();
    const pending = ocrBytes(bomb, join(dir, "tess"), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  }, 60_000);
});

// The pinned language files, from the git-ignored dev download (see ocr-data.test.ts).
const tessdata = resolve(process.env.PYXIS_TEST_TESSDATA ?? ".tmp/tessdata-fast");
const haveTessdata = existsSync(join(tessdata, "eng.traineddata")) && existsSync(join(tessdata, "ita.traineddata"));

// A build from before the OCR data check would fetch language data from the network here, so it is not run at all.
const chunkDir = join(built, "chunks");
const haveOcrData =
  have && existsSync(chunkDir) && readdirSync(chunkDir).some((name) => readFileSync(join(chunkDir, name), "utf8").includes("ocr-data-integrity"));

describe.skipIf(!haveOcrData)("built extract worker, OCR language data", () => {
  const word = () => {
    // "HI" in block letters: enough pixels for the recognizer, small enough to be quick.
    const png = new PNG({ width: 220, height: 120 });
    png.data.fill(255);
    const ink = (x: number, y: number, w: number, h: number) => {
      for (let dy = 0; dy < h; dy += 1)
        for (let dx = 0; dx < w; dx += 1) {
          const at = ((y + dy) * 220 + x + dx) * 4;
          png.data[at] = png.data[at + 1] = png.data[at + 2] = 0;
        }
    };
    ink(30, 20, 14, 80); ink(94, 20, 14, 80); ink(30, 52, 78, 14); // H
    ink(140, 20, 14, 80); // I
    return new Uint8Array(PNG.sync.write(png));
  };

  it("fails by name when the data is not downloaded, and never reaches for the network", async () => {
    await expect(ocrBytes(word(), join(dir, "no-data"))).rejects.toThrow("ocr-data-missing");
  }, 60_000);

  // A build from before the scratch folder is owned by the parent would leave a copy of the language files behind.
  const haveScratch = readFileSync(join(built, "extract-worker.js"), "utf8").includes(".scratch");
  it.skipIf(!haveTessdata || !haveScratch)("leaves no copy of the language files behind when a run is cancelled or times out, in the workspace or the OS temp folder", async () => {
    const tess = join(dir, "scratch-data");
    mkdirSync(ocrDataDir(tess), { recursive: true });
    for (const lang of ["eng", "ita"]) copyFileSync(join(tessdata, `${lang}.traineddata`), join(ocrDataDir(tess), `${lang}.traineddata`));
    const root = join(tess, "scratch");
    const osLeftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("pyxis-tessdata-")).sort();
    const before = osLeftovers();
    const left = () => (existsSync(root) ? readdirSync(root) : []);
    // A big page of noise keeps the recognizer busy long enough to stop it mid-run.
    const page = new PNG({ width: 2400, height: 3200 });
    let seed = 7;
    for (let at = 0; at < page.data.length; at += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      page.data.fill(seed & 0x400 ? 0 : 255, at, at + 3);
      page.data[at + 3] = 255;
    }
    const pixels = new Uint8Array(PNG.sync.write(page));

    const controller = new AbortController();
    const cancelled = ocrBytes(pixels, tess, controller.signal);
    // The files are in the scratch folder once the run is under way.
    await expect.poll(() => left().length, { timeout: 30_000 }).toBe(1);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await expect.poll(left, { timeout: 10_000 }).toEqual([]);

    // The same for a run that hits its time limit.
    const limited = ocrBytes(pixels, tess, AbortSignal.timeout(1500));
    await expect(limited).rejects.toBeTruthy();
    await expect.poll(left, { timeout: 10_000 }).toEqual([]);

    // And a run that finishes.
    expect(await ocrBytes(word(), tess)).toMatch(/H/i);
    expect(left()).toEqual([]);
    expect(osLeftovers()).toEqual(before);
  }, 120_000);

  const haveScratchGuard = readFileSync(join(built, "extract-worker.js"), "utf8").includes("createOcrScratch");
  it.skipIf(!haveTessdata || !haveScratchGuard)("refuses a symlinked scratch root, writing nothing outside the workspace and deleting nothing there", async () => {
    const tess = join(dir, "linked-scratch");
    mkdirSync(ocrDataDir(tess), { recursive: true });
    for (const lang of ["eng", "ita"]) copyFileSync(join(tessdata, `${lang}.traineddata`), join(ocrDataDir(tess), `${lang}.traineddata`));
    const outside = join(dir, "linked-scratch-outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "mine.txt"), "mine");
    symlinkSync(outside, join(tess, "scratch"), "dir");
    await expect(ocrBytes(word(), tess)).rejects.toThrow("ocr-scratch-unsafe");
    expect(readdirSync(outside)).toEqual(["mine.txt"]);
  }, 60_000);

  it.skipIf(!haveTessdata)("reads with the verified data in the worker and refuses it once altered", async () => {
    const tess = join(dir, "with-data");
    mkdirSync(ocrDataDir(tess), { recursive: true });
    for (const lang of ["eng", "ita"]) copyFileSync(join(tessdata, `${lang}.traineddata`), join(ocrDataDir(tess), `${lang}.traineddata`));
    expect(await ocrBytes(word(), tess)).toMatch(/H/i);
    writeFileSync(join(ocrDataDir(tess), "ita.traineddata"), "altered");
    await expect(ocrBytes(word(), tess)).rejects.toThrow("ocr-data-integrity");
  }, 120_000);
});

// A build from before scans were read in core has no ocr-pdf mode.
const havePdfOcr = have && haveTessdata && readFileSync(join(built, "extract-worker.js"), "utf8").includes("ocr-pdf");
describe.skipIf(!havePdfOcr)("built extract worker, reading a scanned PDF", () => {
  it("draws pages that have no text layer and reads them, skips pages past the end and reports the count", async () => {
    const tess = join(dir, "pdf-ocr");
    mkdirSync(ocrDataDir(tess), { recursive: true });
    for (const lang of ["eng", "ita"]) copyFileSync(join(tessdata, `${lang}.traineddata`), join(ocrDataDir(tess), `${lang}.traineddata`));
    const path = join(dir, "drawn.pdf");
    writeFileSync(path, drawnPdf(2));
    // The import sees no text, so the file waits for OCR. pdf.js takes over the bytes it reads, so it gets its own.
    expect((await extractPdf(drawnPdf(2))).scanned).toBe(true);
    const read = await runSourceWorker<{ count: number; pages: Array<{ page: number; text: string }> }>(
      "extract-worker",
      { path, ext: ".pdf", tess, mode: "ocr-pdf", pages: [1, 2, 3] },
    );
    expect(read.count).toBe(2);
    expect(read.pages.map((page) => page.page)).toEqual([1, 2]);
    for (const page of read.pages) expect(page.text).toMatch(/H/i);
    // No copy of the language files is left behind.
    expect(existsSync(join(tess, "scratch")) ? readdirSync(join(tess, "scratch")) : []).toEqual([]);
  }, 120_000);
});

describe.skipIf(!have || !embeddingReady(model))("built embed worker", () => {
  it("loads the model once for repeated calls, queues calls made during another, and cancels without stopping the thread", async () => {
    const first = performance.now();
    const [one] = await embedTexts(model, ["query: derivata di x^2"]);
    const cold = performance.now() - first;
    expect(one).toHaveLength(384);
    const second = performance.now();
    const [again] = await embedTexts(model, ["query: derivata di x^2"]);
    const warm = performance.now() - second;
    expect(Array.from(again!)).toEqual(Array.from(one!));
    // Not a benchmark: a reload of the model per call would cost about as much as the cold start.
    expect(warm).toBeLessThan(cold / 2);
    const [a, b, c] = await Promise.all([
      embedTexts(model, ["passage: primo"]),
      embedTexts(model, ["passage: secondo"]),
      embedTexts(model, ["query: urgente"], undefined, true),
    ]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(c).toHaveLength(1);
    // #58: terminating the thread mid-inference, or replacing it, could abort the whole process. Cancels at every point
    // of a batch now stop inside the thread, and the next call runs on it.
    const texts = Array.from({ length: 16 }, (_, i) => `passage: ${"la derivata di una funzione ".repeat(20)}${i}`);
    // The points are parts of the time a whole batch takes here, so a fast machine is stopped midway too. A batch that
    // ends before its cancel gives its result, was faster than thought, and that point is tried again.
    let started = performance.now();
    await embedTexts(model, texts);
    let whole = performance.now() - started;
    for (let stopped = 0; stopped < 20; ) {
      const controller = new AbortController();
      let took = 0;
      started = performance.now();
      const result = embedTexts(model, texts, controller.signal)
        .finally(() => {
          took = performance.now() - started;
        })
        .then(
          () => "finished",
          (error: Error) => error.name,
        );
      await new Promise((resolve) => setTimeout(resolve, (whole * stopped) / 20));
      const finished = took > 0;
      controller.abort();
      expect(await result, `cancel ${stopped}`).toBe(finished ? "finished" : "AbortError");
      if (finished) whole = Math.min(whole, took) * 0.9;
      else stopped += 1;
    }
    expect(await embedTexts(model, ["passage: dopo"])).toHaveLength(1);
    // Releasing the model, as after a minute idle, keeps the thread, and the next call loads the model again.
    closeSourceWorkers();
    expect(await embedTexts(model, ["passage: ancora"])).toHaveLength(1);
  }, 120_000);
});
