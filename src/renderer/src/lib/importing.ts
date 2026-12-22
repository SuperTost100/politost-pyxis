/** Imports under way in this window, with how many files each still has to add. */
const runs = new Map<string, number>();

/**
 * Tells main how many files `run` still has to add, 0 once it is over. The page adds them one by one, so a close would
 * lose the rest: main asks first (`ImportGuard`).
 */
export function setImportsLeft(run: string, left: number): void {
  if (left > 0) runs.set(run, left);
  else runs.delete(run);
  window.pyxis.setImporting([...runs.values()].reduce((sum, count) => sum + count, 0));
}
