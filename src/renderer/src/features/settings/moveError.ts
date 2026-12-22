import { errorReason } from "../../lib/saveError";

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

/** The message for a workspace move that failed, from the error main sent; the general one when it gives no reason. */
export function moveErrorKey(message: string): string {
  return REASONS.get(errorReason(message)) ?? "settings.moveFailed";
}
