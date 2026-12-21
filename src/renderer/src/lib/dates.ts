/**
 * How the app writes a date with its year, one way per language: "Jan 19, 2027" and "19 gen 2027", with the time as
 * "9:30 AM" and "09:30". Long dates inside a sentence ("on January 19") keep their own wording; a date that stands on
 * its own, in a field, a list or a timestamp, comes from here.
 */
const stand = (language: string) => (language === "en" ? "en" : "it");

/**
 * Whether `at` is a moment a Date can hold. A stored or imported number can be any finite value, and Intl throws a
 * RangeError for one past about 275,000 years either side of 1970.
 */
export function isTime(at: number | Date): boolean {
  return Number.isFinite(at instanceof Date ? at.getTime() : new Date(at).getTime());
}

/** A day with its year: "Jan 19, 2027", "19 gen 2027". Empty for a time a Date cannot hold. */
export function dayText(at: number | Date, language: string): string {
  return isTime(at) ? new Intl.DateTimeFormat(stand(language), { dateStyle: "medium" }).format(at) : "";
}

/**
 * A day with its year and the time, without seconds: "Jan 19, 2027, 9:30 AM", "19 gen 2027, 09:30". Empty for a time
 * a Date cannot hold.
 */
export function momentText(at: number | Date, language: string): string {
  return isTime(at)
    ? new Intl.DateTimeFormat(stand(language), { dateStyle: "medium", timeStyle: "short" }).format(at)
    : "";
}

/**
 * The time picker's formats for dayjs: the first shows a picked time as `momentText` writes it ("9:30 AM", "09:30"),
 * and the others read a time typed on the 24-hour clock, which English speakers type too.
 */
export function pickerTimeFormats(language: string): [string, ...string[]] {
  return stand(language) === "en" ? ["h:mm A", "HH:mm", "H:mm"] : ["HH:mm", "H:mm"];
}

/**
 * The date picker's formats for dayjs in this language: the first shows a picked day as `dayText` writes it, and the
 * others read a date typed as numbers, in the language's own order.
 */
export function pickerFormats(language: string): [string, ...string[]] {
  return stand(language) === "en"
    ? ["MMM D, YYYY", "M/D/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"]
    : ["D MMM YYYY", "D/M/YYYY", "DD/MM/YYYY", "YYYY-MM-DD"];
}
