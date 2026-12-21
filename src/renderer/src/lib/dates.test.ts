import dayjs from "dayjs";
import "dayjs/locale/it";
import { describe, expect, it } from "vitest";
import { dayText, momentText, pickerFormats, pickerTimeFormat } from "./dates";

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
        `${dayText(exam, language)}, ${dayjs(exam).locale(language).format(pickerTimeFormat(language))}`,
      );
    }
  });
});
