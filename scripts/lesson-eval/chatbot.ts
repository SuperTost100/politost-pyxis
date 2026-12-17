// Writes the "plain chatbot" arm: what a student gets by pasting the chapter into a general assistant and asking to be
// taught it. One call per material, no system prompt, no tools.
// Usage: tsx scripts/lesson-eval/chatbot.ts <arm> <spec> <material>...
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { QuotaStop, S, call } from "./call";
import { humanReader } from "./eval";
import { countWords } from "./lib";

const [arm, spec, ...materials] = process.argv.slice(2);
if (!arm || !spec || materials.length === 0)
  throw new Error("usage: chatbot.ts <arm> <spec> <material>...");

// Codex puts the user's own `~/.codex/AGENTS.md` into every session, even with no tools and no project, and a student's
// assistant has no such file. It runs here from a home that holds only a link to the signed-in account.
const codexHome = spec.startsWith("codex:")
  ? join(S, "eval", ".codex-home")
  : null;
if (codexHome) {
  mkdirSync(codexHome, { recursive: true });
  const auth = join(codexHome, "auth.json");
  rmSync(auth, { force: true });
  symlinkSync(join(homedir(), ".codex", "auth.json"), auth);
  process.env["CODEX_HOME"] = codexHome;
}

try {
  for (const material of materials) {
    const folder = join(S, "arms", arm, material);
    const reader = join(folder, "reader.md");
    if (existsSync(reader)) {
      console.log(
        material,
        "exists,",
        countWords(readFileSync(reader, "utf8")),
        "words",
      );
      continue;
    }
    const meta = JSON.parse(
      readFileSync(join(S, "materials", material, "meta.json"), "utf8"),
    ) as { language: string };
    // As a student would paste it: without the passage labels a Pyxis export puts in its headings.
    const source = humanReader(
      readFileSync(join(S, "materials", material, "source.md"), "utf8"),
    ).trim();
    const ask =
      meta.language === "it"
        ? "Ho l'esame su questo capitolo la settimana prossima e non l'ho mai studiato. Insegnamelo in modo che lo capisca bene e sappia fare gli esercizi."
        : "I have an exam on this chapter next week and I have never studied it. Teach it to me so that I understand it well and can do the exercises.";
    const result = await call({
      spec,
      system: "",
      prompt: `${ask}\n\n<chapter>\n${source}\n</chapter>`,
      seed: 1,
      label: `chatbot:${material}:${arm}`,
    });
    const finish = result.meta["finishReason"];
    if (!result.text.trim() || finish === "length" || finish === "error") {
      console.error(
        `${material}: the answer is empty or cut short (${String(finish)}), not written`,
      );
      process.exitCode = 1;
      continue;
    }
    mkdirSync(folder, { recursive: true });
    writeFileSync(reader, `${result.text.trim()}\n`);
    console.log(material, countWords(result.text), "words");
  }
} catch (err) {
  if (!(err instanceof QuotaStop)) throw err;
  console.error(`STOPPED: ${err.message}`);
  process.exitCode = 3;
} finally {
  // The engine layer keeps CLI processes for reuse; end them so the command exits.
  const { closeFunnel } = await import("../../src/core/engine/funnel");
  closeFunnel();
  // Removes the link, not the sign-in file it points at.
  if (codexHome)
    rmSync(codexHome, { recursive: true, force: true, maxRetries: 5 });
}
