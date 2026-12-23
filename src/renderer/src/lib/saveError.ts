/**
 * The first word of an error main sent, after the wrapper Electron puts around a rejected call ("Error invoking remote
 * method '…': Error: "). A Node file error starts with its code ("ENOSPC: no space left on device, write '…'") and
 * Pyxis's own refusals are a single word, so the paths later in the message are never read. A rejected call carries only
 * its message, so the code cannot come across on its own.
 */
export function errorReason(message: string): string {
  const own = message.replace(/^Error invoking remote method '[^']*': /, "").replace(/^\w*Error: /, "");
  return /^[\w-]+/.exec(own)?.[0] ?? "";
}

/** The system errors a save stops with, each with the message that says what the student can do about it. */
const REASONS = new Map<string, string>(Object.entries({
  // Main refuses a file inside Pyxis's own data (it could replace the database), and trying again there fails the same way.
  "backup-destination-inside-data": "export.insideData",
  EACCES: "export.noPermission",
  EPERM: "export.noPermission",
  EROFS: "export.noPermission",
  ENOSPC: "export.noSpace",
  EDQUOT: "export.noSpace",
  EBUSY: "export.busy",
}));

/**
 * The message for a file that could not be saved: why, when main's error says it in a way the student can act on, and
 * the caller's `fallback` key for any other failure.
 */
export function saveErrorKey(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return REASONS.get(errorReason(message)) ?? fallback;
}
