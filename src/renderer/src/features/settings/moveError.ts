/**
 * Pyxis's own refusals, and the system errors a move stops with, each with its message. A system error can come from
 * the old workspace, the new folder or the settings, so its message does not say which.
 */
const REASONS = new Map<string, string>(Object.entries({
  "workspace-move-destination-exists": "settings.moveExists",
  "workspace-move-path-overlap": "settings.moveOverlap",
  "workspace-move-symlink": "settings.moveSymlink",
  "workspace-move-recovery-unavailable": "settings.moveRecovery",
  EACCES: "settings.moveNoPermission",
  EPERM: "settings.moveNoPermission",
  EROFS: "settings.moveNoPermission",
  ENOSPC: "settings.moveNoSpace",
  EDQUOT: "settings.moveNoSpace",
  EBUSY: "settings.moveBusy",
  ENAMETOOLONG: "settings.moveTooLong",
}));

/**
 * The reason a failed move names: the first word of main's error, after the wrapper Electron puts around a rejected
 * call ("Error invoking remote method '…': Error: "). A Node file error starts with its code ("ENOSPC: no space left
 * on device, write '…'") and Pyxis's own refusals are a single word, so the paths later in the message are never read.
 * A rejected call carries only its message, so the code cannot come across on its own.
 */
function reasonOf(message: string): string {
  const own = message.replace(/^Error invoking remote method '[^']*': /, "").replace(/^\w*Error: /, "");
  return /^[\w-]+/.exec(own)?.[0] ?? "";
}

/** The message for a workspace move that failed, from the error main sent; the general one when it gives no reason. */
export function moveErrorKey(message: string): string {
  return REASONS.get(reasonOf(message)) ?? "settings.moveFailed";
}
