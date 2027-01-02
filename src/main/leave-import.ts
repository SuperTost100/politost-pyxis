import type { MenuLanguage } from "../shared/menu";

/** What the window asks before Pyxis closes with files still to add. "Keep adding" is what Enter and Escape do. */
export function leaveImportDialog(language: MenuLanguage, left: number) {
  const italian = language === "it";
  const many = left > 1;
  return {
    type: "question" as const,
    title: "PoliTost Pyxis",
    message: italian
      ? many
        ? `Pyxis sta ancora aggiungendo ${left} fonti`
        : "Pyxis sta ancora aggiungendo una fonte"
      : many
        ? `Pyxis is still adding ${left} sources`
        : "Pyxis is still adding a source",
    detail: italian
      ? many
        ? "Se chiudi adesso, le fonti che mancano non entrano nella Libreria. Potrai aggiungerle di nuovo quando riapri Pyxis."
        : "Se chiudi adesso, la fonte non entra nella Libreria. Potrai aggiungerla di nuovo quando riapri Pyxis."
      : many
        ? "If you close now, the ones left don't get into the Library. You can add them again when you reopen Pyxis."
        : "If you close now, it doesn't get into the Library. You can add it again when you reopen Pyxis.",
    buttons: italian ? ["Continua ad aggiungere", "Chiudi lo stesso"] : ["Keep adding", "Close anyway"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/**
 * Holds a close or a quit while files are being added. The page adds them one by one, so those still waiting go with it.
 * `ask` shows the question and resolves true for "close anyway"; `signal` takes the question down.
 *
 * The system draws the question, and its text cannot change while it is open. So one question stays, with the number there
 * was when the student asked to close: asking again with the new one takes the keyboard back to "Keep adding" each time.
 */
export class ImportGuard {
  private left = 0;
  private leaving = false;
  /** What takes the question on screen down. */
  private open: AbortController | null = null;

  constructor(private readonly ask: (left: number, signal: AbortSignal) => Promise<boolean>) {}

  /** How many files the page still has to add. With none left an open question goes. */
  set(left: number): void {
    this.left = left;
    if (left === 0) this.open?.abort();
  }

  /** The page is gone (closed, reloaded or crashed), and what it was adding with it: an open question has no more point. */
  reset(): void {
    this.left = 0;
    this.leaving = false;
    const open = this.open;
    this.open = null;
    open?.abort();
  }

  /**
   * Whether the close must wait. When the student chooses to close anyway, or the last file gets in while the question is
   * open, `leave` closes again and is let through.
   */
  holds(leave: () => void): boolean {
    if (this.left === 0 || this.leaving) return false;
    if (!this.open) void this.question(leave);
    return true;
  }

  private async question(leave: () => void): Promise<void> {
    for (;;) {
      const box = new AbortController();
      this.open = box;
      const anyway = await this.ask(this.left, box.signal).catch(() => true);
      // The page it was about is gone.
      if (this.open !== box) return;
      // Taken down because nothing was left, and files began again before it had gone: they are asked about.
      if (box.signal.aborted && this.left > 0) continue;
      this.open = null;
      if (!anyway && !box.signal.aborted) return;
      this.leaving = true;
      return leave();
    }
  }
}
