import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDatabase } from "../db/connection";
import { getFunnel } from "./funnel";
import { engineHandlers } from "./handlers";
vi.mock("./funnel", async (original) => ({
  ...(await original<typeof import("./funnel")>()),
  getFunnel: vi.fn(),
}));

it.skipIf(process.platform === "win32")("reads the tools again after an install, not from a scan that began before it ended", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pyxis-overview-scan-"));
  const db = openDatabase(":memory:");
  try {
    const installer = join(dir, "install.sh");
    writeFileSync(installer, "exit 0\n");
    const provider = { capabilities: { access: ["none"], effort: true, fast: false } };
    const answers: Array<(installed: boolean) => void> = [];
    vi.mocked(getFunnel).mockReturnValue({
      providers: { claude: provider },
      overview: () =>
        new Promise((resolve) => {
          answers.push((installed) =>
            resolve([
              { id: "claude", displayName: "Claude Code", installation: { installed }, auth: { loggedIn: false }, capabilities: provider.capabilities },
            ]),
          );
        }),
      models: async () => [],
    } as unknown as ReturnType<typeof getFunnel>);
    const handlers = engineHandlers(db, () => undefined, { installerFixture: installer });

    const before = handlers.overview();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await handlers.install({ provider: "claude" });
    const after = handlers.overview();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    // The scan in progress is still shared by whoever asks meanwhile, also once the older one ends.
    answers[0]!(false);
    expect((await before)[0]!.installed).toBe(false);
    const meanwhile = handlers.overview();
    answers[1]!(true);
    expect((await after)[0]!.installed).toBe(true);
    expect((await meanwhile)[0]!.installed).toBe(true);
    expect(answers).toHaveLength(2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
