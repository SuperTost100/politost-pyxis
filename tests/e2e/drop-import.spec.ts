import { expect, test } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

test("SRC-07 a dropped file gets a native grant and nothing else does", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drop-"));
  const note = join(userData, "note.txt");
  const script = join(userData, "run.sh");
  writeFileSync(note, "La velocità descrive lo spostamento nel tempo.\n");
  writeFileSync(script, "echo no\n");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("sources.list", {}));
    // A File built in script has no path on disk, so the drop grants nothing for it.
    const forged = await page.evaluate(() =>
      window.pyxis.grantDroppedFiles([new File(["x"], "forged.txt")]),
    );
    expect(forged).toEqual({ paths: [], skipped: 1, skippedNames: ["forged.txt"] });
    // Before a drop, core refuses a path it was never given.
    const early = await page.evaluate(
      (path) =>
        window.pyxis.invoke("sources.import", { path }).then(
          () => "imported",
          (error: { code?: string }) => error.code,
        ),
      note,
    );
    expect(early).toBe("file-access-denied");

    await toLibrary(page);
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    const dialog = page.getByRole("dialog");
    // The dialog mounts after the click; a slow runner reaches the drop before the zone exists.
    await expect(dialog.locator(".px-library-upload")).toBeVisible();
    await page.evaluate(() => {
      const probe = document.createElement("input");
      probe.type = "file";
      probe.id = "drop-probe";
      probe.multiple = true;
      document.body.append(probe);
    });
    await page.setInputFiles("#drop-probe", [note, script]);
    // The same real File objects a drop carries, sent through the zone's own handlers.
    await page.evaluate(() => {
      const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
      const transfer = new DataTransfer();
      for (const file of Array.from(probe.files ?? []))
        transfer.items.add(file);
      document
        .querySelector(".px-library-upload")!
        .dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: transfer,
            bubbles: true,
            cancelable: true,
          }),
        );
    });
    // One file imports. The unsupported one is reported, so the dialog stays open.
    await expect(
      dialog.getByRole("alert").or(dialog.getByRole("status")).first(),
    ).toBeVisible();
    await expect
      .poll(async () => {
        const rows = await page.evaluate(() =>
          window.pyxis.invoke("sources.list", {}),
        );
        return rows.map((row) => row.title);
      })
      .toEqual(["note"]);
    // The skipped file never got a grant.
    const refused = await page.evaluate(
      (path) =>
        window.pyxis.invoke("sources.import", { path }).then(
          () => "imported",
          (error: { code?: string }) => error.code,
        ),
      script,
    );
    expect(refused).toBe("file-access-denied");

    // A drop over the limit says how many files fit, and imports none of them.
    await page.evaluate(() => {
      const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
      const transfer = new DataTransfer();
      const file = Array.from(probe.files ?? [])[0]!;
      for (let index = 0; index < 21; index += 1) transfer.items.add(file);
      document
        .querySelector(".px-library-upload")!
        .dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: transfer,
            bubbles: true,
            cancelable: true,
          }),
        );
    });
    await expect(
      dialog.getByText("Puoi trascinare al massimo 20 file alla volta.", {
        exact: false,
      }),
    ).toBeVisible();
    const titles = await page.evaluate(() =>
      window.pyxis.invoke("sources.list", {}),
    );
    expect(titles.map((row) => row.title)).toEqual(["note"]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a mixed drop names the item it left out, and refuses an empty file by name", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drop-mixed-"));
  const notes = join(userData, "serie.md");
  const archive = join(userData, "archivio.zip");
  const empty = join(userData, "vuoto.md");
  writeFileSync(notes, "# Serie numeriche\n\nUna serie converge quando converge la successione delle somme parziali.\n");
  writeFileSync(archive, "PK");
  writeFileSync(empty, "");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator(".px-library-upload")).toBeVisible();
    await page.evaluate(() => {
      const probe = document.createElement("input");
      probe.type = "file";
      probe.id = "drop-probe";
      probe.multiple = true;
      document.body.append(probe);
    });
    await page.setInputFiles("#drop-probe", [notes, archive, empty]);
    await page.evaluate(() => {
      const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
      const transfer = new DataTransfer();
      for (const file of Array.from(probe.files ?? [])) transfer.items.add(file);
      document
        .querySelector(".px-library-upload")!
        .dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    // One file comes in. The result names the archive it left out and the empty file it refused, each on its line.
    const notesList = dialog.locator(".px-library-result-notes");
    await expect(notesList.getByRole("listitem")).toHaveText([
      "vuoto.md · Questo file è vuoto, quindi non c’è niente da importare.",
      "archivio.zip · Pyxis non può importarlo. Trascina singoli file dei tipi indicati.",
    ]);
    await expect(dialog.getByText("1 file importato.")).toBeVisible();
    const titles = await page.evaluate(() => window.pyxis.invoke("sources.list", {}));
    expect(titles.map((row) => row.title)).toEqual(["serie"]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a drop where nothing comes in still names each file it refused and each item it left out", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drop-none-"));
  const archive = join(userData, "archivio.zip");
  const empty = join(userData, "vuoto.md");
  const blank = join(userData, "bianco.md");
  writeFileSync(archive, "PK");
  writeFileSync(empty, "");
  writeFileSync(blank, "");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator(".px-library-upload")).toBeVisible();
    const drop = async (files: string[]) => {
      await page.evaluate(() => {
        document.querySelector("#drop-probe")?.remove();
        const probe = document.createElement("input");
        probe.type = "file";
        probe.id = "drop-probe";
        probe.multiple = true;
        document.body.append(probe);
      });
      await page.setInputFiles("#drop-probe", files);
      await page.evaluate(() => {
        const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
        const transfer = new DataTransfer();
        for (const file of Array.from(probe.files ?? [])) transfer.items.add(file);
        document
          .querySelector(".px-library-upload")!
          .dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      });
    };
    const notesList = dialog.locator(".px-library-result-notes");
    // An empty file and an archive: the empty file is refused and the archive left out, and both are named.
    await drop([archive, empty]);
    await expect(notesList.getByRole("listitem")).toHaveText([
      "vuoto.md · Questo file è vuoto, quindi non c’è niente da importare.",
      "archivio.zip · Pyxis non può importarlo. Trascina singoli file dei tipi indicati.",
    ]);
    await expect(dialog.getByText("Nessun file nuovo.")).toBeVisible();
    // Two empty files: each is named, not only the first.
    await drop([empty, blank]);
    await expect(notesList.getByRole("listitem")).toHaveText([
      "vuoto.md · Questo file è vuoto, quindi non c’è niente da importare.",
      "bianco.md · Questo file è vuoto, quindi non c’è niente da importare.",
    ]);
    // A single empty file still shows its notice, as it did.
    await drop([empty]);
    await expect(dialog.getByText("Questo file è vuoto, quindi non c’è niente da importare.")).toBeVisible();
    await expect(notesList).toHaveCount(0);
    const titles = await page.evaluate(() => window.pyxis.invoke("sources.list", {}));
    expect(titles).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
