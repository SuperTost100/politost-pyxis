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

/** How long an open question keeps its number before it is asked again with the new one. */
const ASK_AGAIN_MS = 1_500;

/**
 * Holds a close or a quit while files are being added. The page adds them one by one, so those still waiting go with it.
 * `ask` shows the question and resolves true for "close anyway"; `signal` takes the question down.
 */
export class ImportGuard {
  private left = 0;
  private leaving = false;
  /** The question on screen: the number it shows, and what takes it down. */
  private open: { left: number; box: AbortController } | null = null;
  private again: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ask: (left: number, signal: AbortSignal) => Promise<boolean>) {}

  /** How many files the page still has to add. An open question follows it, and with none left it goes. */
  set(left: number): void {
    this.left = left;
    if (!this.open) return;
    if (left === 0) this.open.box.abort();
    // The system's dialog can't change its text, so it is taken down and asked again, but not at every file.
    else
      this.again ??= setTimeout(() => {
        this.again = undefined;
        if (this.open && this.open.left !== this.left) this.open.box.abort();
      }, ASK_AGAIN_MS);
  }

  /** The page is gone (closed, reloaded or crashed), and what it was adding with it: an open question has no more point. */
  reset(): void {
    this.left = 0;
    this.leaving = false;
    clearTimeout(this.again);
    this.again = undefined;
    const open = this.open;
    this.open = null;
    open?.box.abort();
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
      this.open = { left: this.left, box };
      const anyway = await this.ask(this.left, box.signal).catch(() => true);
      // The page it was about is gone.
      if (this.open?.box !== box) return;
      clearTimeout(this.again);
      this.again = undefined;
      // Taken down by `set`: asked again with the number there is now, or gone with the last file, and the student had
      // asked to close.
      if (box.signal.aborted && this.left > 0) continue;
      this.open = null;
      if (!anyway && !box.signal.aborted) return;
      this.leaving = true;
      return leave();
    }
  }
}
