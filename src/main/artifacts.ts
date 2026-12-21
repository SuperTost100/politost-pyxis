import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { mainChannels } from "../shared/bridge";
import { MAX_ARTIFACT_BASE64 } from "../shared/plan-file";
import { APP_PAGE } from "./app-protocol";
import { checkBackupDestination } from "./auto-backup";
import { captureRect } from "./capture-rect";

const fileName = z
  .string()
  .min(1)
  .max(240)
  .refine((s) => !/[\\/\x00-\x1f]/.test(s));
const artifact = z.object({
  filename: fileName.refine((s) =>
    /\.(pyxis|md|csv|apkg|png|svg|ics|zip)$/i.test(s),
  ),
  base64: z
    .string()
    .max(MAX_ARTIFACT_BASE64)
    .refine(
      (s) =>
        s.length % 4 === 0 &&
        /^[A-Za-z0-9+/]*={0,2}$/.test(s) &&
        Buffer.from(s, "base64").toString("base64") === s,
    ),
});
const pdf = z.object({
  filename: fileName,
  markdown: z.string().max(16 * 1024 * 1024),
  // A concept map's drawing, printed on its own page before the outline. The print page shows it as an image.
  svg: z
    .string()
    .max(8 * 1024 * 1024)
    .refine((s) => s.startsWith("<svg"))
    .optional(),
});
// A rectangle of the page, in CSS pixels. It starts above or left of the window when the page has scrolled the element
// partly out of it. 16384 is the largest picture a window can be asked for.
const rect = z.object({
  x: z.number().min(-16384).max(16384),
  y: z.number().min(-16384).max(16384),
  width: z.number().positive().max(16384),
  height: z.number().positive().max(16384),
});
type PrintJob = { markdown: string; svg?: string; ready: () => void };

export function registerArtifactHandlers(
  mainWindow: () => BrowserWindow | null,
  e2eSeam: () => boolean,
  /** The workspace in use: its database and files are open in core, and no export may be written over them. */
  workspace: () => string,
): void {
  let printing = false;
  const printJobs = new Map<number, PrintJob>();
  function authorize(senderId: number): void {
    if (senderId !== mainWindow()?.webContents.id)
      throw new Error("export-untrusted-sender");
  }
  /** Writes the file where the student chose, and answers with that path, or null when they cancelled. */
  async function save(filename: string, bytes: Buffer): Promise<string | null> {
    const window = mainWindow();
    if (!window || window.isDestroyed()) throw new Error("window-closed");
    const extension = filename.split(".").at(-1)!;
    const forced = e2eSeam() ? process.env["PYXIS_E2E_SAVE"] : undefined;
    const result = forced
      ? { filePath: forced, canceled: false }
      : await dialog.showSaveDialog(window, {
          defaultPath: filename,
          filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
        });
    if (result.canceled || !result.filePath) return null;
    // A save dialog can point at pyxis.db in a workspace the student moved where they can see it, and confirming the
    // overwrite would replace the database core has open. Backups are checked the same way.
    checkBackupDestination(result.filePath, { workspace: workspace() });
    await writeFile(result.filePath, bytes);
    return result.filePath;
  }
  ipcMain.handle(mainChannels.artifactSave, async (event, input: unknown) => {
    authorize(event.sender.id);
    const parsed = artifact.parse(input);
    return (await save(parsed.filename, Buffer.from(parsed.base64, "base64"))) ? "saved" : "cancelled";
  });
  ipcMain.handle(mainChannels.artifactSaveWhere, async (event, input: unknown) => {
    authorize(event.sender.id);
    const parsed = artifact.parse(input);
    const path = await save(parsed.filename, Buffer.from(parsed.base64, "base64"));
    return path ? { folder: dirname(path) } : null;
  });
  ipcMain.handle(mainChannels.viewCapture, async (event, input: unknown) => {
    authorize(event.sender.id);
    const bounds = rect.parse(input);
    const window = mainWindow();
    if (!window || window.isDestroyed()) throw new Error("window-closed");
    // The window's own pixels, so the web fonts, the links and the theme are exactly what the student sees. The page's
    // rectangle is in CSS pixels, which are the window's only at the app's default zoom.
    const { webContents } = window;
    const [width = 0, height = 0] = window.getContentSize();
    const box = captureRect(bounds, webContents.getZoomFactor(), { width, height });
    if (!box) throw new Error("capture-empty");
    const image = await webContents.capturePage(box);
    if (image.isEmpty()) throw new Error("capture-empty");
    return image.toPNG().toString("base64");
  });
  ipcMain.handle(mainChannels.printData, (event) => {
    const job = printJobs.get(event.sender.id);
    if (!job) return null;
    return job.svg
      ? { markdown: job.markdown, svg: job.svg }
      : { markdown: job.markdown };
  });
  ipcMain.handle(mainChannels.printReady, (event) => {
    const job = printJobs.get(event.sender.id);
    if (!job) throw new Error("print-untrusted-sender");
    job.ready();
  });
  ipcMain.handle(mainChannels.pdfExport, async (event, input: unknown) => {
    authorize(event.sender.id);
    const parsed = pdf.parse(input);
    if (printing) throw new Error("print-busy");
    printing = true;
    let printWindow: BrowserWindow;
    try {
      printWindow = new BrowserWindow({
        show: false,
        width: 900,
        height: 1200,
        backgroundColor: "#ffffff",
        webPreferences: {
          preload: join(import.meta.dirname, "../preload/index.cjs"),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
    } catch (error) {
      printing = false;
      throw error;
    }
    const senderId = printWindow.webContents.id;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onFailed: (() => void) | undefined;
    try {
      const ready = new Promise<void>((resolve, reject) => {
        printJobs.set(senderId, {
          markdown: parsed.markdown,
          svg: parsed.svg,
          ready: resolve,
        });
        timer = setTimeout(() => reject(new Error("print-timeout")), 30_000);
        onFailed = () => reject(new Error("print-window-closed"));
        printWindow.once("closed", onFailed);
        printWindow.webContents.once("render-process-gone", onFailed);
      });
      // Attach the rejection handler before loading the page; a failed load must
      // not leave an unhandled promise while the window is being disposed.
      // As the main window: only an unpackaged build uses the dev server.
      const dev = app.isPackaged ? undefined : process.env["ELECTRON_RENDERER_URL"];
      const loaded = dev
        ? printWindow.loadURL(`${dev.split("#")[0]}#/print`)
        : printWindow.loadURL(`${APP_PAGE}#/print`);
      await Promise.all([loaded, ready]);
      if (timer) clearTimeout(timer);
      const bytes = await printWindow.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true,
        pageSize: "A4",
        generateTaggedPDF: true,
        generateDocumentOutline: true,
      });
      const path = await save(parsed.filename.replace(/\.[^.]+$/, "") + ".pdf", bytes);
      return path ? "saved" : "cancelled";
    } finally {
      if (timer) clearTimeout(timer);
      printJobs.delete(senderId);
      if (onFailed) printWindow.removeListener("closed", onFailed);
      if (!printWindow.isDestroyed()) printWindow.destroy();
      printing = false;
    }
  });
}
