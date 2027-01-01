import type { StreamAssetDeleter } from "./deletion-executor";
import {
  extractStreamSessionFromTranscriptionUrl,
  isStreamNotFoundError,
} from "./policy-logic";

export interface StreamCallClientLike {
  listTranscriptions(): Promise<{
    transcriptions?: Array<{
      filename?: string | null;
      url?: string | null;
      session_id?: string | null;
    }>;
  }>;
  listRecordings(): Promise<{
    recordings?: Array<{
      session_id?: string | null;
      filename?: string | null;
    }>;
  }>;
  get(): Promise<{ call: { session?: { id?: string | null } | null } }>;
  deleteTranscription(params: {
    session: string;
    filename: string;
  }): Promise<unknown>;
  deleteRecording(params: {
    session: string;
    filename: string;
  }): Promise<unknown>;
  delete(params: { hard: boolean }): Promise<unknown>;
}

export interface StreamAssetClients {
  getCall(meetingId: string): StreamCallClientLike;
  deleteChatChannel(meetingId: string): Promise<unknown>;
}

function requireNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createStreamAssetDeleterWithClients(
  clients: StreamAssetClients
): StreamAssetDeleter {
  return {
    async deleteTranscriptions(meetingId: string) {
      const call = clients.getCall(meetingId);
      let transcriptions: Array<{
        filename?: string | null;
        url?: string | null;
        session_id?: string | null;
      }> = [];
      let fallbackSessionId: string | null = null;

      try {
        const listed = await call.listTranscriptions();
        transcriptions = listed.transcriptions ?? [];
      } catch (error) {
        if (isStreamNotFoundError(error)) {
          return { deletedCount: 0 };
        }
        throw error;
      }

      if (transcriptions.length === 0) {
        return { deletedCount: 0 };
      }

      let deletedCount = 0;
      for (const item of transcriptions) {
        let session =
          requireNonEmptyString(item.session_id) ??
          extractStreamSessionFromTranscriptionUrl(item.url ?? "");

        if (!session) {
          if (fallbackSessionId === null) {
            try {
              const callDetails = await call.get();
              fallbackSessionId = callDetails.call.session?.id?.trim() ?? "";
            } catch (error) {
              if (!isStreamNotFoundError(error)) throw error;
              fallbackSessionId = "";
            }
          }
          session = fallbackSessionId || null;
        }

        const filename = requireNonEmptyString(item.filename);
        if (!session || !filename) {
          throw new Error(
            `Unable to determine Stream session for transcription "${filename || "unknown"}"`
          );
        }

        try {
          await call.deleteTranscription({
            session,
            filename,
          });
          deletedCount += 1;
        } catch (error) {
          if (isStreamNotFoundError(error)) {
            continue;
          }
          throw error;
        }
      }

      return { deletedCount };
    },

    async deleteRecordings(meetingId: string) {
      const call = clients.getCall(meetingId);
      let recordings: Array<{
        session_id?: string | null;
        filename?: string | null;
      }> = [];

      try {
        const listed = await call.listRecordings();
        recordings = listed.recordings ?? [];
      } catch (error) {
        if (isStreamNotFoundError(error)) {
          return { deletedCount: 0 };
        }
        throw error;
      }

      if (recordings.length === 0) {
        return { deletedCount: 0 };
      }

      let deletedCount = 0;
      for (const rec of recordings) {
        const session = requireNonEmptyString(rec.session_id);
        const filename = requireNonEmptyString(rec.filename);

        if (!session || !filename) {
          throw new Error(
            `Unable to determine Stream session or filename for recording "${filename || "unknown"}"`
          );
        }

        try {
          await call.deleteRecording({
            session,
            filename,
          });
          deletedCount += 1;
        } catch (error) {
          if (isStreamNotFoundError(error)) {
            continue;
          }
          throw error;
        }
      }

      return { deletedCount };
    },

    async deleteChatChannel(meetingId: string) {
      try {
        await clients.deleteChatChannel(meetingId);
        return { deleted: true };
      } catch (error) {
        if (isStreamNotFoundError(error)) {
          return { deleted: false };
        }
        throw error;
      }
    },

    async deleteCall(meetingId: string) {
      try {
        const call = clients.getCall(meetingId);
        await call.delete({ hard: true });
        return { deleted: true };
      } catch (error) {
        if (isStreamNotFoundError(error)) {
          return { deleted: false };
        }
        throw error;
      }
    },
  };
}
