import { describe, expect, it, vi } from "vitest";
import { ImportGuard, leaveImportDialog } from "./leave-import";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("closing while files are being added", () => {
  it("lets a close through when nothing is being added", () => {
    const ask = vi.fn();
    const guard = new ImportGuard(ask);
    expect(guard.holds(() => undefined)).toBe(false);
    guard.set(2);
    guard.set(0);
    expect(guard.holds(() => undefined)).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it("keeps the app open when the student keeps adding, and asks again the next time", async () => {
    const ask = vi.fn(async () => false);
    const guard = new ImportGuard(ask);
    const leave = vi.fn();
    guard.set(3);
    expect(guard.holds(leave)).toBe(true);
    // A second Cmd+Q while the question is open does not open another.
    expect(guard.holds(leave)).toBe(true);
    await settle();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(3, expect.any(AbortSignal));
    expect(leave).not.toHaveBeenCalled();
    expect(guard.holds(leave)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("closes once the student chooses to, and guards the next window again", async () => {
    const guard = new ImportGuard(async () => true);
    const leave = vi.fn(() => expect(guard.holds(leave)).toBe(false));
    guard.set(1);
    expect(guard.holds(leave)).toBe(true);
    await settle();
    expect(leave).toHaveBeenCalledTimes(1);
    guard.reset();
    guard.set(1);
    expect(guard.holds(() => undefined)).toBe(true);
  });

  it("closes when the question cannot be shown, so the app can always be quit", async () => {
    const guard = new ImportGuard(() => Promise.reject(new Error("no window")));
    const leave = vi.fn();
    guard.set(1);
    guard.holds(leave);
    await settle();
    expect(leave).toHaveBeenCalledTimes(1);
  });

  /** A question that stays open until it is taken down or answered, as the system's dialog does. */
  function openQuestions() {
    const asked: number[] = [];
    let answer!: (anyway: boolean) => void;
    const ask = (left: number, signal: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        asked.push(left);
        answer = resolve;
        signal.addEventListener("abort", () => resolve(false));
      });
    return { asked, ask, answer: (anyway: boolean) => answer(anyway) };
  }

  it("keeps the one question on screen while the number falls, so the focus stays where it was", async () => {
    vi.useFakeTimers();
    try {
      const question = openQuestions();
      const guard = new ImportGuard(question.ask);
      const leave = vi.fn();
      guard.set(10);
      guard.holds(leave);
      for (const left of [9, 8, 5, 2, 1]) {
        guard.set(left);
        await vi.advanceTimersByTimeAsync(5000);
      }
      expect(question.asked).toEqual([10]);
      expect(leave).not.toHaveBeenCalled();
      question.answer(false);
      await vi.advanceTimersByTimeAsync(0);
      // "Keep adding": nothing closes by itself when the last file gets in, and the next close asks with the number then.
      guard.set(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(leave).not.toHaveBeenCalled();
      guard.set(4);
      guard.holds(leave);
      expect(question.asked).toEqual([10, 4]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the question down and closes once nothing is left, since the student asked to close", async () => {
    const question = openQuestions();
    const guard = new ImportGuard(question.ask);
    const leave = vi.fn();
    guard.set(2);
    guard.holds(leave);
    guard.set(0);
    await settle();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(question.asked).toEqual([2]);
  });

  it("does not close by itself when the page that was adding is gone", async () => {
    const question = openQuestions();
    const guard = new ImportGuard(question.ask);
    const leave = vi.fn();
    guard.set(2);
    guard.holds(leave);
    guard.reset();
    await settle();
    expect(leave).not.toHaveBeenCalled();
  });

  it("does not close either when the number had changed before the page went, and asks anew for the next page", async () => {
    vi.useFakeTimers();
    try {
      const question = openQuestions();
      const guard = new ImportGuard(question.ask);
      const leave = vi.fn();
      guard.set(2);
      guard.holds(leave);
      guard.set(1);
      guard.reset();
      await vi.advanceTimersByTimeAsync(5000);
      expect(leave).not.toHaveBeenCalled();
      guard.set(3);
      expect(guard.holds(leave)).toBe(true);
      expect(question.asked).toEqual([2, 3]);
      question.answer(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(leave).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts the sources left, in both languages, with keeping on as the default", () => {
    expect(leaveImportDialog("it", 1).message).toBe("Pyxis sta ancora aggiungendo una fonte");
    expect(leaveImportDialog("it", 3).message).toBe("Pyxis sta ancora aggiungendo 3 fonti");
    expect(leaveImportDialog("en", 3).buttons[0]).toBe("Keep adding");
    expect(leaveImportDialog("en", 3)).toMatchObject({ defaultId: 0, cancelId: 0 });
  });
});
