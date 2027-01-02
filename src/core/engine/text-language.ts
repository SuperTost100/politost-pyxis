import { normalizeMathDelimiters } from "../../shared/math-delimiters";
import { mapOutsideCode } from "../../shared/outside-code";

/**
 * The short words a language can't do without. A borrowed term ("il learning rate") holds none of them, and letters that
 * formulas use, such as the Italian "e", are left out. Of two languages with as many of them in a text, the first here
 * wins: English comes after Portuguese, which shares its "do".
 */
const FUNCTION_WORDS: Record<string, string> = {
  Italian:
    "il lo la gli le un una di del della dello dei degli delle dell al alla allo agli alle all dal dalla dai dalle dall nel nella nello nei negli nelle nell sul sulla sui sulle sull in con per tra fra è si non che se ma come perché poiché più anche questo questa questi queste quale quali ogni sono ha hanno cui dove quindi essere viene vengono cosa quanto quanti quanta quante cioè può possono suo sua loro no",
  French: "le la les un une de du des en au aux et est dans pour par sur avec ce cette sont ne pas non que qui se si on ou où même être leur ces",
  Spanish: "el la los las un una de del al en y que con por para se si no como lo su sus más este esta cuando donde pero también cada según son",
  Portuguese: "os um uma de do da dos das em no na que com por para se não como ao pelo pela são mais também isso seu sua",
  English:
    "the of and is are to in on an as or was that which with by it its from this these be been were not no all come when where how what why who do does did you their each has have they for into than then because between only if",
  German: "der die das des dem den und ist nicht ein eine einer von mit auf für in im an als aus zu was es sich so wird werden sind auch wenn",
};
const LISTS = Object.entries(FUNCTION_WORDS).map(([name, words]) => ({ name, words: new Set(words.split(" ")) }));

/** Function words that tell a language, at least, and their share of the words: a list of terms has next to none. */
const MIN_HITS = 2;
const MIN_SHARE = 0.12;
/** In a mix, the profile's language is one of the main ones when it has this share of the leader's own words. */
const EVEN = 0.6;
/** Letters in words of four or more that make a text prose, not a formula or a term. */
const PROSE_LETTERS = 80;

/** The words of the prose in `text`, in lower case: no code, formulas, LaTeX commands, tags or links. */
function proseWords(text: string): string[] {
  const prose: string[] = [];
  mapOutsideCode(normalizeMathDelimiters(text), (chunk) => {
    prose.push(chunk);
    return chunk;
  });
  return (
    prose
      .join(" ")
      .replace(/\$\$[\s\S]+?\$\$|(?<!(?<!\\)(?:\\\\)*\\)\$[^\n$]*(?<!\\)\$|<[^<>]*>/g, " ")
      .replace(/\\[A-Za-z]+|\bhttps?:\S+/g, " ")
      .normalize("NFC")
      .toLowerCase()
      .match(/\p{L}+/gu) ?? []
  );
}

/**
 * The language a text is written in, by name. One for the whole text: a mix goes to `preferred` when that is one of its
 * main languages, else to the one with the most in it. "other" is prose in a language this can't name, and null a text
 * with too few words to tell, such as a formula or a single term.
 */
export function textLanguage(text: string, preferred: string): string | null {
  const words = proseWords(text);
  const count = (test: (word: string) => boolean) => words.filter(test).length;
  const scores = LISTS.map((list) => ({ ...list, hits: count((word) => list.words.has(word)) }));
  const top = scores.reduce((best, score) => (score.hits > best.hits ? score : best));
  if (top.hits >= MIN_HITS && top.hits >= words.length * MIN_SHARE) {
    const liked = LISTS.find((list) => list.name === preferred);
    if (!liked || liked.name === top.name) return top.name;
    // Counted on the words the two don't share, as Italian and Spanish share "la" and Italian and English "in".
    const its = count((word) => liked.words.has(word) && !top.words.has(word));
    return its >= MIN_HITS && its >= count((word) => top.words.has(word) && !liked.words.has(word)) * EVEN ? liked.name : top.name;
  }
  const letters = words.reduce((sum, word) => sum + (word.length >= 4 ? word.length : 0), 0);
  return letters >= PROSE_LETTERS ? "other" : null;
}
