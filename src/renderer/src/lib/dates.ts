import "dayjs/locale/en-gb";
import "dayjs/locale/it";

/**
 * How the app writes dates and times, one way per language and day first in both: "19 Jan 2027" and "19 gen 2027",
 * with the time on the 24-hour clock, "09:30". Pyxis's students study in Italy, and the ones who choose English are
 * mostly international students in Europe, so English dates are written as in British English (`en-GB`) while the
 * English copy keeps its American spelling. Every date the interface shows goes through `dateFormat`, or through
 * `dayText` and `momentText` for a date that stands on its own in a field, a list or a timestamp.
 */
const stand = (language: string) => (language === "en" ? "en" : "it");

/** The `Intl` locale dates are written in. */
export const dateLocale = (language: string): string => (stand(language) === "en" ? "en-GB" : "it");

/**
 * The dayjs locale for the date picker and dayjs's own formats: British English starts the week on Monday and writes
 * September "Sep", as Italian starts on Monday.
 */
export const dayjsLocale = (language: string): string => (stand(language) === "en" ? "en-gb" : "it");

/**
 * Formats dates with these `Intl` options in the language's date locale, and writes nothing for a time a Date cannot
 * hold (`isTime`), so a number read from a file never stops a page from drawing. `en-GB` writes September "Sept", and
 * the date picker writes "Sep": the formatted text uses "Sep" too, so a date reads the same in a field and in the text
 * around it.
 */
export function dateFormat(language: string, options: Intl.DateTimeFormatOptions): (at: number | Date) => string {
  const format = new Intl.DateTimeFormat(dateLocale(language), options);
  return (at) =>
    isTime(at)
      ? format
          .formatToParts(at)
          .map((part) => (part.type === "month" && part.value === "Sept" ? "Sep" : part.value))
          .join("")
      : "";
}

/**
 * Whether `at` is a moment a Date can hold. A stored or imported number can be any finite value, and Intl throws a
 * RangeError for one past about 275,000 years either side of 1970.
 */
export function isTime(at: number | Date): boolean {
  return Number.isFinite(at instanceof Date ? at.getTime() : new Date(at).getTime());
}

/** A day with its year: "19 Jan 2027", "19 gen 2027". Empty for a time a Date cannot hold. */
export function dayText(at: number | Date, language: string): string {
  return dateFormat(language, { dateStyle: "medium" })(at);
}

/**
 * A day with its year and the time, without seconds: "19 Jan 2027, 09:30", "19 gen 2027, 09:30". Empty for a time a
 * Date cannot hold.
 */
export function momentText(at: number | Date, language: string): string {
  return dateFormat(language, { dateStyle: "medium", timeStyle: "short" })(at);
}

/**
 * The time picker's formats for dayjs, the same in both languages: the first shows a picked time as `momentText`
 * writes it ("09:30"), and the second reads one typed without the leading zero.
 */
export const PICKER_TIME_FORMATS: [string, ...string[]] = ["HH:mm", "H:mm"];

/**
 * The date picker's formats for dayjs: the first shows a picked day as `dayText` writes it, and the others read a date
 * typed as numbers, day first in both languages, so 3/4/2027 is 3 April.
 */
export const PICKER_DATE_FORMATS: [string, ...string[]] = ["D MMM YYYY", "D/M/YYYY", "DD/MM/YYYY", "YYYY-MM-DD"];
