import dayjs from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";
import generateConfig from "@rc-component/picker/lib/generate/dayjs";
import { describe, expect, it } from "vitest";
import { dateFormat, dayjsLocale, dayText, isTime, momentText, PICKER_DATE_FORMATS, PICKER_TIME_FORMATS } from "./dates";

dayjs.extend(customParseFormat);

const exam = new Date(2027, 0, 19, 9, 30);

/** The day a typed date stands for, read with the picker's formats as antd reads it: the first format that fits. */
function readDate(text: string, language: string): string | null {
  for (const format of PICKER_DATE_FORMATS) {
    const day = dayjs(text, format, dayjsLocale(language), true);
    if (day.isValid()) return day.format("YYYY-MM-DD");
  }
  return null;
}

describe("dates", () => {
  it("writes a day with its year day first in both languages", () => {
    expect(dayText(exam, "en")).toBe("19 Jan 2027");
    expect(dayText(exam, "it")).toBe("19 gen 2027");
  });

  it("adds the time to a day on the 24-hour clock, without seconds", () => {
    expect(momentText(exam, "en")).toBe("19 Jan 2027, 09:30");
    expect(momentText(exam, "it")).toBe("19 gen 2027, 09:30");
    expect(momentText(new Date(2027, 0, 19, 21, 5), "en")).toBe("19 Jan 2027, 21:05");
  });

  it("writes September as the date picker does", () => {
    const september = new Date(2027, 8, 3, 9, 30);
    expect(dayText(september, "en")).toBe("3 Sep 2027");
    expect(dateFormat("en", { day: "numeric", month: "short" })(september)).toBe("3 Sep");
    expect(dayjs(september).locale(dayjsLocale("en")).format(PICKER_DATE_FORMATS[0])).toBe("3 Sep 2027");
  });

  it("writes longer dates day first, with no comma after the weekday, and times on the 24-hour clock", () => {
    expect(dateFormat("en", { weekday: "long", day: "numeric", month: "long" })(exam)).toBe("Tuesday 19 January");
    expect(dateFormat("en", { hour: "2-digit", minute: "2-digit" })(exam)).toBe("09:30");
    expect(dateFormat("en", { hour: "numeric", minute: "2-digit" })(new Date(2027, 0, 19, 21, 5))).toBe("21:05");
    expect(dateFormat("it", { weekday: "long", day: "numeric", month: "long" })(exam)).toBe("martedì 19 gennaio");
  });

  it("shows a picked date the way the text around it writes dates", () => {
    const [shown] = PICKER_DATE_FORMATS;
    for (const language of ["en", "it"]) {
      expect(dayjs(exam).locale(dayjsLocale(language)).format(shown)).toBe(dayText(exam, language));
      expect(momentText(exam, language)).toBe(
        `${dayText(exam, language)}, ${dayjs(exam).format(PICKER_TIME_FORMATS[0])}`,
      );
    }
  });

  it("reads a typed numeric date day first in both languages", () => {
    for (const language of ["en", "it"]) {
      expect(readDate("3/4/2027", language)).toBe("2027-04-03");
      expect(readDate("03/04/2027", language)).toBe("2027-04-03");
      expect(readDate("19/01/2027", language)).toBe("2027-01-19");
      expect(readDate("2027-04-03", language)).toBe("2027-04-03");
    }
    expect(readDate("19 Jan 2027", "en")).toBe("2027-01-19");
    expect(readDate("19 gen 2027", "it")).toBe("2027-01-19");
  });

  it("starts the calendar's week on Monday in both languages", () => {
    expect(generateConfig.locale.getWeekFirstDay("en_GB")).toBe(1);
    expect(generateConfig.locale.getWeekFirstDay("it_IT")).toBe(1);
  });

  it("writes nothing for a time outside the Date range instead of throwing", () => {
    // An imported file can carry any finite number; 8.64e15 ms is the last moment a Date can hold.
    for (const at of [8.64e15 + 1, -8.64e15 - 1, Number.NaN, new Date(Number.NaN)]) {
      expect(isTime(at)).toBe(false);
      expect(dayText(at, "en")).toBe("");
      expect(momentText(at, "it")).toBe("");
    }
    for (const at of [1e20, Number.NaN]) expect(dateFormat("en", { day: "numeric", month: "long", year: "numeric" })(at)).toBe("");
    expect(isTime(exam)).toBe(true);
    expect(isTime(0)).toBe(true);
  });

  it("reads a typed time on the 24-hour clock", () => {
    const read = (text: string) => {
      for (const format of PICKER_TIME_FORMATS) {
        const time = dayjs(text, format, true);
        if (time.isValid()) return time.format("HH:mm");
      }
      return null;
    };
    expect(read("09:30")).toBe("09:30");
    expect(read("9:30")).toBe("09:30");
    expect(read("14:00")).toBe("14:00");
  });
});
