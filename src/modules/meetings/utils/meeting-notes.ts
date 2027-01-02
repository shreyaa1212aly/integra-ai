export type MeetingNoteWithTimestamp = {
  id: string;
  timestampMs: number | null;
  createdAt: Date | string;
  content?: string;
};

export function sortMeetingNotes<T extends MeetingNoteWithTimestamp>(
  notes: readonly T[]
): T[] {
  return [...notes].sort((a, b) => {
    const aCreatedAt =
      typeof a.createdAt === "string"
        ? new Date(a.createdAt).getTime()
        : a.createdAt.getTime();
    const bCreatedAt =
      typeof b.createdAt === "string"
        ? new Date(b.createdAt).getTime()
        : b.createdAt.getTime();
    if (a.timestampMs === null && b.timestampMs === null) {
      return aCreatedAt - bCreatedAt;
    }
    if (a.timestampMs === null) return 1;
    if (b.timestampMs === null) return -1;
    if (a.timestampMs !== b.timestampMs) {
      return a.timestampMs - b.timestampMs;
    }
    return aCreatedAt - bCreatedAt;
  });
}

export function formatNoteTimestamp(timestampMs: number | null): string | null {
  if (timestampMs === null) return null;
  const totalSeconds = Math.max(0, Math.floor(timestampMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
