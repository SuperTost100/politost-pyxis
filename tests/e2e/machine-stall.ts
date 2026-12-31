import type { Page } from "@playwright/test";

/** A frame later than this, with the page idle, is a stall. An ordinary frame on a slow runner is well below it. */
const STALL_MS = 500;

/**
 * Tells how long the machine kept the page from running, so a time limit can stay strict for the app itself. Four times
 * a second it asks the page for its next animation frame. A frame that comes late while the page's main thread used no
 * processor time was held up by the machine: a hosted Mac stops for seconds now and then. A page that is busy uses that
 * time, and one that waits for something of its own keeps drawing, so neither counts.
 */
export async function watchStalls(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  const used = async () => ((await cdp.send("Performance.getMetrics")).metrics.find((metric) => metric.name === "TaskDuration")?.value ?? 0) * 1000;
  let lost = 0;
  let since = performance.now();
  let stopped = false;
  const look = async () => {
    const start = performance.now();
    const before = await used();
    await cdp.send("Runtime.evaluate", { expression: "new Promise((done) => requestAnimationFrame(() => done(0)))", awaitPromise: true });
    const late = performance.now() - start - ((await used()) - before);
    // A look already under way at a `reset` counts for what came after it at most.
    const counted = Math.min(late, performance.now() - since);
    if (counted > STALL_MS) lost += counted;
  };
  // A look that a page load cuts off says nothing.
  let looking = Promise.resolve();
  const loop = (async () => {
    while (!stopped) {
      looking = look().catch(() => undefined);
      await looking;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  })();
  return {
    /** Starts counting from here. */
    reset: () => {
      lost = 0;
      since = performance.now();
    },
    /** The milliseconds lost since `reset`, with the stall going on now. A page that never draws again counts for none. */
    lost: async () => {
      await Promise.race([looking, new Promise((resolve) => setTimeout(resolve, 30_000))]);
      return Math.round(lost);
    },
    stop: async () => {
      stopped = true;
      await cdp.detach().catch(() => undefined);
      await loop;
    },
  };
}
