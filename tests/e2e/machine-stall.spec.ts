import { expect, test } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { watchStalls } from "./machine-stall";

test("A stall of the machine is told from a page that is busy or waits, which stays the app's own", async () => {
  test.skip(process.platform === "win32", "Windows has no signal that stops a process and lets it go on");
  const userData = mkdtempSync(join(tmpdir(), "pyxis-stall-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Salta" })).toBeVisible({ timeout: 90_000 });
    const stalls = await watchStalls(page);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const lostIn = async (work: () => Promise<unknown>) => {
      stalls.reset();
      await work();
      return stalls.lost();
    };
    const busy = () =>
      page.evaluate(() => {
        const until = performance.now() + 3_000;
        while (performance.now() < until) {
          // Busy on purpose.
        }
      });
    const renderer = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getOSProcessId());
    const stopped = async () => {
      process.kill(renderer, "SIGSTOP");
      try {
        await wait(3_000);
      } finally {
        process.kill(renderer, "SIGCONT");
      }
    };
    // The real machine can stall too while this runs, so the two are compared rather than held to an exact figure.
    const own = Math.min(await lostIn(busy), await lostIn(busy));
    const idle = Math.min(await lostIn(() => wait(1_500)), await lostIn(() => wait(1_500)));
    expect(await lostIn(stopped)).toBeGreaterThan(2_000);
    // A stall that ends just after a reset belongs to what came before it.
    const before = async () => {
      const stall = stopped();
      await wait(2_600);
      return lostIn(() => stall);
    };
    expect(Math.min(await before(), await before())).toBeLessThan(1_500);
    expect(own).toBeLessThan(1_500);
    expect(idle).toBeLessThan(1_000);
    await stalls.stop();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
