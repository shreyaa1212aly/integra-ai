export function getAskAiHistory<T extends { id: string; text?: string }>(
  messages: readonly T[],
  currentMessageId: string
): T[] {
  // A newer message may already be present when the webhook runs.
  const currentIndex = messages.findIndex((message) => message.id === currentMessageId);
  const previous = currentIndex === -1 ? messages : messages.slice(0, currentIndex);

  return previous.filter((message) => message.text?.trim()).slice(-5);
}
