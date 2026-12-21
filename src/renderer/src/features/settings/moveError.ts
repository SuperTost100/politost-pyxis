/** Pyxis's own refusals, and the system errors a copy into a folder stops with, each with its message. */
const REASONS: Array<[RegExp, string]> = [
  [/workspace-move-destination-exists/, "settings.moveExists"],
  [/workspace-move-path-overlap/, "settings.moveOverlap"],
  [/workspace-move-symlink/, "settings.moveSymlink"],
  [/workspace-move-recovery-unavailable/, "settings.moveRecovery"],
  [/\b(EACCES|EPERM|EROFS)\b/, "settings.moveNoPermission"],
  [/\b(ENOSPC|EDQUOT)\b/, "settings.moveNoSpace"],
  [/\bEBUSY\b/, "settings.moveBusy"],
  [/\bENAMETOOLONG\b/, "settings.moveTooLong"],
];

/** The message for a workspace move that failed, from the error main sent; the general one when it gives no reason. */
export function moveErrorKey(message: string): string {
  return REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? "settings.moveFailed";
}
