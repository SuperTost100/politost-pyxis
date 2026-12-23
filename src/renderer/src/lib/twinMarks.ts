/** What a source's name can need: its title, and what tells it from another source with the same one. */
export type NamedSource = {
  id: string;
  title: string;
  kind: string;
  pages?: number | null;
  addedAt?: number;
};

/** One thing that can tell two sources apart, in words, or null when it is not known of this one. */
type Trait = (source: NamedSource) => string | null;

/** Titles that read the same are the same, whatever their capitals, their spaces and how their accents are stored. */
const titleKey = (title: string) => title.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

function grouped<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return [...groups.values()];
}

/**
 * What tells apart the sources that share a title, by id. The first trait is always there; each of the others is added,
 * in order, only to the sources that still read the same, and only where it tells some of them apart. The ones that
 * nothing tells apart are numbered, the first added first. A source with a title of its own is not in the answer.
 */
export function twinMarks(
  sources: readonly NamedSource[],
  first: Trait,
  others: readonly Trait[],
  numbered: (number: number) => string,
): Map<string, string[]> {
  const marks = new Map<string, string[]>();
  for (const twins of grouped(sources, (source) => titleKey(source.title))) {
    if (twins.length < 2 || !titleKey(twins[0]!.title)) continue;
    for (const source of twins) marks.set(source.id, [first(source) ?? ""].filter(Boolean));
    for (const trait of others)
      for (const same of grouped(twins, (source) => marks.get(source.id)!.join("\n"))) {
        const words = same.map(trait);
        if (new Set(words).size < 2) continue;
        same.forEach((source, index) => {
          if (words[index]) marks.get(source.id)!.push(words[index]);
        });
      }
    for (const same of grouped(twins, (source) => marks.get(source.id)!.join("\n")))
      if (same.length > 1)
        [...same]
          .sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0) || (a.id < b.id ? -1 : 1))
          .forEach((source, index) => marks.get(source.id)!.push(numbered(index + 1)));
  }
  return marks;
}
