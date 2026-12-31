/** What extraction stores as the section of text that sits under no heading of its file. */
export const NO_HEADING_SECTION = "text";

/**
 * Whether a stored section is that placeholder, which the app names in the reader's language. A heading of the file that
 * says "text" is also in the passage's locator, so it keeps its name.
 */
export function isPlaceholderSection(section: string | null | undefined, heading?: string | null): boolean {
  return section?.trim() === NO_HEADING_SECTION && heading?.trim() !== NO_HEADING_SECTION;
}
