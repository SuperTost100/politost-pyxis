import {
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page,
} from "@playwright/test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { animationsSettled, clickSettled } from "./settled";
import { removeTestFolder } from "./cleanup";
import { saveShot } from "./shots";

// Stand-ins for the two engine CLIs. They report a version and a sign-in state, nothing more, so no model is called.
function fakeBins(options: { claude: boolean | null; codex: boolean | null }) {
  const bin = mkdtempSync(join(tmpdir(), "pyxis-onb-bin-"));
  const fake = (name: string, body: string) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const missing = join(bin, "not-installed");
  return {
    bin,
    env: {
      // Only the stand-ins exist: engines installed on this computer must not show up, so the search sees no user folders.
      HOME: bin,
      PATH: "/usr/bin:/bin",
      CLI_FUNNEL_NO_SHELL_PATH: "1",
      CLI_FUNNEL_CLAUDE_BIN:
        options.claude === null
          ? missing
          : fake(
              "claude",
              `case "$1" in --version) echo "2.1.0";; auth) echo '{"loggedIn":${options.claude},"authMethod":"claude.ai"}';; esac`,
            ),
      CLI_FUNNEL_CODEX_BIN:
        options.codex === null
          ? missing
          : fake(
              "codex",
              options.codex
                ? `case "$1" in --version) echo "codex-cli 0.150.0";; login) echo "Logged in using ChatGPT";; *) exit 1;; esac`
                : `case "$1" in --version) echo "codex-cli 0.150.0";; login) echo "Not logged in"; exit 1;; *) exit 1;; esac`,
            ),
    },
  };
}

/**
 * Stand-ins for a tool that is not installed yet: an installer and the program it puts in place. Both wait while their
 * `hold` file is there and fail while their `fail` file is, so a test can stop on each state of the two steps. With
 * `install.empty` the installer says it is done and leaves no program.
 */
function heldTool(bin: string) {
  const file = (name: string) => join(bin, name);
  const staged = file("staged-claude");
  writeFileSync(
    staged,
    `#!/bin/sh
case "$1" in
  --version) echo "2.1.0";;
  auth)
    if [ "$2" = login ]; then
      echo "Opening https://claude.ai/oauth/authorize?code=true"
      echo "Paste code here if prompted >"
      while [ -f '${file("sign-in.hold")}' ]; do sleep 0.1; done
      [ -f '${file("sign-in.fail")}' ] && exit 1
      touch '${file("signed-in")}'
    elif [ -f '${file("signed-in")}' ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'
    else echo '{"loggedIn":false}'
    fi;;
esac
`,
  );
  chmodSync(staged, 0o755);
  const installer = file("installer.sh");
  writeFileSync(
    installer,
    `echo "Installing $1 into $HOME/.local/bin"
while [ -f '${file("install.hold")}' ]; do sleep 0.1; done
if [ -f '${file("install.fail")}' ]; then echo "curl: (6) Could not resolve host: claude.ai" >&2; exit 6; fi
if [ -f '${file("install.empty")}' ]; then echo "Done"; exit 0; fi
mkdir -p "$HOME/.local/bin"
cp '${staged}' "$HOME/.local/bin/$1"
echo "Done: $1 2.1.0"
`,
  );
  type Switch = "install.hold" | "install.fail" | "install.empty" | "sign-in.hold" | "sign-in.fail";
  return {
    env: { PYXIS_E2E_INSTALLER: installer },
    set: (name: Switch) => writeFileSync(file(name), ""),
    clear: (name: Switch) => rmSync(file(name), { force: true }),
    /** Puts Claude in place without Pyxis, as a student does from the vendor's page. */
    installByHand: () => {
      mkdirSync(join(bin, ".local/bin"), { recursive: true });
      copyFileSync(staged, join(bin, ".local/bin/claude"));
    },
  };
}

async function launch(
  userData: string,
  extra: Record<string, string>,
): Promise<ElectronApplication> {
  return launchPyxis({ userData, env: extra });
}

async function noAxeViolations(page: Page) {
  // A dialog that is still fading in can measure as low contrast, so wait for finite animations to end first.
  await animationsSettled(page);
  await expectNoAxeViolations(page);
}

/** Checks a state of the AI step for accessibility in both themes, and keeps a picture of each. It ends in the light one. */
async function bothThemes(page: Page, name: string) {
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await noAxeViolations(page);
    await saveShot(page, `onboarding/${name}-${theme}.png`);
  }
}

const profile = (page: Page) =>
  page.evaluate(() => window.pyxis.invoke("profile.get", {})) as Promise<{
    displayName: string;
    school: string;
    year: string;
    course: string;
    educationLevel: string;
    contentLanguage: string;
    crashReports: boolean;
    gradeScale: 30 | 100 | null;
    interests: string[];
    interestsOn: boolean;
  } | null>;
const button = (page: Page | Locator, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
// The stepper says where the student is once, to screen readers; the same text is not printed again on screen.
const stepper = (page: Page) => page.getByRole("list", { name: "Avanzamento" });
/** Where the head of setup stands: the mark, the stepper and the title. It stays put from one step to the next. */
const headPlace = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => {
      const { left, right, top } = document.querySelector(selector)!.getBoundingClientRect();
      return { left, right, top };
    };
    return {
      mark: box(".px-onboarding-head .px-brand"),
      stepper: box(".px-onboarding-head .px-stepper"),
      title: box(".px-onboarding-title h1"),
    };
  });
const currentStep = (page: Page) => page.locator("[aria-current=step]");
// The visible primary buttons: a state of a step has one, or none while it waits for a tool to be picked.
const primaryButtons = (page: Page) => page.locator(".ant-btn-primary:visible");
// The AI step's rows, one per tool, found by the tool's name.
const aiRow = (page: Page, name: string) =>
  page
    .getByRole("list", { name: "Le AI che Pyxis può usare" })
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
const aiState = (page: Page, name: string) =>
  aiRow(page, name).locator(".px-ai-state");
// The two steps an open row holds, install and sign-in.
const steps = (page: Page, name: string) =>
  page.getByRole("region", { name: `Configura ${name}` });
// What leaves this computer: a panel of the step from the start, which folds to one line once confirmed.
const leaves = (page: Page) =>
  page.getByRole("region", { name: "Cosa esce da questo computer" });
const confirmed = (page: Page) =>
  leaves(page).getByText("Hai confermato cosa esce da questo computer.");
// The engine rows under Advanced, found by the engine's name alone (a row's models can name another vendor).
const engineRow = (page: Page, name: string) =>
  page
    .getByRole("list", { name: "Strumenti su questo computer" })
    .getByRole("listitem")
    .filter({
      has: page.locator(".px-engine-name", { hasText: new RegExp(`^${name}$`) }),
    });
const advanced = (page: Page) =>
  button(page, "Avanzate: modello sul computer o chiave API");
// What the AI step found, said once to screen readers.
const found = (page: Page, text: string) =>
  page.getByRole("status").filter({ hasText: text });
// Setup is closed: no sidebar, so no sections and no Settings, until it ends.
async function noNavigation(page: Page) {
  await expect(page.getByRole("navigation", { name: "Sezioni" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Impostazioni", exact: true })).toHaveCount(0);
}

test("First setup: you with crash reports off, the AI with its notice, the two ways to keep material, then the switch in Settings", async () => {
  // The stand-in CLIs are POSIX shell scripts. Windows still runs the selection policy in the unit tests.
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const { bin, env } = fakeBins({ claude: true, codex: true });
  const app = await launch(userData, env);
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    // Step 1: the name, what the student studies and the crash reports, on one screen.
    await expect(
      page.getByRole("heading", { name: "Ciao, come ti chiami e cosa studi?" }),
    ).toBeVisible();
    const head = await headPlace(page);
    await expect(stepper(page).getByRole("listitem")).toHaveCount(3);
    await expect(currentStep(page)).toHaveText("Passo 1 di 3: 1 · Tu");
    await expect(page.getByText("Passo 1 di 3")).not.toBeInViewport();
    await expect(page.getByRole("radio", { name: "All'università" })).toBeChecked();
    // University asks for the degree course; school asks which school instead, starting at upper secondary.
    await expect(page.getByLabel("Corso di laurea", { exact: true })).toBeVisible();
    await page.getByRole("radio", { name: "A scuola" }).click();
    await expect(page.getByRole("radio", { name: "Superiore" })).toBeChecked();
    await expect(page.getByLabel("Corso di laurea", { exact: true })).toHaveCount(0);
    // The arrow keys move along the choice, as in any radio group.
    await page.getByRole("radio", { name: "A scuola" }).press("ArrowLeft");
    await expect(page.getByRole("radio", { name: "All'università" })).toBeChecked();
    await expect(page.getByRole("radio", { name: "All'università" })).toBeFocused();
    await noNavigation(page);
    // Crash reports are off until the student turns them on, and setup says where to change that later.
    await expect(
      page.getByRole("switch", { name: "Consenti segnalazioni di crash" }),
    ).not.toBeChecked();
    await expect(
      page.getByText("da Impostazioni, alla voce Privacy", { exact: false }),
    ).toBeVisible();
    await page.getByLabel("Nome", { exact: true }).fill("Ada");
    await page.getByLabel("Corso di laurea", { exact: true }).fill("Fisica");
    await noAxeViolations(page);
    await saveShot(page, "onboarding/1-you.png");
    await button(page, "Continua").click();

    // Step 2: the tools by the name of the account, what was found, and no model call anywhere.
    await expect(
      page.getByRole("heading", { name: "Claude e ChatGPT sono pronti" }),
    ).toBeVisible({ timeout: 30000 });
    await expect(currentStep(page)).toHaveText("Passo 2 di 3: 2 · L'AI");
    expect(await headPlace(page)).toEqual(head);
    await expect(found(page, "Ho trovato Claude e ChatGPT.")).toHaveCount(1);
    // One notice for both engines, here and not later in a task. Until it is confirmed Pyxis plans nothing with them.
    const notice = page.getByRole("region", {
      name: "Cosa esce da questo computer",
    });
    await expect(notice.getByText("Claude li invia ad Anthropic.")).toBeVisible();
    await expect(notice.getByText("ChatGPT li invia ad OpenAI.")).toBeVisible();
    await expect(
      page.getByRole("list", { name: "Le AI che Pyxis può usare" }).getByRole("listitem"),
    ).toHaveCount(3);
    await expect(aiState(page, "Claude")).toHaveText("Collegato");
    await expect(aiState(page, "ChatGPT")).toHaveText("Collegato");
    // With one tool connected, the others are offered as a second.
    await expect(button(aiRow(page, "Gemini"), "Collega anche questa: Gemini")).toHaveText("Collega anche questa");
    // The Gemini row promises no price, plan or duration: it says the offers depend on the country.
    await expect(aiRow(page, "Gemini")).toContainText("Google ha offerte per studenti che dipendono dal paese");
    await expect(aiRow(page, "Gemini")).not.toContainText(/gratis|AI Pro/i);
    // Continue is there and off, and says what it waits for.
    await expect(button(page, "Continua")).toBeDisabled();
    await expect(button(page, "Continua")).toHaveAccessibleDescription("Conferma con «Ho capito» per continuare.");
    // One primary button per state: while the notice waits, it is "Ho capito".
    await expect(primaryButtons(page)).toHaveText(["Ho capito"]);
    // Which engines Pyxis may use, and the model each gets, wait under Advanced.
    await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
    await bothThemes(page, "2-ai-notice");
    await notice.getByRole("button", { name: "Ho capito" }).click();
    // Confirmed, the panel folds to one line, which takes the focus of the button that is gone. It opens again on the
    // same facts and the two companies, and asks nothing.
    await expect(confirmed(page)).toBeVisible();
    await expect(notice.getByRole("listitem")).toHaveCount(0);
    await expect(button(notice, "Rileggi")).toBeFocused();
    await button(notice, "Rileggi").click();
    await expect(notice.getByText("ChatGPT li invia ad OpenAI.")).toBeVisible();
    await expect(notice.getByText("i brani estratti dalle tue fonti")).toBeVisible();
    await expect(button(notice, "Ho capito")).toHaveCount(0);
    await button(notice, "Chiudi").click();
    await expect(notice.getByRole("listitem")).toHaveCount(0);
    await expect(button(page, "Continua")).toBeEnabled();
    await expect(button(page, "Lo faccio dopo")).toHaveCount(0);
    await advanced(page).click();
    await expect(page.getByRole("radio", { name: /^Automatico/ })).toBeChecked();
    // The automatic plan shares the work: both ready engines get models.
    for (const name of ["Claude", "ChatGPT"])
      await expect(
        engineRow(page, name).locator(".px-engine-model"),
      ).not.toBeEmpty({ timeout: 30000 });
    await expect(primaryButtons(page)).toHaveText(["Continua"]);
    expect(
      (await page.evaluate(() => window.pyxis.invoke("engines.overview", {})))
        .filter((row) => row.id === "claude" || row.id === "codex")
        .map((row) => row.acknowledged),
    ).toEqual([true, true]);
    // No scan download is offered in setup: it comes up only when a scan is added.
    await expect(button(page, /^Scarica [\d.,]+ MB$/)).toHaveCount(0);
    await bothThemes(page, "2-ai-ready");
    // A new step opens at its top, not at the offset the last one was scrolled to.
    await page.setViewportSize({ width: 1280, height: 420 });
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await button(page, "Continua").click();
    await expect(
      page.getByRole("heading", { name: "Dove tieni il materiale di studio?" }),
    ).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Step 3: the profile is saved when the AI step ends, with crash reports off.
    await expect(currentStep(page)).toHaveText("Passo 3 di 3: 3 · Il materiale");
    expect(await headPlace(page)).toEqual(head);
    expect(await profile(page)).toMatchObject({
      displayName: "Ada",
      educationLevel: "university",
      course: "Fisica",
      crashReports: false,
      gradeScale: null,
    });
    await noNavigation(page);
    // Folders are read in place, so the step says nothing in them changes. The free books are no longer offered here.
    await expect(
      page.getByText("Pyxis legge soltanto: non sposta, non rinomina e non cancella niente nelle tue cartelle."),
    ).toBeVisible();
    await expect(button(page, "Libri PoliTost gratuiti")).toHaveCount(0);
    // Two ways to keep material, no primary action yet, and "later" ends setup.
    await expect(button(page, "Una cartella con tutto lo studio")).toBeVisible();
    await expect(primaryButtons(page)).toHaveCount(0);
    await expect(button(page, "Lo faccio dopo")).toBeVisible();
    await noAxeViolations(page);
    await saveShot(page, "onboarding/3-material.png");

    // One folder per subject asks for the folders, and Back returns to the choice with the heading focused.
    await button(page, "Una cartella per ogni materia").click();
    await expect(
      page.getByRole("heading", { name: "Dove sono le cartelle delle materie?" }),
    ).toBeFocused();
    await expect(button(page, "Scegli le cartelle")).toBeVisible();
    await expect(page.getByText("Quando aggiungi un file, lo legge da solo.", { exact: false })).toBeVisible();
    await noAxeViolations(page);
    await button(page, "Passo precedente").click();
    await expect(
      page.getByRole("heading", { name: "Dove tieni il materiale di studio?" }),
    ).toBeFocused();
    await button(page, "Lo faccio dopo").click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(
      page.getByRole("navigation", { name: "Sezioni" }),
    ).toBeVisible();
    await expect(page.locator(".px-side-me")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^(Buongiorno|Buon pomeriggio|Buonasera)/);
    // Nothing was linked or imported, and setup makes no exam.
    expect(await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).toEqual([]);
    expect(await page.evaluate(() => window.pyxis.invoke("plans.list", {}))).toEqual([]);

    // The Settings switch shows the stored choice, saves each change and matches the setup wording.
    await page.evaluate(() => {
      location.hash = "/settings/privacy";
    });
    const saved = page.getByRole("switch", {
      name: "Segnalazioni di crash",
    });
    await expect(saved).not.toBeChecked();
    // The explanation is folded under the switch. Already on Privacy, the page does not send the student to Privacy.
    await expect(page.getByText("I rapporti vengono cancellati dopo 90 giorni")).toBeHidden();
    await page.getByText("Cosa contiene un rapporto", { exact: true }).click();
    await expect(page.getByText("I rapporti vengono cancellati dopo 90 giorni")).toBeVisible();
    await expect(page.getByText("alla voce Privacy", { exact: false })).toHaveCount(0);
    await noAxeViolations(page);
    await saved.click();
    await expect(saved).toBeChecked();
    await expect
      .poll(async () => (await profile(page))?.crashReports)
      .toBe(true);
    await page.reload();
    await expect(
      page.getByRole("switch", { name: "Segnalazioni di crash" }),
    ).toBeChecked();
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: each tool shows its real state, an expired sign-in is never connected, and the student's pick of engines is saved", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const { bin, env } = fakeBins({ claude: true, codex: false });
  // Antigravity says it has a Gemini key, but its provider turns every call away with a 401, as Codex did after its token
  // expired.
  const agy = join(bin, "agy");
  writeFileSync(
    agy,
    `#!/bin/sh
case "$1" in
  --version) echo "1.5.13";;
  models) printf 'gemini-3.8-flash\\tGemini 3.8 Flash\\n';;
  *) echo "Error: request failed with status 401 Unauthorized" >&2; exit 1;;
esac
`,
  );
  chmodSync(agy, 0o755);
  const app = await launch(userData, { ...env, CLI_FUNNEL_AGY_BIN: agy, GEMINI_API_KEY: "test-key" });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    await expect(aiState(page, "Gemini")).toHaveText("Collegato", { timeout: 30000 });
    await expect(aiState(page, "Claude")).toHaveText("Collegato");
    await expect(aiState(page, "ChatGPT")).toHaveText("Serve l'accesso");
    await page
      .getByRole("region", { name: "Cosa esce da questo computer" })
      .getByRole("button", { name: "Ho capito" })
      .click();
    await advanced(page).click();
    await expect(engineRow(page, "Gemini").locator(".px-engine-model")).not.toBeEmpty({
      timeout: 30000,
    });

    // The provider refuses a call: the row turns to an expired sign-in, offers Sign in, and the plan stops using it.
    const refused = await page.evaluate(() =>
      window.pyxis
        .invoke("engines.test", { provider: "antigravity" })
        .then(() => "answered", (err: { code?: string }) => err.code),
    );
    expect(refused).toBe("not-logged-in");
    await expect(aiState(page, "Gemini")).toHaveText("Accesso scaduto");
    await expect(engineRow(page, "Gemini")).toContainText("Accesso scaduto");
    await button(aiRow(page, "Gemini"), "Accedi a Gemini").click();
    await expect(steps(page, "Gemini").getByText("Gemini è installato")).toBeVisible();
    await expect(button(steps(page, "Gemini"), "Accedi dal terminale")).toBeVisible();
    await expect
      .poll(async () =>
        Object.values(
          await page.evaluate(() => window.pyxis.invoke("engines.features", {})),
        ).map((selection) => selection.provider),
      )
      .not.toContain("antigravity");
    await noAxeViolations(page);

    // "I choose" starts from the engines that are ready: Claude, which cannot be unticked while it is the only one.
    await page.getByRole("radio", { name: /^Scelgo io/ }).click();
    await expect(page.getByRole("radio", { name: /^Scelgo io/ })).toBeChecked();
    const box = (name: string) => page.getByRole("checkbox", { name: `Usa ${name}` });
    await expect(box("Claude")).toBeChecked();
    await expect(box("Claude")).toBeDisabled();
    await expect(box("ChatGPT")).not.toBeChecked();
    await box("ChatGPT").click();
    await expect(box("ChatGPT")).toBeChecked();
    await expect(box("Claude")).toBeEnabled();
    const choice = () =>
      page.evaluate(() => window.pyxis.invoke("engines.choice", {}));
    await expect.poll(choice).toEqual({ allowed: ["claude", "codex"], order: null });
    await noAxeViolations(page);

    // The pick outlasts leaving the step, and opens Advanced by itself on the way back. Automatic puts every ready
    // engine back.
    await button(page, "Continua").click();
    await button(page, "Passo precedente").click();
    await expect(page.getByRole("radio", { name: /^Scelgo io/ })).toBeChecked({
      timeout: 30000,
    });
    await expect(box("ChatGPT")).toBeChecked();
    await page.getByRole("radio", { name: /^Automatico/ }).click();
    await expect.poll(choice).toEqual({ allowed: null, order: null });
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: an Antigravity program older than 1.5 says it needs an update, is not connected, and is not offered for the plan", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-old-agy-"));
  const { bin, env } = fakeBins({ claude: true, codex: false });
  const agy = join(bin, "agy");
  writeFileSync(
    agy,
    `#!/bin/sh
case "$1" in
  --version) echo "1.4.0";;
  models) printf 'gemini-3.8-flash\\tGemini 3.8 Flash\\n';;
  *) exit 1;;
esac
`,
  );
  chmodSync(agy, 0o755);
  const app = await launch(userData, { ...env, CLI_FUNNEL_AGY_BIN: agy, GEMINI_API_KEY: "test-key" });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    await expect(aiState(page, "Claude")).toHaveText("Collegato", { timeout: 30000 });
    await expect(aiState(page, "Gemini")).toHaveText("Da aggiornare");
    await expect(aiRow(page, "Gemini")).toContainText("Gemini richiede Antigravity 1.5 o successivo. Aggiorna il programma e Pyxis tornerà a usarlo.");
    // Its row has no button, so no sign-in is offered for a tool that is signed in.
    await expect(button(aiRow(page, "Gemini"), /^(Collega|Accedi)/)).toHaveCount(0);
    await page
      .getByRole("region", { name: "Cosa esce da questo computer" })
      .getByRole("button", { name: "Ho capito" })
      .click();
    await advanced(page).click();
    await expect(engineRow(page, "Gemini")).toContainText("Da aggiornare");
    await expect(engineRow(page, "Gemini")).toContainText("Gemini richiede Antigravity 1.5 o successivo");
    await expect
      .poll(async () =>
        Object.values(await page.evaluate(() => window.pyxis.invoke("engines.features", {}))).map((selection) => selection.provider),
      )
      .not.toContain("antigravity");
    await noAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: a signed-out tool offers sign-in first, with none installed nothing is picked, and later continues", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const out = fakeBins({ claude: false, codex: null });
  let app = await launch(userData, out.env);
  try {
    let page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    await expect(
      found(page, "Ho trovato Claude, ma serve ancora l'accesso."),
    ).toHaveCount(1, { timeout: 30000 });
    await expect(
      page.getByRole("heading", { name: "Con quale AI vuoi studiare?" }),
    ).toBeVisible();
    // The installed tool is offered first: one sign-in left, and its button is the step's one primary action.
    const claude = aiRow(page, "Claude");
    await expect(aiState(page, "Claude")).toHaveText("Serve l'accesso");
    await expect(button(claude, "Accedi con Claude")).toBeVisible();
    await expect(claude.getByText("Claude è installato")).toBeVisible();
    await expect(claude.getByText("Si apre il browser sulla pagina di Anthropic: accedi lì, poi torna qui.")).toBeVisible();
    await expect(primaryButtons(page)).toHaveText(["Accedi con Claude"]);
    await expect(button(page, "Lo faccio dopo")).toBeVisible();
    await bothThemes(page, "2-ai-signed-out");
    await app.close();

    const none = fakeBins({ claude: null, codex: null });
    app = await launch(userData, none.env);
    page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    await expect(
      found(page, "Non ho trovato nessuna AI su questo computer."),
    ).toHaveCount(1, { timeout: 30000 });
    // Nothing is picked for the student: three rows, each with its button, and none open.
    for (const name of ["Claude", "ChatGPT", "Gemini"])
      await expect(button(aiRow(page, name), `Collega ${name}`)).toHaveText("Collega");
    await expect(page.getByRole("region", { name: /^Configura / })).toHaveCount(0);
    // In a narrow window the button goes under its tool's text and starts where the text does.
    const window = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await page.setViewportSize({ width: 640, height: 800 });
    for (const name of ["Claude", "ChatGPT", "Gemini"]) {
      const text = (await aiRow(page, name).getByRole("heading").boundingBox())!;
      const connect = (await button(aiRow(page, name), `Collega ${name}`).boundingBox())!;
      expect(connect.y, name).toBeGreaterThan(text.y + text.height);
      expect(Math.abs(connect.x - text.x), name).toBeLessThan(1);
    }
    await saveShot(page, "onboarding/2-ai-640.png");
    await page.setViewportSize(window);
    // Continue is off and says why. "Later" is there, as a quiet link and not as the step's main action.
    await expect(primaryButtons(page)).toHaveCount(0);
    await expect(button(page, "Continua")).toBeDisabled();
    await expect(button(page, "Continua")).toHaveAccessibleDescription("Collega un'AI per continuare.");
    await expect(button(page, "Lo faccio dopo")).toBeEnabled();
    // What will leave this computer is said before anything is connected, with no company and nothing to confirm.
    await expect(leaves(page).getByRole("listitem")).toHaveText([
      "il testo delle richieste",
      "i brani estratti dalle tue fonti",
      "gli allegati",
      "quando scrive flashcard o chiedi delle tue, quelle che hai già",
      "quando chiedi dei tuoi risultati, i voti dei quiz e lo stato degli argomenti di quell'esame",
      "dopo un quiz o un'altra prova, le risposte scritte da correggere e le domande che hai sbagliato, con le tue risposte, per capire che cosa ripassare",
      "dal tuo profilo possono uscire il livello di studio, l'anno, la scuola, il corso e gli interessi, ma non il nome",
    ]);
    await expect(leaves(page)).not.toContainText(/Anthropic|OpenAI|Google/);
    await expect(button(leaves(page), "Ho capito")).toHaveCount(0);
    // Each row links to the plans, and each link names its tool for screen readers.
    await expect(
      button(page, /^Vedi i piani di (Claude|ChatGPT|Gemini)$/),
    ).toHaveCount(3);
    await bothThemes(page, "2-ai-none");
    // An API key is added later in Settings, and Advanced says so.
    await advanced(page).click();
    await expect(
      page.getByText("Una chiave API la aggiungi dopo la configurazione", { exact: false }),
    ).toBeVisible();
    await noAxeViolations(page);
    // "Later" goes on with nothing connected, and saves the profile as Continue does.
    await button(page, "Lo faccio dopo").click();
    await expect(
      page.getByRole("heading", { name: "Dove tieni il materiale di studio?" }),
    ).toBeVisible();
    expect(await profile(page)).not.toBeNull();
    await button(page, "Passo precedente").click();
    await expect(currentStep(page)).toHaveText("Passo 2 di 3: 2 · L'AI");
    rmSync(none.bin, { recursive: true, force: true });
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(out.bin, { recursive: true, force: true });
  }
});

test("First setup: cancelling a sign-in before its page opens is not a failure, and signing in again works", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const { bin, env } = fakeBins({ claude: false, codex: null });
  // The sign-in prints nothing and waits, as a CLI does before it has a page to show.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\ncase "$1" in --version) echo "2.1.0";; auth) if [ "$2" = login ]; then exec sleep 60; fi; echo '{"loggedIn":false,"authMethod":"claude.ai"}';; esac\n`,
  );
  const app = await launch(userData, env);
  try {
    const page = await app.firstWindow();
    await button(page, "Continua").click();
    const claude = aiRow(page, "Claude");
    await expect(button(claude, "Accedi con Claude")).toBeVisible({
      timeout: 30000,
    });
    await button(claude, "Accedi con Claude").click();
    await button(claude, "Annulla").click();
    // Idle again means Cancel is gone. The button's name is matched loosely, as antd can keep a spinner icon in it
    // until the icon's exit transition ends.
    await expect(button(claude, "Annulla")).toHaveCount(0);
    const signIn = button(claude, /Accedi con Claude$/);
    await expect(signIn).toBeVisible();
    await expect(page.getByText("Accesso non completato.")).toHaveCount(0);
    // Starting again is not undone by the answer to the cancelled attempt.
    await signIn.click();
    await expect(button(claude, "Annulla")).toBeVisible();
    // The cancelled attempt's answer would undo this within moments; its absence has no signal, so this waits a fixed time.
    await page.waitForTimeout(500);
    await expect(button(claude, "Annulla")).toBeVisible();
    await expect(page.getByText(/Accesso non completato/)).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: the row shows the install, a failure with its technical details, the sign-in, a failed sign-in, then asks to confirm", async () => {
  test.skip(process.platform === "win32", "the stand-ins are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-steps-"));
  const { bin, env } = fakeBins({ claude: null, codex: null });
  const held = heldTool(bin);
  held.set("install.hold");
  held.set("install.fail");
  held.set("sign-in.hold");
  held.set("sign-in.fail");
  const app = await launch(userData, { ...env, ...held.env });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    const claude = aiRow(page, "Claude");
    const work = steps(page, "Claude");
    const step = (text: string) => work.locator(".px-ai-step").filter({ hasText: text });
    await button(claude, "Collega Claude").click({ timeout: 30000 });

    // Installing: the first step runs and the second waits. No command and nothing the installer prints.
    await expect(aiState(page, "Claude")).toHaveText("Installazione in corso");
    await expect(step("Scarico e installo Claude")).toHaveAttribute("aria-current", "step");
    await expect(work.getByRole("progressbar", { name: "Installazione di Claude" })).toBeVisible();
    await expect(step("Poi accedi con il tuo account Claude")).toBeVisible();
    await expect(page.getByText(/curl|install\.sh|Installing claude/)).toHaveCount(0);
    await expect(work).toBeFocused();
    await expect(button(page, "Continua")).toBeDisabled();
    await bothThemes(page, "2-ai-installing");

    // Cancelled, the row closes and the focus is back on its button.
    await button(work, "Annulla").click();
    await expect(work).toHaveCount(0);
    await expect(button(claude, "Collega Claude")).toBeFocused();

    // Failed: the step says so. The command and the installer's last lines wait under the technical details.
    held.clear("install.hold");
    await button(claude, "Collega Claude").click();
    await expect(aiState(page, "Claude")).toHaveText("Non installato");
    await expect(work.getByRole("alert")).toHaveText("L'installazione di Claude non è riuscita.");
    await expect(button(work, "Apri la pagina di Anthropic")).toBeVisible();
    await expect(work.getByText(/curl/)).toBeHidden();
    await saveShot(page, "onboarding/2-ai-install-failed.png");
    await work.getByText("Dettagli tecnici", { exact: true }).click();
    await expect(work.getByLabel("Dettagli tecnici")).toContainText("curl -fsSL 'https://claude.ai/install.sh' | bash");
    await expect(work.getByLabel("Dettagli tecnici")).toContainText("Could not resolve host: claude.ai");
    await bothThemes(page, "2-ai-install-details");

    // Installed, it goes on to the sign-in by itself: the page to open again, and the field for a code.
    held.clear("install.fail");
    await button(work, "Riprova").click();
    await expect(step("Claude è installato")).toHaveClass(/is-done/, { timeout: 30000 });
    await expect(aiState(page, "Claude")).toHaveText("Accesso in corso");
    await expect(step("Ti aspetto nel browser")).toHaveAttribute("aria-current", "step");
    await expect(work.getByText("Completa l'accesso nella pagina di Anthropic che si è aperta.", { exact: false })).toBeVisible();
    await expect(button(work, "Riapri la pagina di accesso")).toBeVisible();
    await expect(work.getByRole("textbox", { name: "Codice di accesso" })).toBeVisible();
    await bothThemes(page, "2-ai-signing-in");

    // Failed sign-in: the first step stays done, and the second can be tried again.
    held.clear("sign-in.hold");
    await expect(work.getByRole("alert")).toHaveText("Accesso non completato.");
    await expect(aiState(page, "Claude")).toHaveText("Serve l'accesso");
    await expect(step("Claude è installato")).toHaveClass(/is-done/);
    await work.getByText("Dettagli tecnici", { exact: true }).click();
    await expect(work.getByLabel("Dettagli tecnici")).toContainText("Login did not complete");
    await bothThemes(page, "2-ai-sign-in-failed");

    // Connected: the row closes, and the panel names the company and asks. Continue stays off until the answer.
    held.clear("sign-in.fail");
    await button(work, "Riprova").click();
    await expect(aiState(page, "Claude")).toHaveText("Collegato", { timeout: 30000 });
    await expect(work).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Claude è pronto" })).toBeVisible();
    await expect(found(page, "Ho trovato Claude.")).toHaveCount(1);
    await expect(leaves(page).getByText("Claude li invia ad Anthropic.")).toBeVisible();
    await expect(leaves(page).getByText("Pyxis non invia niente finché non confermi.")).toBeVisible();
    await expect(button(page, "Continua")).toBeDisabled();
    await expect(primaryButtons(page)).toHaveText(["Ho capito"]);
    await expect(button(page, "Lo faccio dopo")).toBeEnabled();
    await bothThemes(page, "2-ai-connected");

    // "Later" goes on without the answer, and nothing is confirmed on the student's behalf.
    await button(page, "Lo faccio dopo").click();
    await expect(page.getByRole("heading", { name: "Dove tieni il materiale di studio?" })).toBeVisible();
    const acknowledged = () =>
      page.evaluate(async () =>
        (await window.pyxis.invoke("engines.overview", {})).filter((row) => row.id === "claude").map((row) => row.acknowledged),
      );
    expect(await acknowledged()).toEqual([false]);
    await button(page, "Passo precedente").click();
    await button(leaves(page), "Ho capito").click({ timeout: 30000 });
    await expect(confirmed(page)).toBeVisible();
    expect(await acknowledged()).toEqual([true]);
    await saveShot(page, "onboarding/2-ai-confirmed.png");
    await button(page, "Continua").click();
    await expect(page.getByRole("heading", { name: "Dove tieni il materiale di studio?" })).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: Gemini's sign-in keeps its written steps, and an install left for another tool goes on in its row without a sign-in", async () => {
  test.skip(process.platform === "win32", "the stand-ins are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-two-"));
  const { bin, env } = fakeBins({ claude: null, codex: null });
  const held = heldTool(bin);
  held.set("install.hold");
  held.set("sign-in.hold");
  // An Antigravity that is installed and signed out.
  const agy = join(bin, "agy");
  writeFileSync(agy, `#!/bin/sh\ncase "$1" in --version) echo "1.5.13";; *) echo "Please sign in to continue." >&2; exit 1;; esac\n`);
  chmodSync(agy, 0o755);
  const app = await launch(userData, { ...env, ...held.env, CLI_FUNNEL_AGY_BIN: agy });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    // The one tool that is installed opens by itself on its sign-in, which happens in a terminal.
    const gemini = steps(page, "Gemini");
    await expect(gemini.getByText("Accedi con il tuo account Google")).toBeVisible({ timeout: 30000 });
    await expect(gemini.locator(".px-ai-howto > li")).toHaveCount(4);
    await expect(button(gemini, "Accedi dal terminale")).toBeVisible();
    await bothThemes(page, "2-ai-terminal");

    // Claude's install starts, then the student goes back to Gemini: Gemini opens and Claude's install stays in sight.
    await button(aiRow(page, "Claude"), "Collega Claude").click();
    await expect(gemini).toHaveCount(0);
    await button(aiRow(page, "Gemini"), "Accedi a Gemini").click();
    await expect(gemini).toBeVisible();
    await expect(aiState(page, "Claude")).toHaveText("Installazione in corso");
    // It ends, and the row says a sign-in is needed. Nobody is waiting for that sign-in, so none has started.
    held.clear("install.hold");
    await expect(aiState(page, "Claude")).toHaveText("Serve l'accesso", { timeout: 30000 });
    await expect(steps(page, "Claude")).toHaveCount(0);
    await expect(button(aiRow(page, "Claude"), "Accedi a Claude")).toBeVisible();
    await expect(gemini).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: cancelling one tool's install leaves another's sign-in alone, and a tool installed by hand after a failure can be signed in to", async () => {
  test.skip(process.platform === "win32", "the stand-ins are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-cancel-"));
  const { bin, env } = fakeBins({ claude: null, codex: false });
  // ChatGPT is installed and signed out, and its sign-in waits for the browser.
  writeFileSync(
    join(bin, "codex"),
    `#!/bin/sh\ncase "$1 $2" in --version*) echo "codex-cli 0.150.0";; "login status") echo "Not logged in"; exit 1;; login*) exec sleep 60;; *) exit 1;; esac\n`,
  );
  // Gemini is connected: with no tool ready, the signed-out one would be picked again by itself.
  const agy = join(bin, "agy");
  writeFileSync(
    agy,
    `#!/bin/sh\ncase "$1" in --version) echo "1.5.13";; models) printf 'gemini-3.8-flash\\tGemini 3.8 Flash\\n';; *) exit 1;; esac\n`,
  );
  chmodSync(agy, 0o755);
  const held = heldTool(bin);
  held.set("install.hold");
  held.set("install.fail");
  const app = await launch(userData, { ...env, ...held.env, CLI_FUNNEL_AGY_BIN: agy, GEMINI_API_KEY: "test-key" });
  try {
    const page = await app.firstWindow();
    await button(page, "Continua").click();
    await button(aiRow(page, "Claude"), "Collega anche questa: Claude").click({ timeout: 30000 });
    await expect(aiState(page, "Claude")).toHaveText("Installazione in corso");
    await button(aiRow(page, "ChatGPT"), "Accedi a ChatGPT").click();
    await expect(aiState(page, "ChatGPT")).toHaveText("Accesso in corso");
    await button(steps(page, "Claude"), "Annulla").click();
    await expect(steps(page, "Claude")).toHaveCount(0);
    await expect(aiState(page, "ChatGPT")).toHaveText("Accesso in corso");
    await expect(steps(page, "ChatGPT")).toBeVisible();

    // An installer that says it is done and leaves no program did not work, and its row says so behind another tool too.
    held.clear("install.fail");
    held.set("install.empty");
    await button(aiRow(page, "Claude"), "Collega anche questa: Claude").click();
    await expect(aiState(page, "Claude")).toHaveText("Installazione in corso");
    await button(aiRow(page, "ChatGPT"), "Accedi a ChatGPT").click();
    held.clear("install.hold");
    await expect(aiState(page, "Claude")).toHaveText("Non installato", { timeout: 30000 });
    await expect(aiState(page, "ChatGPT")).toHaveText("Accesso in corso");

    // The install fails, and the student follows the hint: the vendor's page, then back here.
    held.set("install.hold");
    await button(steps(page, "Claude"), "Riprova").click();
    await button(steps(page, "Claude"), "Annulla").click();
    held.set("install.fail");
    held.clear("install.hold");
    await button(aiRow(page, "Claude"), "Collega anche questa: Claude").click();
    await expect(steps(page, "Claude").getByRole("alert")).toHaveText("L'installazione di Claude non è riuscita.");
    held.installByHand();
    // Coming back to the window reads the tools again.
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(steps(page, "Claude").getByText("Claude è installato")).toBeVisible({ timeout: 40000 });
    await expect(steps(page, "Claude").getByRole("alert")).toHaveCount(0);

    // A code typed for a sign-in the student left is not in the field of the next one.
    held.set("sign-in.hold");
    await clickSettled(page, aiRow(page, "Claude").getByRole("button", { name: /^Accedi (con|a) Claude$/ }));
    const code = steps(page, "Claude").getByRole("textbox", { name: "Codice di accesso" });
    await expect(steps(page, "Claude").getByRole("status")).toHaveText(/codice/);
    await code.fill("vecchio");
    await button(aiRow(page, "ChatGPT"), "Accedi a ChatGPT").click();
    await button(aiRow(page, "Claude"), "Accedi a Claude").click();
    await expect(code).toHaveValue("");

    // Core restarts, and the sign-in is gone with it: the code can't be sent, and the step says so and can be tried again.
    await code.fill("nuovo");
    await app.evaluate(({ app }) => {
      const core = app.getAppMetrics().find((metric) => metric.name === "pyxis-core");
      process.kill(core!.pid);
    });
    await button(steps(page, "Claude"), "Invia").click();
    await expect(steps(page, "Claude").getByRole("alert")).toHaveText("Accesso non completato.", { timeout: 15000 });
    await expect(button(steps(page, "Claude"), "Riprova")).toBeVisible();
  } finally {
    // On Windows the sign-in of a killed core still runs, and any that does can hold what it inherited from the app, which
    // `close` waits for. It stops once nothing holds it.
    held.clear("sign-in.hold");
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: skipping leaves crash reports off, and a new profile at school sets exams out of 100", async () => {
  test.setTimeout(180000);
  const skipped = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const engines = fakeBins({ claude: null, codex: null });
  let app = await launch(skipped, engines.env);
  try {
    const page = await app.firstWindow();
    await button(page, "Salta").click();
    await expect(page).toHaveURL(/#\/ask$/);
    expect(await profile(page)).toMatchObject({
      displayName: "",
      crashReports: false,
    });
    await app.close();

    const fresh = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
    app = await launch(fresh, engines.env);
    try {
      const second = await app.firstWindow();
      await second.getByRole("radio", { name: "A scuola" }).click();
      await expect(second.getByRole("radio", { name: "Superiore" })).toBeChecked();
      await expect(second.getByRole("switch")).not.toBeChecked();
      await button(second, "Continua").click();
      await button(second, "Lo faccio dopo").click();
      await expect(
        second.getByRole("heading", { name: "Dove tieni il materiale di studio?" }),
      ).toBeVisible();
      expect(await profile(second)).toMatchObject({
        educationLevel: "upper-secondary",
        crashReports: false,
      });
      // "Later" ends setup on Chiedi with the profile kept.
      await button(second, "Lo faccio dopo").click();
      await expect(second).toHaveURL(/#\/ask$/);
      // Exams are made from Esami now. Below university their goal keeps the scale out of 100.
      await second.evaluate(() => {
        location.hash = "/plans/new";
      });
      const goal = second.getByRole("slider", { name: /^Obiettivo .* su 100$/ });
      await expect(goal).toHaveAttribute("aria-valuemin", "50");
      await expect(goal).toHaveAttribute("aria-valuenow", "75");
    } finally {
      await app.close();
      rmSync(fresh, { recursive: true, force: true });
    }
  } finally {
    rmSync(skipped, { recursive: true, force: true });
    rmSync(engines.bin, { recursive: true, force: true });
  }
});

test("First setup: interests added on the first step show in Settings > Profile and on setup again", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const engines = fakeBins({ claude: null, codex: null });
  const app = await launch(userData, engines.env);
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    // A first setup has no way back: it is not left from the top, only through its own steps.
    await expect(button(page, /^Torna a /)).toHaveCount(0);
    await page.getByLabel("Nome", { exact: true }).fill("Ada");
    // The visible label names the field, optional note included, and focuses it. Enter adds an interest, and so does a
    // comma.
    const interests = page.getByRole("textbox", { name: "Interessi (se vuoi)", exact: true });
    await page.locator("label", { hasText: "Interessi" }).click();
    await expect(interests).toBeFocused();
    await interests.fill("calcio");
    await interests.press("Enter");
    await interests.pressSequentially("chitarra,");
    await expect(button(page, "Togli calcio")).toBeVisible();
    await expect(button(page, "Togli chitarra")).toBeVisible();
    await expect(interests).toHaveValue("");
    await noAxeViolations(page);
    await saveShot(page, "onboarding/1-you-interests.png");
    await button(page, "Continua").click();
    await button(page, "Lo faccio dopo").click();
    await button(page, "Lo faccio dopo").click();
    await expect(page).toHaveURL(/#\/ask$/);
    expect(await profile(page)).toMatchObject({ interests: ["calcio", "chitarra"], interestsOn: true });

    // Opened from the profile menu, as a student does: the router made that entry, so the leave question can hold it.
    await button(page, /^Ada/).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Impostazioni" }));
    await expect(button(page, "Togli calcio")).toBeVisible();
    await expect(button(page, "Togli chitarra")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Usa i miei interessi negli esempi" })).toBeChecked();
    // Setup again opens with them, and one removed there is gone from the profile.
    await button(page, "Rifai la configurazione").click();
    await expect(button(page, "Togli calcio")).toBeVisible();
    await button(page, "Togli calcio").click();
    // Leaving with the change asks first. Stay keeps the page and the change; leaving drops it and saves nothing.
    const leave = page.getByRole("dialog", { name: "Uscire senza salvare?" });
    await button(page, "Torna a Impostazioni").click();
    await expect(leave).toContainText("Le modifiche al profilo andranno perse.");
    await leave.getByRole("button", { name: "Resta qui" }).click();
    await expect(leave).toHaveCount(0);
    await expect(page).toHaveURL(/#\/onboarding\?again=1$/);
    await expect(button(page, "Togli calcio")).toHaveCount(0);
    await button(page, "Torna a Impostazioni").click();
    await clickSettled(page, leave.getByRole("button", { name: "Esci senza salvare" }));
    await expect(page).toHaveURL(/#\/settings$/);
    expect((await profile(page))?.interests).toEqual(["calcio", "chitarra"]);
    await button(page, "Rifai la configurazione").click();
    await button(page, "Togli calcio").click();
    await button(page, "Continua").click();
    await button(page, "Lo faccio dopo").click();
    await button(page, "Lo faccio dopo").click();
    await expect(page).toHaveURL(/#\/settings$/);
    expect((await profile(page))?.interests).toEqual(["chitarra"]);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(engines.bin, { recursive: true, force: true });
  }
});

test("Run setup again: Settings reopens all three steps filled in, without Skip, leaves engines alone and returns to Settings", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const { bin, env } = fakeBins({ claude: true, codex: true });
  const app = await launch(userData, env);
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });

    // First setup: a name, school, a school name, and crash reports turned on.
    await page.getByLabel("Nome", { exact: true }).fill("Ada");
    await page.getByRole("radio", { name: "A scuola" }).click();
    await page.getByLabel(/^Nome della scuola/).fill("Liceo Volta");
    await page
      .getByRole("switch", { name: "Consenti segnalazioni di crash" })
      .click();
    await button(page, "Continua").click();
    await expect(found(page, "Ho trovato Claude e ChatGPT.")).toHaveCount(1, {
      timeout: 30000,
    });
    await page
      .getByRole("region", { name: "Cosa esce da questo computer" })
      .getByRole("button", { name: "Ho capito" })
      .click();
    await advanced(page).click();
    await expect(
      engineRow(page, "ChatGPT").locator(".px-engine-model"),
    ).not.toBeEmpty({ timeout: 30000 });
    await button(page, "Continua").click();
    await button(page, "Lo faccio dopo").click();
    await expect(page).toHaveURL(/#\/ask$/);
    const stored = await profile(page);
    expect(stored).toMatchObject({
      displayName: "Ada",
      school: "Liceo Volta",
      educationLevel: "upper-secondary",
      crashReports: true,
    });
    const featuresBefore = await page.evaluate(() =>
      window.pyxis.invoke("engines.features", {}),
    );
    expect(Object.keys(featuresBefore).length).toBeGreaterThan(0);

    // Settings > Profile offers the rerun.
    await page.evaluate(() => {
      location.hash = "/settings/profile";
    });
    await expect(page.getByLabel("Nome", { exact: true })).toHaveValue("Ada");
    await noAxeViolations(page);
    await button(page, "Rifai la configurazione").click();
    await expect(page).toHaveURL(/#\/onboarding\?again=1$/);

    // The rerun has the three steps and no Skip. Cancel leaves without saving.
    await expect(
      page.getByRole("heading", { name: "Ciao, come ti chiami e cosa studi?" }),
    ).toBeVisible();
    await expect(currentStep(page)).toHaveText("Passo 1 di 3: 1 · Tu");
    await expect(button(page, "Salta")).toHaveCount(0);
    // The page's own way back replaces the foot's Cancel: it names Impostazioni, where the student was.
    await expect(button(page, "Annulla")).toHaveCount(0);
    await expect(button(page, "Indietro")).toHaveCount(0);
    await expect(button(page, "Torna a Impostazioni")).toHaveText("Impostazioni");
    await button(page, "Torna a Impostazioni").click();
    await expect(page).toHaveURL(/#\/settings\/profile$/);
    await button(page, "Rifai la configurazione").click();

    // You: every answer is filled in, crash reports included.
    await expect(page.getByLabel("Nome", { exact: true })).toHaveValue("Ada");
    await expect(page.getByLabel(/^Nome della scuola/)).toHaveValue("Liceo Volta");
    await expect(page.getByRole("radio", { name: "A scuola" })).toBeChecked();
    await expect(page.getByRole("radio", { name: "Superiore" })).toBeChecked();
    await expect(
      page.getByRole("switch", { name: "Consenti segnalazioni di crash" }),
    ).toBeChecked();
    await noAxeViolations(page);
    await saveShot(page, "onboarding/1-you-again.png");
    await page.getByLabel("Nome", { exact: true }).fill("Ada L.");
    await button(page, "Continua").click();

    // The AI: shows what is set up and asks nothing. No launch notice appears.
    await expect(found(page, "Ho trovato Claude e ChatGPT.")).toHaveCount(1, {
      timeout: 30000,
    });
    for (const name of ["Claude", "ChatGPT"])
      await expect(aiState(page, name)).toHaveText("Collegato");
    await advanced(page).click();
    await expect(page.getByRole("radio", { name: /^Automatico/ })).toBeChecked();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await noNavigation(page);
    await noAxeViolations(page);

    // The AI step saves and goes on to the material, which with no folder linked asks how the student keeps it.
    // Later goes back to Settings > Profile with the profile saved.
    await button(page, "Continua").click();
    await expect(currentStep(page)).toHaveText("Passo 3 di 3: 3 · Il materiale");
    await expect(
      page.getByRole("heading", { name: "Dove tieni il materiale di studio?" }),
    ).toBeVisible();
    await button(page, "Lo faccio dopo").click();
    await expect(page).toHaveURL(/#\/settings\/profile$/);
    await expect(page.getByLabel("Nome", { exact: true })).toHaveValue(
      "Ada L.",
    );
    await expect(page.getByLabel("Scuola", { exact: true })).toHaveValue(
      "Liceo Volta",
    );
    expect(await profile(page)).toEqual({
      ...stored,
      displayName: "Ada L.",
    });
    // The engines the student already had are untouched.
    expect(
      await page.evaluate(() => window.pyxis.invoke("engines.features", {})),
    ).toEqual(featuresBefore);

    // The scale: Superiore shows out of 100. A pick holds until the study level changes, which brings that level's scale back.
    const scale = page.getByRole("radiogroup", { name: "Voti" });
    const picked = (name: string) => scale.getByRole("radio", { name, exact: true });
    await expect(picked("Su 100")).toHaveAttribute("aria-checked", "true");
    await picked("Su 30").click();
    await expect(picked("Su 30")).toHaveAttribute("aria-checked", "true");
    await expect.poll(async () => (await profile(page))?.gradeScale).toBe(30);
    const level = page.getByRole("combobox", { name: "Livello di studio" });
    await expect(level).toHaveValue("upper-secondary");
    await level.selectOption({ label: "Tecnico" });
    await expect(picked("Su 100")).toHaveAttribute("aria-checked", "true");
    await expect.poll(async () => (await profile(page))?.gradeScale).toBeNull();
    await expect.poll(async () => (await profile(page))?.educationLevel).toBe("technical");
    await expect(
      page.getByText(
        "Per voti, obiettivi e preparazione in tutta l'app. Se cambi livello, torna a quella del livello.",
        { exact: true },
      ),
    ).toBeVisible();
    await noAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

const notice = (page: Page) =>
  page.getByRole("dialog", { name: "Cosa esce da questo computer" });

test("Engine notice: a profile with unacknowledged engines sees it once at launch, never during a chat", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-"));
  const { bin, env } = fakeBins({ claude: true, codex: true });
  const reply = { PYXIS_E2E_REPLY: "Ecco la risposta [P1]." };
  let app = await launch(userData, { ...env, ...reply });
  try {
    let page = await app.firstWindow();
    // Skipping setup still shows the notice once on arrival: no task could use these engines without it.
    await button(page, "Salta").click();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(notice(page)).toBeVisible({ timeout: 30000 });
    await clickSettled(page, notice(page).getByRole("button", { name: "Non ora" }));
    await expect(notice(page)).toHaveCount(0);
    await app.close();

    // A launch with a profile (as after an upgrade from 0.2.0): one combined notice for both engines.
    app = await launch(userData, { ...env, ...reply });
    page = await app.firstWindow();
    await expect(notice(page)).toBeVisible({ timeout: 30000 });
    await expect(notice(page).getByText("Claude li invia ad Anthropic.")).toBeVisible();
    await expect(notice(page).getByText("ChatGPT li invia ad OpenAI.")).toBeVisible();
    await expect(notice(page).getByText("Pyxis non invia niente finché non confermi.")).toBeVisible();
    await noAxeViolations(page);
    await notice(page).getByRole("button", { name: "Non ora" }).click();
    await expect(notice(page)).toHaveCount(0);

    // With the notice declined, a chat runs without any dialog appearing.
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Che cos'è la velocità?");
    await box.press("Enter");
    await expect(page.getByText("Ecco la risposta")).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Settings asks for it where the engines are enabled.
    await page.evaluate(() => {
      location.hash = "/settings/engines";
    });
    await expect(notice(page)).toBeVisible({ timeout: 30000 });
    await clickSettled(page, notice(page).getByRole("button", { name: "Ho capito" }));
    await expect(notice(page)).toHaveCount(0);
    expect(
      (await page.evaluate(() => window.pyxis.invoke("engines.overview", {})))
        .filter((row) => row.id === "claude" || row.id === "codex")
        .map((row) => row.acknowledged),
    ).toEqual([true, true]);
    await app.close();

    // Acknowledged once, never asked again.
    app = await launch(userData, { ...env, ...reply });
    page = await app.firstWindow();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/^(Buongiorno|Buon pomeriggio|Buonasera)/);
    // The notice would open once the engine check ends. A notice that never opens has no signal, so this is a fixed wait.
    await page.waitForTimeout(2000);
    await expect(notice(page)).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: a new profile starts in the computer's language, and a choice in Settings outlasts it", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-lang-"));
  try {
    // French comes first but Pyxis has no French copy, so the next language it speaks wins.
    let app = await launch(userData, {
      PYXIS_E2E_SYSTEM_LANGUAGES: "fr-FR,en-GB,it-IT",
    });
    let page = await app.firstWindow();
    await expect(button(page, "Skip")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("en");
    await button(page, "Skip").click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => {
      location.hash = "/settings/language";
    });
    await page.getByRole("radio", { name: "Italiano", exact: true }).check();
    await expect(page.locator("html")).toHaveAttribute("lang", "it");
    await app.close();

    app = await launch(userData, { PYXIS_E2E_SYSTEM_LANGUAGES: "en-US" });
    page = await app.firstWindow();
    await expect(page).toHaveURL(/#\/ask$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "it");
    await app.close();
  } finally {
    removeTestFolder(userData);
  }
});

test("First setup: the list of tools and what leaves this computer keep the same edges, and no row spills, at every width", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-edges-"));
  const { bin, env } = fakeBins({ claude: true, codex: false });
  const app = await launch(userData, env);
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await button(page, "Continua").click();
    await expect(aiState(page, "Claude")).toHaveText("Collegato", { timeout: 30000 });
    const scales = new Map<string, number>();
    for (const textSize of ["md", "lg"] as const)
      for (const width of [1440, 1280, 1100, 960, 800, 640]) {
        // The size goes on the root as the app's own effect puts it, which is what the styles read.
        await page.evaluate((size) => {
          document.documentElement.dataset.text = size;
        }, textSize);
        const scale = () =>
          page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--text-scale")) || 1);
        await expect.poll(scale).toBe(textSize === "lg" ? 1.12 : 1);
        scales.set(textSize, await scale());
        await page.setViewportSize({ width, height: 900 });
        const at = `${textSize}, ${width} px`;
        const edges = await page.evaluate(() => {
          const box = (selector: string) => {
            const { left, right } = document.querySelector(selector)!.getBoundingClientRect();
            return [Math.round(left), Math.round(right)];
          };
          const list = document.querySelector(".px-ai-list")!.getBoundingClientRect();
          return {
            list: box(".px-ai-list"),
            panel: box(".engine-notice"),
            spills: [...document.querySelectorAll(".px-ai-list *")].filter(
              (node) => node.getBoundingClientRect().right > list.right + 0.5,
            ).length,
            sideways: document.documentElement.scrollWidth > window.innerWidth,
          };
        });
        expect(edges.panel, at).toEqual(edges.list);
        expect(edges.spills, at).toBe(0);
        expect(edges.sideways, at).toBe(false);
        // The column stands in the middle of the window, with the Mac's own rules for the top strip too.
        for (const platform of ["linux", "darwin"]) {
          const [left, right] = await page.evaluate((value) => {
            document.documentElement.dataset.platform = value;
            const column = document.querySelector(".px-onboarding")!.getBoundingClientRect();
            return [column.left, document.documentElement.clientWidth - column.right];
          }, platform);
          expect(Math.abs(left! - right!), `${at}, ${platform}: ${left} px left, ${right} px right`).toBeLessThanOrEqual(1);
        }
      }
    expect(scales.get("lg")!).toBeGreaterThan(scales.get("md")!);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});

test("First setup: when all three tools are connected, the AI step does not ask to connect another", async () => {
  test.skip(process.platform === "win32", "stand-in CLIs are shell scripts");
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-onb-all3-"));
  const { bin, env } = fakeBins({ claude: true, codex: true });
  const agy = join(bin, "agy");
  writeFileSync(
    agy,
    `#!/bin/sh
case "$1" in
  --version) echo "1.5.13";;
  models) printf 'gemini-3.8-flash\\tGemini 3.8 Flash\\n';;
  *) exit 1;;
esac
`,
  );
  chmodSync(agy, 0o755);
  const app = await launch(userData, { ...env, CLI_FUNNEL_AGY_BIN: agy, GEMINI_API_KEY: "test-key" });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 832 });
    await button(page, "Continua").click();
    await expect(aiState(page, "Claude")).toHaveText("Collegato", { timeout: 30000 });
    await expect(aiState(page, "ChatGPT")).toHaveText("Collegato");
    await expect(aiState(page, "Gemini")).toHaveText("Collegato");
    await expect(page.getByRole("heading", { name: "Claude, ChatGPT e Gemini sono pronti" })).toBeVisible();
    await expect(page.locator(".px-onboarding-title .body")).toHaveCount(0);
    await expect(page.getByText("collega anche un'altra AI", { exact: false })).toHaveCount(0);
    await bothThemes(page, "2-ai-all-connected");
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(bin, { recursive: true, force: true });
  }
});
