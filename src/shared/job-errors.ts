import { sourceErrorKey } from "./source-errors";

/**
 * Engine failures a model call raises. A job's error is the code, the engine in brackets when known, then the engine's
 * own text after a colon (see the job runner): "not-logged-in [codex]: 401 Unauthorized".
 */
export const ENGINE_ERROR_CODES: ReadonlySet<string> = new Set([
  "not-installed",
  "not-logged-in",
  "unsupported",
  "invalid-selection",
  "invalid-output",
  "cli-failed",
  "refused",
  "quota",
  "model-not-included",
  "timeout",
  "stream-truncated",
  "context-full",
  "network",
]);

/** Codes a job stops with that the window names with a message of their own. */
const OWN_CODES = new Set(["demo-step-failed", "map-nothing-matched", "lesson-part-invalid", "engine-missing"]);

/**
 * The code a stored job error opens with, when it is one the app knows: the code alone, or followed by the engine in
 * brackets or a colon. Undefined otherwise, since the first word of any other message can be the student's text.
 */
export function knownErrorCode(error: string): string | undefined {
  const code = /^([a-z0-9-]{1,64})(?: \[[\w-]+\])?(?::|$)/.exec(error.trim())?.[1];
  if (!code) return undefined;
  const known =
    ENGINE_ERROR_CODES.has(code) ||
    OWN_CODES.has(code) ||
    sourceErrorKey(code) !== null ||
    /^ocr-data-(?:offline|download|too-big|declined|integrity|missing|unreadable)$/.test(code);
  return known ? code : undefined;
}
