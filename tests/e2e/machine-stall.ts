import type { Page } from "@playwright/test";

/** A frame later than this, with the page idle, is a stall. An ordinary frame on a slow runner is well below it. */
const STALL_MS = 500;
/** Between two looks at the page. */
const PAUSE_MS = 250;

/** How long the operation that failed had waited, as Playwright writes it in its error, or null when it ran out of no time. */
export function timeLimitOf(error: unknown): number | null {
  const [, ms] = /(?:timeout|timed out)[:\s]+(\d+)\s*ms/i.exec(String(error)) ?? [];
  return ms ? Number(ms) : null;
}

/**
 * Tells how long the machine kept the page from running, so a time limit can stay strict for the app itself. Four times
 * a second it asks the page for its next animation frame. A frame that comes late while the page's main thread used no
 * processor time was held up by the machine: a hosted Mac stops for seconds now and then. A page that is busy uses that
 * time, and one that waits for something of its own keeps drawing, so neither counts.
 */
export async function watchStalls(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  /** The page's clock and the processor time it has used, both read by the page at the same moment, however late it answers. */
  const measure = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const read = (name: string) => (metrics.find((metric) => metric.name === name)?.value ?? 0) * 1000;
    return { at: read("Timestamp"), used: read("TaskDuration") };
  };
  // Each look that lost time: when it began and ended, and how much of that the page was kept from running.
  let stalls: Array<{ from: number; to: number; late: number }> = [];
  let last: Awaited<ReturnType<typeof measure>> | null = null;
  let turn = 0;
  let stopped = false;
  const look = async () => {
    const mine = turn;
    await cdp.send("Runtime.evaluate", { expression: "new Promise((done) => requestAnimationFrame(() => done(0)))", awaitPromise: true });
    const now = await measure();
    // Nobody can tell which side of a `reset` a look across it lost its time on.
    if (mine !== turn) return;
    const took = last ? now.at - last.at : 0;
    const late = last ? took - (now.used - last.used) - PAUSE_MS : 0;
    last = now;
    const to = performance.now();
    if (late > STALL_MS) stalls.push({ from: to - took, to, late });
  };
  // A look that a page load cuts off says nothing.
  const cutOff = () => {
    last = null;
  };
  const within = (ms: number, work: Promise<unknown>) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, ms))]);
  let looking = Promise.resolve();
  const loop = (async () => {
    while (!stopped) {
      looking = look().catch(cutOff);
      await looking;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  })();
  return {
    /** Starts counting from here, once the page answers. */
    reset: async () => {
      const mine = ++turn;
      stalls = [];
      last = null;
      const start = measure().then((now) => {
        if (mine === turn) last = now;
      }, cutOff);
      await within(5_000, start);
    },
    /**
     * The milliseconds lost since `reset`, with the stall going on now, or only the ones of the last `limit` milliseconds:
     * a stall before a click began is no reason for the click to be late. When in a look the page stood still is not
     * known, so all of it counts as far as the look is in those milliseconds. A page that never draws again counts for none.
     */
    lost: async (limit = Infinity) => {
      const until = performance.now();
      // The look under way may be from before the `reset`, so one more is made after it.
      await within(30_000, looking.then(look).catch(cutOff));
      return Math.round(stalls.reduce((sum, stall) => sum + Math.max(0, Math.min(limit, stall.late, stall.to - until + limit, until - stall.from)), 0));
    },
    stop: async () => {
      stopped = true;
      await cdp.detach().catch(() => undefined);
      await loop;
    },
  };
}
