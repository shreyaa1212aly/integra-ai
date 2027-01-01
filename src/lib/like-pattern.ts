/**
 * Build a LIKE/ILIKE pattern that matches names containing `search` literally.
 *
 * `%` and `_` are wildcards in SQL patterns and `\` is the default escape
 * character in PostgreSQL, so all three are escaped before adding our own `%`.
 */
export function containsPattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, "\\$&")}%`;
}
