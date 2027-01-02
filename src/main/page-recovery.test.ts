import { describe, expect, it, vi } from "vitest";
import { pageGoneDialog, PageRecovery } from "./page-recovery";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function window(answer: () => Promise<boolean> = async () => true) {
  let now = 1_000_000;
  const calls = { reload: vi.fn(), ask: vi.fn(answer), quit: vi.fn() };
  const recovery = new PageRecovery(calls, () => now);
  return { ...calls, recovery, later: (ms: number) => void (now += ms) };
}

describe("when the window's process dies", () => {
  it("loads the page again by itself, and again after a minute", () => {
    const { recovery, reload, ask, later } = window();
    recovery.gone("crashed");
    later(60_000);
    recovery.gone("oom");
    expect(reload).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks when it dies again within a minute, and reloads on the student's word only", async () => {
    let answer!: (reload: boolean) => void;
    const { recovery, reload, ask, quit, later } = window(() => new Promise((resolve) => (answer = resolve)));
    recovery.gone("crashed");
    later(59_999);
    recovery.gone("killed");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    // One question at a time.
    recovery.gone("crashed");
    expect(ask).toHaveBeenCalledTimes(1);
    answer(true);
    await settle();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(quit).not.toHaveBeenCalled();
  });

  it("never loops: a page that dies after each reload asks each time, however long the question stayed open", async () => {
    const { recovery, reload, ask, later } = window();
    recovery.gone("crashed");
    for (let i = 0; i < 3; i++) {
      later(1_000);
      recovery.gone("crashed");
      later(600_000);
      await settle();
      expect(ask).toHaveBeenCalledTimes(i + 1);
      expect(reload).toHaveBeenCalledTimes(i + 2);
    }
  });

  it("quits when the student says so", async () => {
    const { recovery, reload, quit } = window(async () => false);
    recovery.gone("crashed");
    recovery.gone("crashed");
    await settle();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does nothing more when the question cannot be shown", async () => {
    const { recovery, reload, quit } = window(() => Promise.reject(new Error("no window")));
    recovery.gone("crashed");
    recovery.gone("crashed");
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  });

  it("leaves a process that ended cleanly alone", () => {
    const { recovery, reload } = window();
    recovery.gone("clean-exit");
    expect(reload).not.toHaveBeenCalled();
  });

  it("asks in both languages, with reloading as what Enter and Escape do", () => {
    expect(pageGoneDialog("it").buttons).toEqual(["Ricarica", "Esci"]);
    expect(pageGoneDialog("en").buttons).toEqual(["Reload", "Quit"]);
    expect(pageGoneDialog("en")).toMatchObject({ defaultId: 0, cancelId: 0 });
  });
});
