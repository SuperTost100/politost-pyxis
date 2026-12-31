import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { timeLimitOf, watchStalls } from "./machine-stall";

test("A time limit is read from the errors that say one", () => {
  expect(timeLimitOf(new Error("locator.click: Timeout 7000ms exceeded."))).toBe(7000);
  expect(timeLimitOf(new Error("expect(locator).toBeVisible() failed\n\nTimeout: 15000ms"))).toBe(15_000);
  expect(timeLimitOf(new Error("Timed out 5000ms waiting for expect(locator).toBeVisible()"))).toBe(5000);
  expect(timeLimitOf(new Error("expect(received).toBe(expected)"))).toBeNull();
});

test("A stall right after a reset counts also when a look from before the reset is still waiting", async () => {
  let at = 0;
  let stands = true;
  const held: Array<() => void> = [];
  const cdp = {
    send: async (method: string) => {
      if (method === "Runtime.evaluate" && stands) await new Promise<void>((go) => held.push(go));
      return { metrics: [{ name: "Timestamp", value: at / 1000 }, { name: "TaskDuration", value: 0 }] };
    },
    detach: async () => undefined,
  };
  const watch = await watchStalls({ context: () => ({ newCDPSession: async () => cdp }) } as unknown as Page);
  await watch.reset();
  at = 4_000;
  const lost = watch.lost();
  stands = false;
  for (const go of held) go();
  expect(await lost).toBeGreaterThan(3_000);
  await watch.stop();
});

test("A stall of the machine is told from a page that is busy or waits, which stays the app's own", async () => {
  test.skip(process.platform === "win32", "Windows has no signal that stops a process and lets it go on");
  // The measures take about 35 seconds, after a start that can be slow.
  test.setTimeout(150_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-stall-"));
  const app = await launchPyxis({ userData });
  let stalls: Awaited<ReturnType<typeof watchStalls>> | undefined;
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole("button", { name: "Salta" })).toBeVisible({ timeout: 90_000 });
    const watch = (stalls = await watchStalls(page));
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const lostIn = async (work: () => Promise<unknown>) => {
      await watch.reset();
      await work();
      return watch.lost();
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
    // What was over before the last second is not why that second was too short.
    expect(await watch.lost(60_000)).toBeGreaterThan(2_000);
    await wait(1_500);
    expect(await watch.lost(1_000)).toBeLessThan(700);
    // Work the page does right after the stall, before it can answer, doesn't move the stall past the moment it was asked about.
    await watch.reset();
    const stall = stopped();
    const work = wait(200).then(busy);
    await wait(2_900);
    expect(await watch.lost(7_000)).toBeGreaterThan(2_000);
    await Promise.all([stall, work]);
    // A stall that ends just after a reset belongs to what came before it, also when the page is busy right after.
    const before = async () => {
      const stall = stopped();
      await wait(2_600);
      return lostIn(async () => {
        await stall;
        await busy();
      });
    };
    expect(Math.min(await before(), await before())).toBeLessThan(1_000);
    expect(own).toBeLessThan(1_500);
    expect(idle).toBeLessThan(1_000);
  } finally {
    await stalls?.stop();
    await app.close();
    removeTestFolder(userData);
  }
});
