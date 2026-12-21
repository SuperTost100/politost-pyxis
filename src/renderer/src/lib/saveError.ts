/**
 * The message for a file that could not be saved. Main refuses a file inside Pyxis's own data (it could replace the
 * database), and trying again there fails the same way, so that refusal has its own text. Any other failure keeps the
 * caller's `fallback` key.
 */
export function saveErrorKey(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return message.includes("backup-destination-inside-data") ? "export.insideData" : fallback;
}
