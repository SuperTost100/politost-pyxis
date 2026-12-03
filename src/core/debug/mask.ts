import { homedir } from "node:os";

/**
 * What the logs mask before a line is written, and again when they are exported: keys, tokens, cookies and auth headers
 * (cli-funnel's `redact` and the patterns below), email addresses, the home folder (written as `~`, since its name is
 * usually the student's name on the computer) and the profile's name where it stands as a whole word.
 */

export const MASK = "[redacted]";
export const EMAIL_MASK = "[email]";
export const NAME_MASK = "[name]";

const SECRET_NAMES =
  "api[-_]?key|x-api-key|authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[-_]?secret|token|(?:access|refresh|id|auth|session|bearer)[-_]?token";
const SECRET_JSON_FIELD = new RegExp(`("(?:${SECRET_NAMES})"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, "gi");
const SECRET_FIELD = new RegExp(`^(?:${SECRET_NAMES})$`, "i");
const ENV_SECRET = /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g;
const AUTH_HEADER =
  /\b(authorization|proxy-authorization|x-api-key)(["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',;}]+/gi;
/** A cookie header as text: everything after it up to the end of the line or the string. */
const COOKIE_HEADER = /\b((?:set-)?cookie)(["']?\s*:\s*["']?)[^\n"]+/gi;
/** Key shapes looked for when cli-funnel's `redact` is not loaded yet (the app log can write before the engine loads). */
const KEY_SHAPES = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}|\bAIza[0-9A-Za-z_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g;

type Redact = (text: string, secrets?: (string | undefined)[]) => string;
// cli-funnel's `redact`. Only the engine module imports cli-funnel, so it hands the function over when it loads.
let redact: Redact | null = null;
export function setRedact(next: Redact): void {
  redact = next;
}
export function redactLoaded(): boolean {
  return redact !== null;
}

/** Keys and tokens masked: cli-funnel's `redact`, then secret JSON fields, KEY=value pairs, auth and cookie headers. */
export function redactText(text: string, secrets: (string | undefined)[] = []): string {
  if (!redact) throw new Error("debug-log-unmasked");
  return redactWith(redact(text, secrets));
}

function redactWith(text: string): string {
  // JSON fields first: the patterns for environment values and headers stop at a space or an escaped quote.
  return text
    .replace(SECRET_JSON_FIELD, `$1"${MASK}"`)
    .replace(ENV_SECRET, `$1=${MASK}`)
    .replace(AUTH_HEADER, `$1$2${MASK}`)
    .replace(COOKIE_HEADER, `$1$2${MASK}`);
}

/** `redactText` on every string of a value. A field named like a secret, and every value under `env` or `headers`, is masked whole. */
export function redactValue(value: unknown, secrets: (string | undefined)[] = [], key = ""): unknown {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value && typeof value === "object") {
    const hide = key === "env" || key === "headers";
    return Object.fromEntries(
      Object.entries(value).map(([name, field]) => [
        name,
        hide || SECRET_FIELD.test(name) ? MASK : redactValue(field, secrets, name),
      ]),
    );
  }
  return value;
}

/**
 * Anything shaped like an email address. The domain needs a dot and a final part of letters, so a package such as
 * @types/node or a version such as react@19.1.0 stays readable.
 */
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A match may start right after an escape such as \n in JSON, which ends in a letter. */
const AFTER_ESCAPE = "(?<=\\\\[nrt])";
const PATH_CHAR = "\\p{L}\\p{N}_.";

/**
 * The home folder as a pattern, with any run of slashes or backslashes between its parts, so it is found as Windows
 * writes it, with forward slashes, and inside JSON where each level doubles the backslashes. A match neither starts nor
 * ends inside a name: with a home of /home/anna, /home/annabella and /x/home/anna stay as they are.
 */
export function homePattern(home: string): RegExp | null {
  const [root = "", ...rest] = home.split(/[\\/]+/);
  const names = rest.filter(Boolean);
  if (names.length === 0) return null;
  const drive = /^[a-z]:$/i.test(root) ? root[0] : null;
  const leading = "(?<![\\\\/])[\\\\/]+";
  const start = drive ? `(?:${drive}:|${leading}${drive})[\\\\/]+` : root ? `${literal(root)}[\\\\/]+` : leading;
  const path = start + names.map(literal).join("[\\\\/]+");
  return new RegExp(`(?:(?<![${PATH_CHAR}-])|${AFTER_ESCAPE})${path}(?![${PATH_CHAR}])`, "giu");
}

const WORD_CHAR = "\\p{L}\\p{M}\\p{N}";
/** A name, or one word of it, shorter than this is left alone: it would hit ordinary words. */
const NAME_MIN = 3;
/** The app's own names stay readable even when the profile's name is one of them. */
const APP_WORDS = new Set(["pyxis", "politost"]);

/**
 * The profile's name as a pattern: the whole name and each word of three letters or more, with the same capitals, as
 * whole words. Null for a name too short to mask.
 */
export function namePattern(name: string | undefined | null): RegExp | null {
  const whole = (name ?? "").replace(/\s+/g, " ").trim();
  const words = whole.split(new RegExp(`[^${WORD_CHAR}]+`, "u"));
  const parts = [...new Set([whole, ...words])].filter(
    (part) => (part.match(/\p{L}/gu)?.length ?? 0) >= NAME_MIN && !APP_WORDS.has(part.toLowerCase()),
  );
  if (parts.length === 0) return null;
  const forms = parts.sort((a, b) => b.length - a.length).map((part) => literal(part).replace(/ /g, "\\s+"));
  return new RegExp(`(?:(?<![${WORD_CHAR}])|${AFTER_ESCAPE})(?:${forms.join("|")})(?![${WORD_CHAR}])`, "gu");
}

let home: RegExp | null = homePattern(homedir());
let name: RegExp | null = null;

/** Core sets the profile's name when the workspace opens and whenever the profile is saved. */
export function setMaskName(next: string | undefined | null): void {
  name = namePattern(next);
}

/** Tests point the home folder elsewhere. */
export function setMaskHome(next: string): void {
  home = homePattern(next);
}

/** Emails, the home folder and the profile's name masked. */
export function maskPersonal(text: string): string {
  let out = text.replace(EMAIL, EMAIL_MASK);
  if (home) out = out.replace(home, "~");
  if (name) out = out.replace(name, NAME_MASK);
  return out;
}

/** Every rule: secrets, then emails, the home folder and the name. Works before cli-funnel's `redact` is handed over. */
export function maskText(text: string): string {
  const secrets = redact ? redactWith(redact(text, [])) : redactWith(text).replace(KEY_SHAPES, MASK);
  return maskPersonal(secrets);
}

/** `maskText` on every string and key of a value; a field named like a secret, or under `env` or `headers`, is masked whole. */
export function maskValue(value: unknown, key = ""): unknown {
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map((item) => maskValue(item));
  if (value && typeof value === "object") {
    const hide = key === "env" || key === "headers";
    return Object.fromEntries(
      Object.entries(value).map(([field, inner]) => [
        maskText(field),
        hide || SECRET_FIELD.test(field) ? MASK : maskValue(inner, field),
      ]),
    );
  }
  return value;
}
