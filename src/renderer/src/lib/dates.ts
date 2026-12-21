/**
 * How the app writes a date with its year, one way per language: "Jan 19, 2027" and "19 gen 2027", with the time as
 * "9:30 AM" and "09:30". Long dates inside a sentence ("on January 19") keep their own wording; a date that stands on
 * its own, in a field, a list or a timestamp, comes from here.
 */
const stand = (language: string) => (language === "en" ? "en" : "it");

/** A day with its year: "Jan 19, 2027", "19 gen 2027". */
export function dayText(at: number | Date, language: string): string {
  return new Intl.DateTimeFormat(stand(language), { dateStyle: "medium" }).format(at);
}

/** A day with its year and the time, without seconds: "Jan 19, 2027, 9:30 AM", "19 gen 2027, 09:30". */
export function momentText(at: number | Date, language: string): string {
  return new Intl.DateTimeFormat(stand(language), { dateStyle: "medium", timeStyle: "short" }).format(at);
}

/** The time picker's format, as `momentText` writes the time: "9:30 AM", "09:30". */
export function pickerTimeFormat(language: string): string {
  return stand(language) === "en" ? "h:mm A" : "HH:mm";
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
