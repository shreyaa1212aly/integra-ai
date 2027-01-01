export interface BulkSelectionOutcomeItem {
  meetingId: string;
  meetingName: string | null;
  outcome: "success" | "skipped" | "failed";
  code: string;
  reason: string | null;
}

export interface BulkSelectionBatchSummary {
  requestedCount: number;
  uniqueCount: number;
  duplicateCount: number;
  successCount: number;
  skippedCount: number;
  failedCount: number;
  items: BulkSelectionOutcomeItem[];
}

export function extractSelectedIds(
  rowSelection: Readonly<Record<string, boolean>>
): string[] {
  return Object.entries(rowSelection)
    .filter(([id, selected]) => Boolean(selected) && id.trim().length > 0)
    .map(([id]) => id);
}

export function countUpcomingSelected(
  selectedIds: readonly string[],
  visibleMeetings: ReadonlyArray<{ id: string; status: string }>
): number {
  const selectedSet = new Set(selectedIds);
  let count = 0;
  for (const meeting of visibleMeetings) {
    if (selectedSet.has(meeting.id) && meeting.status === "upcoming") {
      count += 1;
    }
  }
  return count;
}

/**
 * Reconcile row selection after a batch action finishes: removes items that
 * succeeded or no longer exist while keeping skipped/failed items selected if
 * any remain so users can review or act on blocked items, or clears selection
 * completely when nothing failed or was skipped.
 */
export function reconcileRowSelectionAfterBatch(
  currentSelection: Readonly<Record<string, boolean>>,
  result: Pick<
    BulkSelectionBatchSummary,
    "successCount" | "skippedCount" | "failedCount" | "items"
  >
): Record<string, boolean> {
  if (result.skippedCount === 0 && result.failedCount === 0) {
    return {};
  }

  const removableIds = new Set(
    result.items
      .filter((item) => item.outcome === "success" || item.code === "not_found")
      .map((item) => item.meetingId)
  );

  const next: Record<string, boolean> = {};
  for (const [id, selected] of Object.entries(currentSelection)) {
    if (selected && id.trim().length > 0 && !removableIds.has(id)) {
      next[id] = true;
    }
  }
  return next;
}

export function isBulkBarVisible(selectedIds: readonly string[]): boolean {
  return selectedIds.length > 0;
}

export function getSelectionResetKey(filters: {
  search: string;
  status: string | null;
  agentId: string | null;
  from: string | null;
  to: string | null;
  page: number;
}): string {
  return JSON.stringify([
    filters.search,
    filters.status ?? "",
    filters.agentId ?? "",
    filters.from ?? "",
    filters.to ?? "",
    filters.page,
  ]);
}

export function formatBulkSummaryMessage(
  action: "cancel" | "delete",
  result: Pick<
    BulkSelectionBatchSummary,
    "successCount" | "skippedCount" | "failedCount"
  >
): string {
  const verb = action === "cancel" ? "cancelled" : "deleted";
  return `${result.successCount} ${verb}, ${result.skippedCount} skipped, ${result.failedCount} failed`;
}
