import { expect, test } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNREAD_FORMULA } from "../../src/shared/unread-formula";
import { docxOf, pptxOf } from "../../src/core/sources/test-office";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { importPickedSource } from "./picked-source";
import { animationsSettled } from "./settled";
import { saveShot } from "./shots";

const M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const cell = (content: string, props = "") => `<w:tc><w:tcPr>${props}</w:tcPr>${content}</w:tc>`;
const row = (...cells: string[]) => `<w:tr>${cells.join("")}</w:tr>`;

/** Notes with a table that has merged and empty cells, a bar in a cell and a formula in another. */
const notes = () =>
  docxOf([
    "Proprietà dei materiali a temperatura ambiente",
    {
      xml: `<w:tbl>${[
        row(cell(p("Materiale"), '<w:vMerge w:val="restart"/>'), cell(p("Conducibilità"), '<w:gridSpan w:val="2"/>'), cell(p("Nota"))),
        row(cell("<w:p/>", "<w:vMerge/>"), cell(p("20 °C")), cell(p("200 °C")), cell("<w:p/>")),
        row(cell(p("Rame")), cell(p("390")), cell(p("379")), cell(p("P(A|B) alta"))),
        row(cell(p("Vetro")), cell(p("1,1")), cell("<w:p/>"), cell(`<w:p><m:oMath ${M}><m:r><m:t>|q|=k</m:t></m:r></m:oMath></w:p>`)),
      ].join("")}</w:tbl>`,
    },
    "I valori valgono per materiali puri.",
  ]);
const lines = "Fourier: conduzione\nNewton: convezione\nStefan-Boltzmann: irraggiamento\n\nBiot confronta le prime due.";
const code = "def cerca(lista, valore):\n    basso = 0\n    while basso < len(lista):\n        if lista[basso] == valore:\n            return basso\n        basso += 1\n\n    # non trovato\n    return -1\n";
const indentedList = "Da ripassare:\n\n  - limiti\n  - derivate\n    - regola della catena\n  - integrali\n";
const slides = () => pptxOf([{ text: `Legge di Fourier</a:t></a:r><p:oleObj r:id="rId9" progId="Equation.3"><p:embed/></p:oleObj><a:r><a:t>in regime stazionario` }]);

test("the panel keeps the tables of a Word file, the lines of a text file and the place of an old equation in a slide", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-source-text-"));
  const files = { Materiali: ["Materiali.docx", notes()], Leggi: ["Leggi.txt", lines], Codice: ["Codice.txt", code], Elenco: ["Elenco.txt", indentedList], Lezione: ["Lezione.pptx", slides()] } as const;
  for (const [name, bytes] of Object.values(files)) writeFileSync(join(userData, name), bytes);
  const app = await launchPyxis({ userData });
  const { page } = await setUp(app, userData, async () => {
    const window = await app.firstWindow();
    await window.emulateMedia({ reducedMotion: "reduce" });
    await window.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(window);
    return { page: window };
  });
  const panel = page.locator("aside.source-panel");
  const open = async (name: string) => {
    await toLibrary(page);
    await page.getByRole("button", { name, exact: true }).click();
  };
  const shoot = async (name: string) => {
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expectNoAxeViolations(page);
      await animationsSettled(page);
      await saveShot(page, `source-text/${name}-${theme}.png`);
    }
  };
  try {
    for (const [name] of Object.values(files)) await importPickedSource(page, app, join(userData, name));

    await open("Materiali");
    await expect(panel.locator("table")).toHaveCount(1);
    // The place a merged heading covers stays empty, and is no heading.
    await expect(panel.locator("thead tr > *")).toHaveText(["Materiale", "Conducibilità", "", "Nota"]);
    await expect(panel.locator("thead th")).toHaveCount(3);
    await expect(panel.locator("tbody tr")).toHaveCount(3);
    await expect(panel.locator("tbody tr").nth(1).locator("td")).toHaveText(["Rame", "390", "379", "P(A|B) alta"]);
    await expect(panel.locator("tbody tr").nth(2).locator("td").nth(3).locator(".katex")).toHaveCount(1);
    await expect(panel.locator("p", { hasText: "I valori valgono" })).toBeVisible();
    await shoot("word-table");

    await open("Leggi");
    await expect(panel.locator("p").filter({ hasText: "Fourier" }).locator("br")).toHaveCount(2);
    await shoot("text-lines");

    await open("Codice");
    await expect(panel.locator("p").filter({ hasText: "def cerca" })).toBeVisible();
    // Where each line's first word starts, in steps of the first indent: as the file has them, also after the blank line.
    const steps = await panel.locator(".source-paper p").evaluateAll((paragraphs) => {
      const at: number[] = [];
      for (const paragraph of paragraphs)
        for (const node of paragraph.childNodes) {
          const word = (node.textContent ?? "").search(/\S/);
          if (node.nodeType !== Node.TEXT_NODE || word < 0) continue;
          const range = document.createRange();
          range.setStart(node, word);
          range.setEnd(node, word + 1);
          at.push(range.getBoundingClientRect().left);
        }
      const left = Math.min(...at);
      const step = at[1]! - left;
      return at.map((x) => Math.round((x - left) / step));
    });
    expect(steps).toEqual([0, 1, 1, 2, 3, 2, 1, 1]);
    await shoot("text-indents");

    await open("Elenco");
    await expect(panel.locator(".source-paper li").filter({ hasText: "limiti" })).toHaveCount(1);
    expect(await panel.locator(".source-paper li").evaluateAll((items) => items.map((item) => `${item.parentElement!.closest("li") ? "sotto " : ""}${item.firstChild!.textContent!.trim()}`))).toEqual([
      "limiti",
      "derivate",
      "sotto regola della catena",
      "integrali",
    ]);
    await shoot("text-list");

    await open("Lezione");
    await expect(panel.getByText(`Legge di Fourier ${UNREAD_FORMULA} in regime stazionario`)).toBeVisible();
    await expect(panel.locator(".source-view-note", { hasText: `Dove leggi ${UNREAD_FORMULA}` })).toBeVisible();
    await shoot("slide-equation");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
