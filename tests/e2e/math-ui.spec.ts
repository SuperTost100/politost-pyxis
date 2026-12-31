import { expect, test, type Page } from "@playwright/test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MathCheck } from "../../src/shared/math-check";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { attachPythonRecording } from "./python-recording";

/**
 * How long the app lets a request take, a run and a check alike: `RUN_CEILING_MS` in `src/main/python-runtime.ts`, which covers
 * the load of the worker (`LOAD_TIMEOUT_MS` in `src/sandbox/host.js` is 60 s) and the work itself. A wait that gives up sooner
 * fails where the app would still succeed: on the hosted Intel Mac a run was recorded working, with Python still loading 29 s
 * after it started (`python-start` mark, run 44200146183). Keep it equal to that constant.
 */
const APP_REQUEST_CEILING_MS = 90_000;

/**
 * Waits for the first output of a run for as long as the app allows it, and ends at once, with what the page says, when the
 * run failed in the app's own way (a notice such as the load timeout, or an output that is not the expected one).
 */
async function expectFirstOutput(page: Page, expected: string) {
  const output = page.locator(".px-python pre").first();
  const notice = page.locator(".px-python p[role=status]");
  await expect
    .poll(
      async () => {
        // A throw ends the wait at once, which a value that is not the expected one would not.
        if ((await notice.count()) > 0) throw new Error(`the page says: ${await notice.first().innerText()}`);
        if ((await output.count()) === 0) return "waiting";
        const text = await output.innerText();
        if (text !== "" && text !== expected) throw new Error(`unexpected output: ${text}`);
        return text;
      },
      { timeout: APP_REQUEST_CEILING_MS, intervals: [250, 500, 1000] },
    )
    .toBe(expected);
}

/**
 * Waits for the failed badge of a check, for as long as the app lets a check take, and ends at once when the page shows a
 * badge of another kind (the check was verified, or could not be made) instead of the one the test is about.
 */
async function expectFailedBadge(page: Page) {
  const failed = page.locator(".px-check-badge.is-failed");
  const other = page.locator(".px-check-badge:not(.is-failed)");
  await expect
    .poll(
      async () => {
        if ((await failed.count()) > 0) return "failed";
        if ((await other.count()) > 0) throw new Error(`the page shows another badge: ${await other.first().innerText()}`);
        return "waiting";
      },
      { timeout: APP_REQUEST_CEILING_MS, intervals: [250, 500, 1000] },
    )
    .toBe("failed");
  await expect(failed.first()).toBeVisible();
}

async function launch(reply?: string, extra: Record<string, string> = {}) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-math-ui-"));
  const { version } = JSON.parse(
    readFileSync("resources/pyodide-manifest.json", "utf8"),
  );
  const pack = join(userData, "workspace/runtimes/pyodide", version);
  mkdirSync(pack, { recursive: true });
  cpSync(".tmp/pyodide", pack, { recursive: true });
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_REPLY: reply || undefined, ...extra } });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    return { app, page, userData };
  });
}

test("MATH-02 Python UI and failed Solver badge in both languages and themes", async () => {
  test.skip(
    !existsSync(".tmp/pyodide/pyodide.js"),
    "Requires the pinned Pyodide runtime fixture in .tmp/pyodide.",
  );
  // Four runs, each with its own cold load of Python, and the check behind the badge, which loads its own worker. Each is
  // allowed twice the 30 s measured on the hosted Intel Mac (the 60 s the app gives a load): 5 x 60 s, with 60 s for the launch,
  // the page changes and the screenshots. A slow run that works finishes or reports the page's reason before this ends.
  test.setTimeout(360000);
  const step = "La derivata è $x$.";
  const reply = `${step}\n\n\`\`\`check\n${JSON.stringify({ kind: "derivative", expr: "x**2*sin(x)", claimed: "x", step })}\n\`\`\``;
  const { app, page, userData } = await launch(reply);
  try {
    for (const [language, theme, width] of [
      ["it", "dark", 1280],
      ["it", "light", 960],
      ["en", "dark", 1280],
      ["en", "light", 960],
    ] as const) {
      await page.evaluate(
        async ({ language, theme }) => {
          localStorage.setItem("pyxis.lang", language);
          await window.pyxis.setAppearance(theme);
          window.location.hash = "/tools/python";
        },
        { language, theme },
      );
      await page.reload();
      await app.evaluate(
        ({ BrowserWindow }, width) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.webContents.getURL().includes("#/tools/python"))!
            .setSize(width, 800),
        width,
      );
      const code = page.getByRole("textbox", {
        name: /Codice Python|Python code/,
      });
      await code.fill("print('42')\nraise ValueError('example error')");
      // The button in Italian, the Ctrl or Cmd+Enter shortcut from the editor in English.
      if (language === "it")
        await page.getByRole("button", { name: /Esegui|Run/ }).click();
      else await code.press("ControlOrMeta+Enter");
      await expectFirstOutput(page, "42\n");
      await expect(page.locator(".px-python pre").last()).toContainText(
        "example error",
      );
      await expectNoAxeViolations(page);
      await saveShot(page, `m9-python-${language}-${theme}-${width}.png`);
    }
    const result = (await page.evaluate(() =>
      window.pyxis.invoke("chats.ask", {
        text: "derive x^2 sin x",
        allowGeneral: true,
      }),
    )) as { chatId: string };
    await page.evaluate((chatId) => {
      window.location.hash = `/ask/${chatId}`;
    }, result.chatId);
    await expectFailedBadge(page);
    // A failed check says so under its step, with the reason in words, and the row under the answer counts it. The loop
    // above left the app in English.
    await expect(page.locator(".px-check-badge.is-failed")).toHaveText("Not verifiedThe result does not match the expected value.");
    await expect(page.locator(".px-sources")).toHaveText("1 result not verified");
    await expectNoAxeViolations(page);
    await saveShot(page, "m9-failed-light.png");
  } catch (error) {
    await attachPythonRecording(app);
    throw error;
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Ctrl+Enter pressed before the Python page knows Python is there runs the code once it does", async () => {
  test.skip(
    !existsSync(".tmp/pyodide/pyodide.js"),
    "Requires the pinned Pyodide runtime fixture in .tmp/pyodide.",
  );
  // The launch (30 s), one cold load and run at twice the 30 s measured on the hosted Intel Mac (60 s), and room (60 s).
  test.setTimeout(150000);
  // The page reads which packs are there, and the answer to that read is held until the test has sent the key.
  const hold = mkdtempSync(join(tmpdir(), "pyxis-python-hold-"));
  const release = join(hold, "release");
  const { app, page, userData } = await launch(undefined, { PYXIS_E2E_READ_DELAY: `tools.runtime=until:${release}` });
  try {
    await page.evaluate(() => {
      window.location.hash = "/tools/python";
    });
    const code = page.getByRole("textbox", { name: /Codice Python|Python code/ });
    await code.fill("print('42')");
    // Run is disabled until the read has returned, and the read does not return before the file below exists, so the key
    // is sent to a page that does not know yet whether Python is there, however slow the runner is.
    await page.evaluate(() => {
      const run = [...document.querySelectorAll("button")].find((button) => /^(Esegui|Run)$/.test(button.getAttribute("aria-label") ?? button.textContent?.trim() ?? ""));
      if (!run) throw new Error("no Run button");
      if (!run.disabled) throw new Error("the read of the Python pack had already returned");
      document.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
    });
    writeFileSync(release, "");
    await expectFirstOutput(page, "42\n");
  } catch (error) {
    await attachPythonRecording(app);
    throw error;
  } finally {
    await app.close();
    removeTestFolder(userData);
    removeTestFolder(hold);
  }
});

test("Graph several functions and mark where they meet", async () => {
  test.skip(
    !existsSync(".tmp/pyodide/pyodide.js"),
    "Requires the pinned Pyodide runtime fixture in .tmp/pyodide.",
  );
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      window.location.hash = "/tools/graph";
    });
    const first = page.getByRole("textbox", { name: "Funzione f" });
    await first.fill("x^2");
    await page.getByRole("button", { name: "Aggiungi una funzione" }).click();
    await page.getByRole("textbox", { name: "Funzione g" }).fill("x+2");
    const meets = page.getByRole("region", { name: "Intersezioni" });
    await expect(meets.getByText("f e g")).toHaveCount(2);
    await expect(meets.getByText("(-1, 1)")).toBeVisible();
    await expect(meets.getByText("(2, 4)")).toBeVisible();
    await expect(page.locator(".px-graph-meet")).toHaveCount(2);
    // Each curve has its own stroke; g is dashed.
    await expect(page.locator("polyline[stroke-dasharray]").first()).toBeVisible();
    await page.getByRole("textbox", { name: "Funzione g" }).fill("x^2+1");
    await expect(
      meets.getByText("Le curve non si incontrano in questo intervallo."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Rimuovi g" }).click();
    await expect(page.getByRole("textbox", { name: "Funzione g" })).toHaveCount(0);
    await expect(page.locator(".px-graph-meets")).toHaveCount(0);
    await expectNoAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("MATH-02 ASK-05 live Solver verification and attached drawing vision", async () => {
  test.skip(
    process.env.PYXIS_LIVE_MATH !== "1",
    "Set PYXIS_LIVE_MATH=1 for signed-in engine validation.",
  );
  test.skip(
    !existsSync(".tmp/pyodide/pyodide.js"),
    "Requires the pinned Pyodide runtime fixture in .tmp/pyodide.",
  );
  test.setTimeout(180000);
  const { app, page, userData } = await launch();
  try {
    const models = (await page.evaluate(() =>
      window.pyxis.invoke("engines.models", { provider: "claude" }),
    )) as Array<{ id: string; name: string }>;
    const model = models.find((m) => /sonnet/i.test(m.name))!.id;
    await page.evaluate(
      (model) =>
        window.pyxis.invoke("engines.setFeature", {
          feature: "chat",
          provider: "claude",
          model,
        }),
      model,
    );
    const solver = (await page.evaluate(() =>
      window.pyxis.invoke("chats.ask", {
        text: "derive x^2 sin x",
        allowGeneral: true,
      }),
    )) as {
      chatId: string;
      message: {
        body: string;
        checks?: Array<{
          kind: MathCheck["kind"];
          expr: string;
          claimed: string;
          step: string;
        }>;
        modelId: string;
      };
    };
    const derivative = solver.message.checks?.find(
      (c) => c.kind === "derivative",
    );
    expect(derivative).toBeDefined();
    expect(
      await page.evaluate(
        (claim) => window.pyxis.invoke("tools.check", claim),
        derivative!,
      ),
    ).toMatchObject({ state: "verified" });
    await page.evaluate((id) => {
      window.location.hash = `/ask/${id}`;
    }, solver.chatId);
    // The grey check beside the step shows while the row under the answer, which counts it, is pressed.
    await expect(page.locator(".px-check-badge.is-verified").first()).toBeAttached({ timeout: 30000 });
    await page.locator(".px-msg:not(.px-msg-user)").last().locator(".px-sources-bar button").first().click();
    await expect(page.locator(".px-check-badge.is-verified").first()).toBeVisible();
    await saveShot(page, "m9-live-verified.png");
    await page.evaluate(() => {
      window.location.hash = "/tools/graph";
    });
    await expect(page.getByRole("textbox", { name: "Funzione f" })).toHaveValue(
      "sin(x)/x",
    );
    expect(await page.locator("svg polyline").count()).toBeGreaterThanOrEqual(
      3,
    );
    await expect(page.getByText(/Integrale da/)).toBeVisible();
    await saveShot(page, "m9-graph.png");
    await page.evaluate(() => {
      window.location.hash = "/tools/whiteboard";
    });
    // Canvas has an accessible label but no implicit image role.
    const board = page.locator('canvas[aria-label="Lavagna"]');
    await board.waitFor();
    const rect = (await board.boundingBox())!;
    await page.mouse.move(
      rect.x + rect.width * 0.2,
      rect.y + rect.height * 0.7,
    );
    await page.mouse.down();
    await page.mouse.move(
      rect.x + rect.width * 0.5,
      rect.y + rect.height * 0.2,
      { steps: 20 },
    );
    await page.mouse.move(
      rect.x + rect.width * 0.8,
      rect.y + rect.height * 0.7,
      { steps: 20 },
    );
    await page.mouse.move(
      rect.x + rect.width * 0.2,
      rect.y + rect.height * 0.7,
      { steps: 20 },
    );
    await page.mouse.up();
    await page.getByRole("button", { name: "Allega alla chat" }).click();
    await expect(page.getByText("lavagna.png")).toBeVisible();
    const stagedIn = join(userData, "workspace", "scratch", "whiteboard");
    const drawingPath = join(stagedIn, readdirSync(stagedIn).find((name) => name.endsWith(".png"))!);
    const vision = (await page.evaluate(
      async (path) => {
        const file = await window.pyxis.invoke("chats.attach", { path });
        return window.pyxis.invoke("chats.ask", {
          text: "Name the geometric shape in this drawing. One sentence.",
          attachments: [file.id],
          allowGeneral: true,
        });
      },
      drawingPath,
    )) as { message: { body: string; modelId: string } };
    expect(vision.message.body).toMatch(/triang/i);
    writeFileSync(
      ".shots/m9-live-check.json",
      JSON.stringify(
        { model, solver: solver.message, vision: vision.message },
        null,
        2,
      ),
    );
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
