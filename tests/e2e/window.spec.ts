import {
  expect,
  test,
  type Page,
} from "@playwright/test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { animationsSettled, clickSettled } from "./settled";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

async function clean(page: Page) {
  await expectNoAxeViolations(page);
}

// The window loads index.html from pyxis-app://app. CI also runs this against the packaged app.
test("window CSP: no string eval and no remote images in the main window", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-csp-"));
  const image = "https://tracker.example.com/pixel.png";
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await expect(
      page.getByRole("heading", { name: "Ciao, come ti chiami e cosa studi?", exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    expect(page.url()).toMatch(/^pyxis-app:\/\/app\/index\.html#/);
    // The route answers like the remote server would; a request the CSP blocks never reaches it.
    let requests = 0;
    await page.route(image, (route) => {
      requests++;
      return route.fulfill({
        contentType: "image/png",
        body: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          "base64",
        ),
      });
    });
    // Soft checks, so one run reports each missing protection. DevTools lets code it evaluates call eval past the
    // CSP, so the eval runs in a later task of the page's own.
    expect
      .soft(
        await page.evaluate(
          () =>
            new Promise<string>((resolve) =>
              setTimeout(() => {
                try {
                  resolve(String(eval("1")));
                } catch (error) {
                  resolve((error as Error).name);
                }
              }),
            ),
        ),
      )
      .toBe("EvalError");
    expect
      .soft(
        await page.evaluate(
          (src) =>
            new Promise<string>((resolve) => {
              const img = document.createElement("img");
              img.onload = () => resolve("loaded");
              img.onerror = () => resolve("blocked");
              img.src = src;
              document.body.append(img);
            }),
          image,
        ),
      )
      .toBe("blocked");
    expect.soft(requests).toBe(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

// Half of a 1280 px screen: Pyxis fits beside another window, and opens again at the width it was left at.
test("the window goes down to 640 px wide and no further, and keeps that width at the next start", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-narrow-window-"));
  const bounds = join(userData, "window.json");
  // The size under test is the one the app keeps, not one the run asks for.
  const launch = () => launchPyxis({ userData, env: { PYXIS_E2E_WINDOW: undefined } });
  const width = (app: Awaited<ReturnType<typeof launch>>) =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBounds().width);
  try {
    const first = await launch();
    try {
      await first.firstWindow();
      expect(await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getMinimumSize())).toEqual([640, 640]);
      await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(640, 700));
      await expect.poll(() => width(first)).toBe(640);
      await expect.poll(() => existsSync(bounds) && (JSON.parse(readFileSync(bounds, "utf8")) as { width: number }).width).toBe(640);
    } finally {
      await first.close();
    }
    const again = await launch();
    try {
      await again.firstWindow();
      expect(await width(again)).toBe(640);
    } finally {
      await again.close();
    }
  } finally {
    removeTestFolder(userData);
  }
});

// Up to 0.3.1 the window loaded from file://, so its localStorage (the language, dismissed notices, page settings)
// belongs to that origin. The update copies it once.
test("an update from the file:// window keeps what the renderer stored", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-storage-"));
  // A stylesheet in out/ stands in for the old file:// page, so this runs that build even when CI checks the packaged app.
  const launch = () => launchPyxis({ userData, packaged: false });
  const assets = join(process.cwd(), "out/renderer/assets");
  const stylesheet = join(
    assets,
    readdirSync(assets).find((name) => name.endsWith(".css"))!,
  );
  const marker = join(userData, "storage-carried.json");
  try {
    const first = await launch();
    const page = await first.firstWindow();
    await expect(
      page.getByRole("heading", { name: "Ciao, come ti chiami e cosa studi?", exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ keys: 0 });
    // A value the new origin already has is newer and stays.
    await page.evaluate(() => localStorage.setItem("pyxis-source-quality", "new"));
    // What 0.3.1 left behind: file:// storage, saved window bounds and no record of a copy.
    await first.evaluate(async ({ BrowserWindow }, stylesheet) => {
      const old = new BrowserWindow({ show: false });
      await old.loadFile(stylesheet);
      await old.webContents.executeJavaScript(
        'localStorage.setItem("pyxis.lang", "en"); localStorage.setItem("pyxis-dismissed-release", "v9.9.9"); localStorage.setItem("pyxis-source-quality", "old")',
      );
      old.destroy();
    }, stylesheet);
    await first.close();
    rmSync(marker);
    writeFileSync(join(userData, "window.json"), JSON.stringify({ width: 1280, height: 832 }));

    const updated = await launch();
    try {
      // The copy runs in a hidden window that opens before the main one.
      await expect
        .poll(() => updated.windows().some((w) => w.url().startsWith("pyxis-app://app/index.html")), { timeout: 30_000 })
        .toBe(true);
      const window = updated.windows().find((w) => w.url().startsWith("pyxis-app://app/index.html"))!;
      await expect(
        window.getByRole("heading", { name: "Hi! What's your name, and what do you study?", exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      expect(
        await window.evaluate(() => [
          localStorage.getItem("pyxis-dismissed-release"),
          localStorage.getItem("pyxis-source-quality"),
        ]),
      ).toEqual(["v9.9.9", "new"]);
      await expect.poll(() => updated.windows().length).toBe(1);
    } finally {
      await updated.close();
    }
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ keys: 2 });
  } finally {
    removeTestFolder(userData);
  }
});

// This same loop runs against an unpackaged build or the locally installed app.
// Live mode uses the signed-in engine for plan, lesson and quiz generation.
test("release loop: onboarding, smartbook, plan, lesson, quiz, export and restore", async () => {
  test.setTimeout(process.env.PYXIS_LIVE_RELEASE === "1" ? 600000 : 240000);
  const root = mkdtempSync(join(tmpdir(), "pyxis-release-"));
  // The backup goes next to the app's data: Pyxis refuses to save one inside it.
  const userData = join(root, "userData");
  const book = join(root, "motion.ptsb");
  const backup = join(root, "backup.zip");
  const exported = join(root, "Motion.pyxis");
  writeFileSync(
    book,
    makeBook({
      id: "motion",
      title: "Motion",
      chapters: [
        {
          title: "Velocity",
          text: "## p1 | Velocity\nVelocity is displacement divided by elapsed time. A displacement of 12 metres in 3 seconds gives a velocity of 4 metres per second.\n",
        },
      ],
      files: {
        "esami.md":
          ':::exercise{id="velocity" chapter="1"}\nA displacement of 12 metres takes 3 seconds. What is the velocity?\n:::solution\nVelocity = displacement / time = 4 m/s.\n:::\n:::\n',
      },
    }),
  );
  const replies = {
    markdown: {
      markdown:
        "## Velocity\nVelocity is displacement divided by elapsed time [P1].",
    },
    questions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        stem: `Velocity diagnostic ${i}`,
        options: ["Displacement/time", "Mass/time", "Heat/time", "Volume/time"],
        correct: 0,
        topicIndex: 0,
        passageIds: ["{{passage:0}}"],
        explanation: "Velocity measures displacement over time.",
      })),
    },
    // The Library asks the AI tool for the subject of the book it just added. It has nothing to say about it.
    files: { files: [] },
    quizQuestions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        kind: "tf",
        stem: `Velocity measures displacement over time. Statement {{question:${i}}}.`,
        correct: true,
        passageIds: ["{{passage:0}}"],
        explanation: "Velocity is displacement divided by elapsed time.",
      })),
    },
  };
  const live = process.env.PYXIS_LIVE_RELEASE === "1";
  const started = Date.now();
  let selectedModel: string | undefined;
  const env = {
    PYXIS_E2E_FILE: book,
    PYXIS_E2E_SAVE: backup,
    PYXIS_E2E_ZIP: backup,
    PYXIS_E2E_PLAN_REPLIES: live ? undefined : JSON.stringify(replies),
    PYXIS_E2E_SIMULATION_REPLIES: live
      ? undefined
      : JSON.stringify({
          score: {
            score: 1,
            feedback: "Velocity is displacement divided by time.",
            missed: [],
          },
        }),
    PYXIS_E2E_REPLY: live
      ? undefined
      : "Velocity is displacement divided by time [P1].",
  };
  const packaged = process.env.PYXIS_DIST_APP;
  const app = await launchPyxis({ userData, env });
  // What the app's processes log while the loop runs. A line of core's such as "pyxis-core: file sorting failed" is an
  // error it swallowed. Chromium writes to the same stream (the Intel Mac runner logs "EGL display types failed" at
  // every launch), so only core's own lines count.
  let coreLog = "";
  if (!live)
    app.process().stderr?.on("data", (chunk) => {
      coreLog += String(chunk);
      console.error(String(chunk));
    });
  try {
    console.log("release: window");
    const page = await app.firstWindow();
    if (process.env.PYXIS_E2E_HIDDEN === "1") {
      expect(
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => ({
            visible: window.isVisible(),
            focused: window.isFocused(),
          })),
        ),
      ).toEqual([{ visible: false, focused: false }]);
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    if (process.env.PYXIS_E2E_HIDDEN === "1") {
      console.log(
        "release: hidden rendering",
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => ({
            offscreen: window.webContents.isOffscreen(),
            frameRate: window.webContents.getFrameRate(),
          })),
        ),
      );
      console.log(
        "release: frame sample",
        await page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              let frames = 0;
              const start = performance.now();
              const tick = () => {
                frames++;
                if (performance.now() - start >= 1000) resolve(frames);
                else requestAnimationFrame(tick);
              };
              requestAnimationFrame(tick);
            }),
        ),
      );
    }
    // The first launch of a fresh install waits for core to create the workspace before onboarding shows; on a
    // Windows runner that can take longer than the default 5 s.
    await expect(
      page.getByRole("heading", { name: "Ciao, come ti chiami e cosa studi?", exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await clean(page);
    await page.getByRole("button", { name: "Salta", exact: true }).focus();
    await page.keyboard.press("Enter");
    await fromChiediToExams(page);
    await expect(
      page.getByRole("heading", { name: "Esami", exact: true }),
    ).toBeVisible();
    await toLibrary(page);
    await page
      .getByRole("button", { name: "Aggiungi fonti", exact: true })
      .click();
    await animationsSettled(page);
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Scegli i file", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Motion", exact: true }),
    ).toBeVisible();
    await expect
      .poll(async () =>
        (
          await page.evaluate(() => window.pyxis.invoke("sources.list", {}))
        ).some((s) => s.title === "Motion" && s.status === "ready"),
      )
      .toBe(true);
    await clean(page);
    if (live) {
      const models = await page.evaluate(() =>
        window.pyxis.invoke("engines.models", { provider: "claude" }),
      );
      const model =
        process.env.PYXIS_RELEASE_MODEL ??
        models.find((m) => /sonnet/i.test(m.name))?.id;
      selectedModel = model;
      await page.evaluate(() =>
        window.pyxis.invoke("engines.acknowledge", { providers: ["claude"] }),
      );
      expect(model).toBeTruthy();
      for (const feature of [
        "default",
        "plan",
        "lesson",
        "grading",
        "chat",
      ] as const) {
        await page.evaluate(
          ({ feature, model }) =>
            window.pyxis.invoke("engines.setFeature", {
              feature,
              provider: "claude",
              model,
            }),
          { feature, model: model! },
        );
      }
    }
    await page.getByRole("navigation", { name: "Sezioni" }).getByRole("link", { name: "Esami", exact: true }).click();
    await page
      .getByRole("button", { name: "Nuovo esame", exact: true })
      .click();
    await page.locator("#plan-title").fill("Motion");
    await page.getByRole("button", { name: "Non ho ancora la data", exact: true }).click();
    await page.getByRole("button", { name: "Continua", exact: true }).click();
    // The book is in the library already, so it comes in through the library picker.
    await page
      .getByRole("button", { name: "Dalla tua libreria", exact: true })
      .click();
    const picker = page.getByRole("dialog", { name: "Aggiungi dalla libreria" });
    await picker.getByRole("checkbox", { name: /Motion/ }).check();
    await picker.getByRole("button", { name: /^Aggiungi 1 fonte$/ }).click();
    await expect(page.getByText("1 fonte nell'esame")).toBeVisible();
    await page
      .getByRole("button", { name: "Crea l'esame", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Apri l'esame", exact: true })
      .click({ timeout: 240000 });
    await clean(page);
    console.log("release: plan");
    const plans = await page.evaluate(() =>
      window.pyxis.invoke("plans.list", {}),
    );
    const planId = plans.find((p) => p.title === "Motion")!.id;
    const plan = await page.evaluate(
      (planId) => window.pyxis.invoke("plans.read", { planId }),
      planId,
    );
    console.log("release: lesson");
    const topicId = plan!.topics[0]!.id;
    // Study routes can be opened directly without asserting obsolete mastery unlocks.
    await page.evaluate(
      ({ planId, topicId }) => {
        window.location.hash = `/plans/${planId}/lesson/${topicId}`;
      },
      { planId, topicId },
    );
    await expect(page.locator("article.passage")).toContainText(
      /velocity|velocità/i,
      { timeout: 120000 },
    );
    await clean(page);
    await page.evaluate(
      ({ planId, topicId }) => {
        window.location.hash = `/plans/${planId}/quiz/${topicId}`;
      },
      { planId, topicId },
    );
    await page.getByRole("button", { name: "Personalizza" }).click();
    await page
      .getByRole("button", { name: "Solo vero o falso", exact: true })
      .click();
    await page.getByRole("button", { name: "Inizia", exact: true }).click();
    console.log("release: quiz");
    for (let i = 0; i < 10; i++) {
      console.log(`release: question ${i}`);
      await page
        .getByRole("button", { name: "A Vero", exact: true })
        .click({ timeout: 120000 });
      if (i === 0) await clean(page);
      // Avanti, and on the last question Consegna, which hands in at once with nothing blank.
      await page
        .locator(".px-qz-nav")
        .getByRole("button", {
          name: i === 9 ? "Consegna" : "Avanti",
          exact: true,
        })
        .click({ timeout: 120000 });
    }
    // Graded: the line under the grade counts the answers, all ten right.
    await expect(page.locator(".px-res-headline")).toContainText("10 giuste");
    await clean(page);
    await page.evaluate(
      ({ planId, topicId }) => {
        location.hash = `/plans/${planId}/cards/${topicId}`;
      },
      { planId, topicId },
    );
    if (live)
      await expect
        .poll(
          async () =>
            (
              await page.evaluate(
                ({ planId, topicId }) =>
                  window.pyxis.invoke("study.cardsBuild", { planId, topicId }),
                { planId, topicId },
              )
            )?.state,
          { timeout: 120000 },
        )
        .toBe("succeeded");
    // Adding a card opens a small form from the study bar.
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    const newCard = page.getByRole("dialog", { name: "Nuova flashcard" });
    await newCard.getByRole("textbox", { name: "Fronte", exact: true }).fill("What is velocity?");
    await newCard.getByRole("textbox", { name: "Retro", exact: true }).fill("Displacement divided by elapsed time.");
    await newCard.getByRole("button", { name: "Aggiungi", exact: true }).click();
    await expect(newCard.getByRole("status")).toHaveText("Aggiunta. Puoi scriverne un'altra.");
    await page.keyboard.press("Escape");
    await expect(newCard).toHaveCount(0);
    await page.getByRole("button", { name: /^Gira\b/ }).click();
    await page.getByRole("button", { name: "La sapevo", exact: true }).click();
    await expect
      .poll(
        async () =>
          (
            await page.evaluate(
              ({ planId, topicId }) =>
                window.pyxis.invoke("study.queue", { planId, topicId }),
              { planId, topicId },
            )
          ).learning,
      )
      .toBeGreaterThan(0);
    await clean(page);
    console.log("release: cards");
    await page.evaluate((planId) => {
      location.hash = `/plans/${planId}/simulation`;
    }, planId);
    await page.getByRole("button", { name: "Inizia", exact: true }).click();
    await page
      .getByRole("textbox", { name: "La tua risposta", exact: true })
      .fill("Velocity = 12 m / 3 s = 4 m/s.");
    // One answer of the exam's: Consegna asks about the blank ones under itself.
    await page
      .getByRole("complementary", { name: "Domande" })
      .getByRole("button", { name: "Consegna", exact: true })
      .click();
    const confirm = page.getByRole("group", { name: /^Consegni con/ });
    await expect(page.locator(".px-res").or(confirm)).toBeVisible({ timeout: 120000 });
    if (await confirm.count())
      await confirm.getByRole("button", { name: "Consegna", exact: true }).click();
    await expect(page.locator(".px-res")).toBeVisible({
      timeout: 120000,
    });
    await expect(page.locator(".px-res")).toContainText(
      live ? /claude|sonnet/i : /fixture/i,
    );
    await clean(page);
    console.log("release: simulation");
    await page.evaluate((planId) => {
      location.hash = `/plans/${planId}`;
    }, planId);
    await expect(page.locator(".px-exam-rings")).toBeVisible();
    await clean(page);
    console.log("release: progress");
    await page.evaluate((planId) => {
      window.location.hash = `/plans/${planId}`;
    }, planId);
    await app.evaluate((_electron, path) => {
      process.env.PYXIS_E2E_SAVE = path;
    }, exported);
    await page
      .getByRole("button", { name: "Impostazioni dell'esame", exact: true })
      .click();
    await page.getByRole("button", { name: "Esporta", exact: true }).click();
    await clickSettled(page, page.getByRole("dialog").getByRole("button", { name: "Salva file", exact: true }));
    // Windows shows the file before the write has finished, so wait until it parses.
    const readExport = () => {
      try {
        return JSON.parse(readFileSync(exported, "utf8")) as { title: string; topics: unknown[] };
      } catch {
        return null;
      }
    };
    await expect.poll(readExport, { timeout: 30000 }).not.toBeNull();
    console.log("release: export");
    const file = readExport()!;
    expect(file.title).toBe("Motion");
    expect(file.topics).toHaveLength(1);
    await page.evaluate(() => {
      window.location.hash = "/settings/data";
    });
    await app.evaluate((_electron, path) => {
      process.env.PYXIS_E2E_SAVE = path;
    }, backup);
    await page
      .getByRole("button", { name: "Salva una copia in un file…", exact: true })
      .click();
    // A full backup of the workspace passed 5 s on the hosted Windows runner.
    await expect(
      page.getByText("La copia è pronta.", { exact: true }),
    ).toBeVisible({ timeout: 60000 });
    console.log("release: backup");
    expect(existsSync(backup)).toBe(true);
    await clean(page);
    await page.evaluate(
      (planId) => window.pyxis.invoke("plans.delete", { planId }),
      planId,
    );
    expect(
      await page.evaluate(() => window.pyxis.invoke("plans.list", {})),
    ).toHaveLength(0);
    console.log("release: restore");
    await page.getByRole("button", { name: "Ripristina da un file…", exact: true }).click();
    await Promise.all([
      page.waitForEvent("load"),
      page.getByRole("button", { name: /^Sostituisci / }).click(),
    ]);
    await expect
      .poll(async () =>
        (await page.evaluate(() => window.pyxis.invoke("plans.list", {}))).map(
          (p) => p.title,
        ),
      )
      .toEqual(["Motion"]);
    await page.evaluate(() => {
      window.location.hash = "/ask";
    });
    // Pyxis searches the student's material, the plan's files included.
    await page
      .getByRole("textbox", { name: "Messaggio", exact: true })
      .fill("What is velocity?");
    await page.getByRole("button", { name: "Invia", exact: true }).click();
    // The answer names its source in the row under it: the row is the link to one passage, or opens into the list of
    // several, whose first place opens the passage.
    const reply = page.locator(".px-msg:not(.px-msg-user)").last();
    const row = reply.locator(".px-sources-row");
    await expect(row).toBeVisible({ timeout: 120000 });
    await expect(reply.locator(".px-msg-text")).not.toContainText(/\[P\d/);
    await clean(page);
    if ((await row.getAttribute("aria-expanded")) === "false") {
      await row.click();
      await reply.locator(".px-sources-place, .px-sources-name").first().click();
    } else await row.click();
    await expect(page.getByText(/12 metres/).first()).toBeVisible();
    await clean(page);
    if (!live) expect(coreLog.split("\n").filter((line) => /pyxis-core:.*failed/.test(line))).toEqual([]);
    if (live)
      writeFileSync(
        ".tmp/m15-live-release.json",
        JSON.stringify(
          {
            model: selectedModel,
            latencyMs: Date.now() - started,
            packaged: Boolean(packaged),
            checks: [
              "onboarding",
              "import",
              "plan",
              "lesson",
              "quiz",
              "cards",
              "simulation",
              "progress",
              "export",
              "backup",
              "restore",
              "cited chat",
            ],
            at: new Date().toISOString(),
          },
          null,
          2,
        ),
      );
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// The Mac bundle leaves out SwiftShader (build/after-pack.cjs). The packaged app must report the same GPU features as
// Electron's own build, which still has it. Both are started from their executables, so Playwright treats them alike:
// an Electron it starts without an executable path gets its loader, which sets Chromium switches in the app, and
// Playwright 1.65 added --enable-unsafe-swiftshader to them. That made the build in out/ report "unavailable_software"
// where the package, which gets no loader, reported "disabled_off".
test("the packaged app reports the same GPU features as Electron's build", async () => {
  const packaged = process.env.PYXIS_DIST_APP;
  test.skip(!packaged, "Set PYXIS_DIST_APP to the packaged executable.");
  if (!packaged) return;
  async function features(executablePath: string, args: string[] = []) {
    const userData = mkdtempSync(join(tmpdir(), "pyxis-gpu-"));
    const app = await launchPyxis({ userData, packaged: executablePath, args });
    try {
      const page = await app.firstWindow();
      await page.waitForLoadState("load");
      const status = await app.evaluate(({ app }) => app.getGPUFeatureStatus());
      // Chromium picks the raster thread count from the machine's CPUs at launch, not from the files that ship. On the
      // macOS Intel runners two launches in one job disagree on it, so it says nothing about the package.
      const { multiple_raster_threads: _threads, ...rest } = status;
      return rest;
    } finally {
      await app.close();
      removeTestFolder(userData);
    }
  }
  const electronBinary: string = createRequire(import.meta.url)("electron");
  const electronBuild = await features(electronBinary, [
    join(process.cwd(), process.env.PYXIS_OUT ?? "out", "main/index.js"),
  ]);
  const packagedBuild = await features(packaged);
  expect(packagedBuild).toEqual(electronBuild);
});
