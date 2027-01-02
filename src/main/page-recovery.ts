import type { MenuLanguage } from "../shared/menu";

/** A page that dies again this soon after it was loaded again is not loaded once more without asking. */
const AGAIN_MS = 60_000;

/** What the window asks when its page has died twice in a row. "Reload" is what Enter and Escape do. */
export function pageGoneDialog(language: MenuLanguage) {
  const italian = language === "it";
  return {
    type: "error" as const,
    title: "PoliTost Pyxis",
    message: italian ? "La finestra di Pyxis ha smesso di nuovo di funzionare" : "The Pyxis window stopped working again",
    detail: italian
      ? "È successo due volte in meno di un minuto. Ricarica la finestra, oppure esci e riapri Pyxis."
      : "It happened twice in less than a minute. Reload the window, or quit and open Pyxis again.",
    buttons: italian ? ["Ricarica", "Esci"] : ["Reload", "Quit"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/**
 * Brings the window back when its page's process dies, which leaves it blank. The first time it loads the page again by
 * itself; when that one dies within a minute it asks, so a page that kills its process cannot loop. `ask` shows the
 * question and resolves true for "reload".
 */
export class PageRecovery {
  private reloaded: number | null = null;
  private asking = false;

  constructor(
    private readonly window: { reload(): void; ask(): Promise<boolean>; quit(): void },
    private readonly now: () => number = Date.now,
  ) {}

  /** `reason` is Electron's `RenderProcessGoneDetails.reason`. A process that ended cleanly was asked to. */
  gone(reason: string): void {
    if (reason === "clean-exit" || this.asking) return;
    if (this.reloaded === null || this.now() - this.reloaded >= AGAIN_MS) this.reload();
    else void this.question();
  }

  private reload(): void {
    this.reloaded = this.now();
    this.window.reload();
  }

  private async question(): Promise<void> {
    this.asking = true;
    // A question that cannot be shown leaves the window as it is: loading again unasked could go on for ever.
    const reload = await this.window.ask().catch(() => null);
    this.asking = false;
    if (reload === true) this.reload();
    else if (reload === false) this.window.quit();
  }
}
