import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { dateFormat, dayText } from "./dates";
import { useSources } from "./queries";
import { twinMarks, type NamedSource } from "./twinMarks";

export type SourceNames = {
  /** What follows the title of a source that shares it, such as "PDF" or "PDF · 12 pagine". Null for any other. */
  mark: (id: string | null | undefined) => string | null;
  /** The title with its mark, such as "limiti · PDF". A source with a title of its own keeps the title alone. */
  name: (source: { id?: string | null; title: string }) => string;
  /** The mark without the file type, for a row whose line of details already says the type. */
  beyondType: (id: string) => string[];
};

/**
 * The names of the sources in the student's lists. Two with the same title get what tells them apart after it: the file
 * type, then the page count when the type is the same too, then when they were added, then a number. The stored titles
 * never change.
 * `also` are sources the Library does not list, such as the files attached to a chat or those of an imported exam.
 */
export function useSourceNames({ enabled = true, also }: { enabled?: boolean; also?: readonly NamedSource[] } = {}): SourceNames {
  const { t, i18n } = useTranslation();
  const { data } = useSources(enabled);
  return useMemo(() => {
    const library: readonly NamedSource[] = data ?? [];
    const listed = new Set(library.map((source) => source.id));
    const marks = twinMarks(
      [...library, ...(also ?? []).filter((source) => !listed.has(source.id))],
      ({ kind }) => (kind === "smartbook" ? t("books.bookName") : t(`sources.kind.${kind}`, { defaultValue: kind })),
      [
        ({ pages }) => (pages ? t("sources.pages", { count: pages }) : null),
        ({ addedAt }) => (addedAt ? dayText(addedAt, i18n.language) : null),
        // Files imported together share the day.
        ({ addedAt }) => (addedAt ? dateFormat(i18n.language, { timeStyle: "short" })(addedAt) : null),
      ],
      (number) => t("sources.twinNumber", { number }),
    );
    const mark = (id: string | null | undefined) => (id && marks.get(id)?.join(" · ")) || null;
    return {
      mark,
      name: ({ id, title }) => [title, mark(id)].filter(Boolean).join(" · "),
      beyondType: (id) => marks.get(id)?.slice(1) ?? [],
    };
  }, [data, also, t, i18n.language]);
}
