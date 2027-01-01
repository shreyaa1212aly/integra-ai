import { streamChat } from "@/lib/stream-chat";
import { streamVideo } from "@/lib/stream-video";

import type { StreamAssetDeleter } from "./deletion-executor";
import {
  createStreamAssetDeleterWithClients,
  type StreamAssetClients,
} from "./stream-assets-logic";

export * from "./stream-assets-logic";

const defaultClients: StreamAssetClients = {
  getCall(meetingId: string) {
    return streamVideo.video.call("default", meetingId);
  },
  deleteChatChannel(meetingId: string) {
    const channel = streamChat.channel("messaging", meetingId);
    return channel.delete({ hard_delete: true });
  },
};

export function createStreamAssetDeleter(
  clients: StreamAssetClients = defaultClients
): StreamAssetDeleter {
  return createStreamAssetDeleterWithClients(clients);
}
