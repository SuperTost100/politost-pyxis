import { expect, test } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docxOf } from "../../src/core/sources/test-office";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { importPickedSource } from "./picked-source";
import { animationsSettled } from "./settled";
import { saveShot } from "./shots";

const text = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
const run = (value: string) => `<m:r><m:t xml:space="preserve">${value}</m:t></m:r>`;
const sub = (base: string, down: string) => `<m:sSub><m:e>${run(base)}</m:e><m:sub>${run(down)}</m:sub></m:sSub>`;
const fraction = (num: string, den: string) => `<m:f><m:num>${num}</m:num><m:den>${den}</m:den></m:f>`;
const M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const inline = (content: string) => `<m:oMath ${M}>${content}</m:oMath>`;
const paragraph = (...content: string[]) => ({ xml: `<w:p>${content.join("")}</w:p>` });

/** Notes with an equation in a sentence, two in paragraphs of their own, and one with a character no one can read. */
const notes = () =>
  docxOf([
    "Conduzione in regime transitorio",
    paragraph(text("Il numero di Biot è "), inline(`${run("Bi=")}${fraction(run("h") + sub("L", "c"), run("λ"))}`), text(", dove "), inline(sub("L", "c")), text(" è la lunghezza caratteristica.")),
    paragraph(`<m:oMathPara ${M}><m:oMath>${fraction(run("∂T"), run("∂t"))}${run("=α")}<m:sSup><m:e>${run("∇")}</m:e><m:sup>${run("2")}</m:sup></m:sSup>${run("T")}</m:oMath></m:oMathPara>`),
    paragraph(
      `<m:oMathPara ${M}><m:oMath>${run("T=")}<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>${run("n=1")}</m:sub><m:sup>${run("∞")}</m:sup><m:e>${sub("C", "n")}</m:e></m:nary><m:d><m:dPr><m:begChr m:val="["/><m:endChr m:val="]"/></m:dPr><m:e><m:m><m:mr><m:e>${run("1")}</m:e><m:e>${run("0")}</m:e></m:mr><m:mr><m:e>${run("0")}</m:e><m:e>${run("1")}</m:e></m:mr></m:m></m:e></m:d></m:oMath></m:oMathPara>`,
    ),
    paragraph(text("Il flusso termico vale "), inline(run("\uf061")), text(" sulla parete.")),
  ]);

test("a Word file's equations are drawn as formulas in the source panel, and one that could not be read is marked", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-word-equations-"));
  const file = join(userData, "Conduzione.docx");
  writeFileSync(file, notes());
  const app = await launchPyxis({ userData });
  const { page } = await setUp(app, userData, async () => {
    const window = await app.firstWindow();
    await window.emulateMedia({ reducedMotion: "reduce" });
    await window.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(window);
    return { page: window };
  });
  try {
    await importPickedSource(page, app, file);
    await toLibrary(page);
    await page.getByRole("button", { name: "Conduzione", exact: true }).click();
    const panel = page.locator("aside.source-panel");
    // The sentence keeps its two formulas, and the other two stand on lines of their own.
    const sentence = panel.locator("p", { hasText: "Il numero di Biot è" });
    await expect(sentence.locator(".katex")).toHaveCount(2);
    await expect(sentence.locator("annotation").first()).toHaveText("Bi=\\frac{hL_{c}}{\\lambda}");
    await expect(panel.locator(".katex-display")).toHaveCount(2);
    await expect(panel.locator(".px-formula-source, .katex-error")).toHaveCount(0);
    // The one that can't be read is marked in its place, and the note over the text says what the mark is.
    await expect(panel.getByText("Il flusso termico vale [formula?] sulla parete.")).toBeVisible();
    await expect(panel.locator(".source-view-note", { hasText: "Dove leggi [formula?], nel file c'è una formula" })).toBeVisible();
    await expectNoAxeViolations(page);
    await animationsSettled(page);
    await saveShot(page, "word-equations/it.png");
    // The stored passages, which search and the AI read, hold the same LaTeX.
    const chapter = await page.evaluate(async () => {
      const [source] = await window.pyxis.invoke("sources.list", {});
      return window.pyxis.invoke("sources.chapter", { sourceId: source!.id, chapter: 0 });
    });
    expect(chapter.map((row) => row.text).join("\n")).toContain("$$\\frac{\\partial T}{\\partial t}=\\alpha\\nabla^{2}T$$");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
