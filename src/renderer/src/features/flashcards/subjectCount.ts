/** How many subjects these rows or groups of flashcards belong to. Cards that have no subject count in none. */
export function subjectCount(rows: ReadonlyArray<{ subjectId: string | null }>): number {
  return new Set(rows.flatMap((row) => (row.subjectId === null ? [] : [row.subjectId]))).size;
}
