/** The Italian articles Pyxis writes before a number; "i_start" is "i" at the start of a sentence. */
export const ARTICLES = ["i", "i_start", "il", "del"] as const;
export type Article = (typeof ARTICLES)[number];

const BEFORE_VOWEL: Record<Article, string> = { i: "gli ", i_start: "Gli ", il: "l'", del: "dell'" };
const BEFORE_ZERO: Record<Article, string> = { i: "gli ", i_start: "Gli ", il: "lo ", del: "dello " };

/**
 * An article and the number after it, agreeing with how the number is read: «gli 8», «l'11», «dell'80», «lo 0».
 * `value` is a number, or a text that starts with one, such as a date, where a 1 is read "primo". A lone 1 is "uno", so
 * «l'1%».
 */
export function withArticle(article: Article, value: number | string): string {
  const digits = typeof value === "number" ? value : Number(/^\d+/.exec(value)?.[0] ?? Number.NaN);
  // The first word of a long number is that of its highest group: "ottomila", "undicimila".
  let head = Math.floor(digits);
  while (head >= 1000) head = Math.floor(head / 1000);
  const vowel =
    head === 8 || head === 11 || (head >= 80 && head <= 89) || (head >= 800 && head <= 899) || (value === 1 && (article === "il" || article === "del"));
  const plain = article === "i_start" ? "I " : `${article} `;
  const before = digits === 0 ? BEFORE_ZERO[article] : vowel ? BEFORE_VOWEL[article] : plain;
  return `${before}${value}`;
}

/** Lets a string of the interface write `{{count, i}}` or `{{date, del}}`: the article and the value together. */
export function addArticleFormats(formatter: { add(name: string, format: (value: unknown) => string): void }): void {
  for (const article of ARTICLES)
    formatter.add(article, (value) => withArticle(article, value as number | string));
}
