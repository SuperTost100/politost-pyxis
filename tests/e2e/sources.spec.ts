import { importPickedSource } from "./picked-source";
import { expect, test } from "@playwright/test";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { faxScanPdf, manyPagePdf } from "../../src/core/sources/test-pdf";
import { launchPyxis } from "./app-under-test";
import { animationsSettled, clickSettled } from "./settled";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

test("M4 chapter panel, highlight and responsive 600-page import", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-source-check-"));
  const file = join(userData, "source.ptsb");
  writeFileSync(
    file,
    makeBook({
      id: "physics",
      chapters: [
        { title: "Moti", text: "## p1 | Velocità\nLa velocità descrive lo spostamento nel tempo.\n" },
        {
          title: "Energia",
          text: "## p1 | Lavoro\nIl lavoro è il prodotto di forza e spostamento.\n\n## p2 | Energia\nL'energia cinetica vale $E = m v^2 / 2$.\n",
        },
      ],
    }),
  );
  const env = {
    PYXIS_E2E_FILE: file,
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
    await fromChiediToExams(page);
    await toLibrary(page);
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    await animationsSettled(page);
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Scegli i file", exact: true })
      .click();
    // The import starts a cold extraction worker, which took over 5 s on a hosted macOS runner.
    await expect(
      page.getByRole("button", { name: "Fisica", exact: true }),
    ).toBeVisible({ timeout: 30000 });
    await page.getByRole("button", { name: "Fisica", exact: true }).click();
    // A cover opens the source panel, beside the shelf.
    const panel = page.getByRole("complementary", { name: "Fisica", exact: true });
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: /Close|Chiudi/, exact: true }).click();
    // Passage search is the same field with the Content scope. The closing panel moves focus back first.
    await expect(panel).toBeHidden();
    await animationsSettled(page);
    // The panel gives focus back to its opener once its close animation ends.
    await expect(
      page.getByRole("button", { name: "Fisica", exact: true }),
    ).toBeFocused();
    await page.getByRole("combobox", { name: "Cerca in" }).click();
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Contenuto"]'));
    await page
      .getByRole("textbox", { name: "Cerca nei brani" })
      .fill("energia cinetica");
    await page.keyboard.press("Enter");
    const hit = page
      .getByRole("button", { name: /2\. Energia.*energia cinetica/i })
      .first();
    await hit.click();
    const drawer = page.getByRole("complementary", { name: "Fisica", exact: true });
    await expect(
      drawer.getByText(/Il lavoro è il prodotto di forza e spostamento/),
    ).toBeVisible();
    await expect(drawer.locator(".is-current")).toContainText(
      "energia cinetica",
    );
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      for (const width of [1280, 960]) {
        await page.setViewportSize({
          width,
          height: width === 960 ? 640 : 832,
        });
        await expect(drawer).toBeVisible();
        await animationsSettled(page);
        await saveShot(page, `m4-viewer-it-${theme}-${width}.png`, { animations: "disabled" });
        await expectNoAxeViolations(page);
      }
    }
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
    await expect(hit).toBeFocused();
    const pdf = join(userData, "long.pdf");
    writeFileSync(
      pdf,
      manyPagePdf(600, "Energy E = m v 2 and conservation of momentum"),
    );
    const imported = (await importPickedSource(page, app, pdf)) as {
      sourceId: string;
    };
    // IPC remains available while pdfjs reads hundreds of pages in a worker.
    const start = Date.now();
    const sources = (await page.evaluate(() =>
      window.pyxis.invoke("sources.list", {}),
    )) as Array<{ id: string; status: string }>;
    expect(Date.now() - start).toBeLessThan(1000);
    expect(sources.some((source) => source.id === imported.sourceId)).toBe(
      true,
    );
    await expect
      .poll(
        async () => {
          const rows = (await page.evaluate(() =>
            window.pyxis.invoke("sources.list", {}),
          )) as Array<{ id: string; status: string }>;
          return rows.find((source) => source.id === imported.sourceId)?.status;
        },
        { timeout: 30000 },
      )
      .toBe("ready");
    await page.getByRole("textbox", { name: "Cerca nei brani" }).fill("Energy");
    await page.keyboard.press("Enter");
    // Each passage names the file it is in.
    const energyFile = (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).find(
      (source) => source.id === imported.sourceId,
    )!.title;
    await expect(page.locator(".px-library-hit-head").first()).toContainText(energyFile);
    await page
      .locator(".px-library-hit").filter({ hasText: "Energy" })
      .first()
      .click();
    await expect(
      page.locator(".source-pdf-text .is-cited").first(),
    ).toBeVisible();
    const result = (await page.evaluate(() =>
      window.pyxis.invoke("sources.search", { query: "Energy" }),
    )) as Array<{ id: string; text: string }>;
    const snapshot = (await page.evaluate(
      (passageId) =>
        window.pyxis.invoke("sources.viewerDocument", { passageId }),
      result[0]!.id,
    )) as { excerpt: string };
    expect(snapshot.excerpt).toBe(result[0]!.text);
    await page.getByRole("button", { name: "Pagina successiva", exact: true }).click();
    await expect(
      page.getByRole("group", { name: "Pagina 2 di 600", exact: true }),
    ).toBeVisible();
    await saveShot(page, "m4-pdf-it-light-960.png", { animations: "disabled" });
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

// pdf.js decodes fax and JBIG2 images, the usual encodings of a scanned figure, in a separate module the viewer has
// to be able to load. Without it the figure is missing from the drawn page.
test("the PDF viewer draws a fax-encoded figure", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-fax-viewer-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    const pdf = join(userData, "figure.pdf");
    writeFileSync(pdf, faxScanPdf("Pendulum figure from the laboratory notes"));
    const imported = (await importPickedSource(page, app, pdf)) as { sourceId: string };
    await expect
      .poll(
        async () => {
          const rows = (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))) as Array<{
            id: string;
            status: string;
          }>;
          return rows.find((source) => source.id === imported.sourceId)?.status;
        },
        { timeout: 30000 },
      )
      .toBe("ready");
    await page.getByRole("combobox", { name: "Cerca in" }).click();
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Contenuto"]'));
    await page.getByRole("textbox", { name: "Cerca nei brani" }).fill("Pendulum");
    await page.keyboard.press("Enter");
    await page.locator(".px-library-hit").filter({ hasText: "Pendulum" }).first().click();
    // The cited line is marked once the page and its text layer are drawn.
    await expect(page.locator(".source-pdf-text .is-cited").first()).toBeVisible();
    // The figure covers the bottom three quarters of the page.
    const figure = await page.locator(".source-pdf-page canvas").evaluate((canvas: HTMLCanvasElement) => {
      const [r, g, b] = canvas.getContext("2d")!.getImageData(canvas.width / 2, canvas.height * 0.6, 1, 1).data;
      return (r! + g! + b!) / 3;
    });
    expect(figure).toBeLessThan(64);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("SRC-21 actual e5 inference indexes passages and survives app restart", async () => {
  const model = process.env.PYXIS_TEST_E5;
  test.skip(
    !model,
    "Set PYXIS_TEST_E5 to the pinned local model directory for the real inference check.",
  );
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-e5-check-"));
  const modelDir = join(userData, "workspace", "models", "e5");
  cpSync(resolve(model!), modelDir, { recursive: true });
  // CI repeats this check on the packaged app, whose workers load the packaged node_modules.
  let app = await launchPyxis({ userData });
  try {
    let page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
    await fromChiediToExams(page);
    const source = (await page.evaluate(() =>
      window.pyxis.invoke("sources.paste", {
        title: "Dinamica",
        text: "La velocità è la variazione della posizione nel tempo. L'accelerazione è la variazione della velocità nel tempo.\n\n".repeat(
          20,
        ),
      }),
    )) as { sourceId: string };
    await expect
      .poll(async () => {
        const rows = (await page.evaluate(() =>
          window.pyxis.invoke("sources.list", {}),
        )) as Array<{ id: string; status: string }>;
        return rows.find((row) => row.id === source.sourceId)?.status;
      })
      .toBe("ready");
    const query = "How fast does an object move?";
    const before = await page.evaluate(
      (query) => window.pyxis.invoke("sources.search", { query }),
      query,
    );
    expect(before).toEqual([]);
    await page.evaluate(() =>
      window.pyxis.invoke("sources.embed", { consent: true }),
    );
    await expect
      .poll(
        async () => page.evaluate(() => window.pyxis.invoke("jobs.list", {})),
        { timeout: 60000 },
      )
      .toEqual([]);
    const hits = (await page.evaluate(
      (query) => window.pyxis.invoke("sources.search", { query }),
      query,
    )) as Array<{ sourceId: string }>;
    expect(hits.some((hit) => hit.sourceId === source.sourceId)).toBe(true);
    await app.close();
    app = await launchPyxis({ userData });
    page = await app.firstWindow();
    const restored = (await page.evaluate(
      (query) => window.pyxis.invoke("sources.search", { query }),
      query,
    )) as Array<{ sourceId: string }>;
    expect(restored.some((hit) => hit.sourceId === source.sourceId)).toBe(true);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
