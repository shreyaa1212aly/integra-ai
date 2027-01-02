"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookmarkIcon, PencilIcon, TrashIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/hooks/use-confirm";
import { useTRPC } from "@/trpc/client";
import {
  MEETING_NOTE_CONTENT_MAX_LENGTH,
  meetingNoteCreateSchema,
  meetingNoteUpdateSchema,
} from "../../schemas";
import { formatNoteTimestamp, sortMeetingNotes } from "../../utils/meeting-notes";

interface Props {
  meetingId: string;
  currentTimeMs: number | null;
  onTimestampClick: (timestampMs: number) => void;
}

export function MeetingNotesPanel({
  meetingId,
  currentTimeMs,
  onTimestampClick,
}: Props) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");

  const notesQuery = useQuery(
    trpc.meetings.listNotes.queryOptions({ meetingId })
  );

  const refreshNotes = () =>
    queryClient.invalidateQueries(
      trpc.meetings.listNotes.queryOptions({ meetingId })
    );

  const createNote = useMutation(
    trpc.meetings.createNote.mutationOptions({
      onSuccess: async () => {
        setDraft("");
        await refreshNotes();
        toast.success("Note added");
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const updateNote = useMutation(
    trpc.meetings.updateNote.mutationOptions({
      onSuccess: async () => {
        setEditingId(null);
        await refreshNotes();
        toast.success("Note updated");
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const deleteNote = useMutation(
    trpc.meetings.deleteNote.mutationOptions({
      onSuccess: async () => {
        await refreshNotes();
        toast.success("Note deleted");
      },
      onError: (error) => toast.error(error.message),
    })
  );

  const [DeleteConfirmation, confirmDelete] = useConfirm(
    "Delete this note?",
    "This personal meeting note will be permanently removed."
  );

  const handleCreate = () => {
    const parsed = meetingNoteCreateSchema.safeParse({
      meetingId,
      timestampMs: currentTimeMs === null ? null : Math.round(currentTimeMs),
      content: draft,
    });
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Invalid note");
      return;
    }
    createNote.mutate(parsed.data);
  };

  const handleUpdate = (id: string) => {
    const parsed = meetingNoteUpdateSchema.safeParse({
      id,
      meetingId,
      content: editingContent,
    });
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Invalid note");
      return;
    }
    updateNote.mutate(parsed.data);
  };

  const handleDelete = async (id: string) => {
    if (!(await confirmDelete())) return;
    deleteNote.mutate({ id, meetingId });
  };

  const sortedNotes = sortMeetingNotes(notesQuery.data ?? []);

  return (
    <div className="rounded-lg border bg-white p-4">
      <DeleteConfirmation />
      <div className="mb-4">
        <h3 className="text-lg font-medium">Meeting notes</h3>
        <p className="text-sm text-muted-foreground">
          Add personal takeaways and bookmarks for this recording.
        </p>
      </div>

      <div className="mb-5 rounded-md border p-3">
        <Textarea
          value={draft}
          disabled={createNote.isPending}
          maxLength={MEETING_NOTE_CONTENT_MAX_LENGTH}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Write a note..."
          aria-label="New meeting note"
        />
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {draft.length}/{MEETING_NOTE_CONTENT_MAX_LENGTH}
            {currentTimeMs !== null
              ? ` · Bookmark ${formatNoteTimestamp(Math.round(currentTimeMs))}`
              : " · No timestamp"}
          </span>
          <Button
            type="button"
            size="sm"
            disabled={createNote.isPending || draft.trim().length === 0}
            onClick={handleCreate}
          >
            <BookmarkIcon className="size-4" aria-hidden="true" />
            Capture note
          </Button>
        </div>
      </div>

      {notesQuery.isPending ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          Loading notes...
        </p>
      ) : notesQuery.isError ? (
        <p className="py-8 text-center text-sm text-red-600" role="alert">
          Could not load meeting notes.
        </p>
      ) : sortedNotes.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          No notes yet.
        </p>
      ) : (
        <div className="space-y-3">
          {sortedNotes.map((note) => (
            <div key={note.id} className="rounded-md border p-3">
              {editingId === note.id ? (
                <div>
                  <Textarea
                    value={editingContent}
                    disabled={updateNote.isPending}
                    maxLength={MEETING_NOTE_CONTENT_MAX_LENGTH}
                    onChange={(event) => setEditingContent(event.target.value)}
                    aria-label={`Edit note ${note.id}`}
                  />
                  <div className="mt-2 flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={updateNote.isPending}
                      onClick={() => setEditingId(null)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        updateNote.isPending ||
                        editingContent.trim().length === 0
                      }
                      onClick={() => handleUpdate(note.id)}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="mb-2 flex items-start justify-between gap-2">
                    {note.timestampMs !== null ? (
                      <Button
                        type="button"
                        variant="link"
                        className="h-auto p-0 text-blue-700"
                        onClick={() => onTimestampClick(note.timestampMs!)}
                      >
                        {formatNoteTimestamp(note.timestampMs)}
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        Untimed note
                      </span>
                    )}
                    <div className="flex gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="Edit note"
                        onClick={() => {
                          setEditingId(note.id);
                          setEditingContent(note.content ?? "");
                        }}
                      >
                        <PencilIcon className="size-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="Delete note"
                        disabled={deleteNote.isPending}
                        onClick={() => void handleDelete(note.id)}
                      >
                        <TrashIcon className="size-4" />
                      </Button>
                    </div>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm">
                    {note.content ?? ""}
                  </p>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
