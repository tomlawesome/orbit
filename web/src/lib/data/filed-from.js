/**
 * What a filed entry came from, in words: the first document's name, "name + N
 * more" when several were filed, "forwarded email" when none (#2085).
 *
 * @param {{ documentName?: ?string, documentCount?: number }} entry
 * @returns {string}
 */
export function filedSource(entry) {
  const count = entry.documentCount ?? 0;
  if (!entry.documentName) return "forwarded email";
  return count > 1 ? `${entry.documentName} + ${count - 1} more` : entry.documentName;
}
