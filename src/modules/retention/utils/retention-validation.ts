export const AUDIT_PAGE_SIZE = 25;
export const AUDIT_FETCH_LIMIT = 100;

/**
 * Resolves the UI retention day selector + custom input into a validated number
 * or `null` ("never"). Returns `NaN` for empty, non-numeric, or fractional
 * inputs so the caller rejects them instead of silently truncating.
 */
export function resolveRetentionDays(
  mode: string,
  custom: string
): number | null {
  if (mode === "never") return null;
  if (mode !== "custom") {
    const preset = Number(mode);
    return Number.isInteger(preset) ? preset : NaN;
  }

  const trimmed = custom.trim();
  if (!trimmed) return NaN;

  const parsed = Number(trimmed);
  return Number.isInteger(parsed) ? parsed : NaN;
}

export function paginateAuditEntries<T>(
  entries: readonly T[],
  page: number,
  pageSize: number = AUDIT_PAGE_SIZE
): {
  items: T[];
  page: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
  totalCount: number;
  mayBeTruncated: boolean;
} {
  const totalCount = entries.length;
  const safePageSize = Math.max(1, Math.trunc(pageSize));
  const totalPages = Math.max(1, Math.ceil(totalCount / safePageSize));
  const clampedPage = Math.min(Math.max(1, Math.trunc(page)), totalPages);
  const start = (clampedPage - 1) * safePageSize;
  const items = entries.slice(start, start + safePageSize);

  return {
    items,
    page: clampedPage,
    totalPages,
    startIndex: totalCount === 0 ? 0 : start + 1,
    endIndex: start + items.length,
    totalCount,
    mayBeTruncated: totalCount >= AUDIT_FETCH_LIMIT,
  };
}
