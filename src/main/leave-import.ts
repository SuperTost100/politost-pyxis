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
 * `ask` shows the question and resolves true for "close anyway".
 */
export class ImportGuard {
  private left = 0;
  private asking = false;
  private leaving = false;

  constructor(private readonly ask: (left: number) => Promise<boolean>) {}

  /** How many files the page still has to add. */
  set(left: number): void {
    this.left = left;
  }

  /** The page is gone (closed, reloaded or crashed), and what it was adding with it. */
  reset(): void {
    this.left = 0;
    this.leaving = false;
  }

  /** Whether the close must wait. When the student chooses to close anyway, `leave` closes again and is let through. */
  holds(leave: () => void): boolean {
    if (this.left === 0 || this.leaving) return false;
    if (!this.asking) {
      this.asking = true;
      void this.ask(this.left)
        .catch(() => true)
        .then((anyway) => {
          this.asking = false;
          if (!anyway) return;
          this.leaving = true;
          leave();
        });
    }
    return true;
  }
}
