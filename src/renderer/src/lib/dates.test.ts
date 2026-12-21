import dayjs from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";
import "dayjs/locale/it";
import { describe, expect, it } from "vitest";
import { dayText, isTime, momentText, pickerFormats, pickerTimeFormats } from "./dates";

dayjs.extend(customParseFormat);

const exam = new Date(2027, 0, 19, 9, 30);

describe("dates", () => {
  it("writes a day with its year one way per language", () => {
    expect(dayText(exam, "en")).toBe("Jan 19, 2027");
    expect(dayText(exam, "it")).toBe("19 gen 2027");
  });

  it("adds the time to a day without seconds", () => {
    expect(momentText(exam, "en")).toBe("Jan 19, 2027, 9:30 AM");
    expect(momentText(exam, "it")).toBe("19 gen 2027, 09:30");
  });

  it("shows a picked date the way the text around it writes dates, and reads a typed numeric date", () => {
    for (const language of ["en", "it"]) {
      const [shown, ...typed] = pickerFormats(language);
      expect(dayjs(exam).locale(language).format(shown)).toBe(dayText(exam, language));
      expect(typed.length).toBeGreaterThan(0);
      expect(momentText(exam, language)).toBe(
        `${dayText(exam, language)}, ${dayjs(exam).locale(language).format(pickerTimeFormats(language)[0])}`,
      );
    }
  });

  it("writes nothing for a time outside the Date range instead of throwing", () => {
    // An imported file can carry any finite number; 8.64e15 ms is the last moment a Date can hold.
    for (const at of [8.64e15 + 1, -8.64e15 - 1, Number.NaN, new Date(Number.NaN)]) {
      expect(isTime(at)).toBe(false);
      expect(dayText(at, "en")).toBe("");
      expect(momentText(at, "it")).toBe("");
    }
    expect(isTime(exam)).toBe(true);
    expect(isTime(0)).toBe(true);
  });

  it("reads a typed time as the language writes it and as 24 hours", () => {
    const read = (text: string, language: string) => {
      for (const format of pickerTimeFormats(language)) {
        const time = dayjs(text, format, true);
        if (time.isValid()) return time.format("HH:mm");
      }
      return null;
    };
    expect(read("9:30 AM", "en")).toBe("09:30");
    expect(read("09:30", "en")).toBe("09:30");
    expect(read("14:00", "en")).toBe("14:00");
    expect(read("14:00", "it")).toBe("14:00");
    expect(read("9:30", "it")).toBe("09:30");
  });
});
