export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  turnId?: string;
  kind?: "message" | "status" | "answer";
};

/** A slow history response may add older turns, never replace a newer local turn. */
export function mergeChatHistory<T extends ChatMessage>(current: T[], history: T[]): T[] {
  const merged = new Map(history.map(item => [item.id, item]));
  for (const item of current) merged.set(item.id, { ...merged.get(item.id), ...item });
  return [...merged.values()];
}

/** Stream, completion and receipt recovery share the same assistant message ID. */
export function upsertChatMessage<T extends ChatMessage>(messages: T[], message: T): T[] {
  const index = messages.findIndex(item => item.id === message.id);
  if (index === -1) return [...messages, message];
  return messages.map((item, position) => position === index ? { ...item, ...message } : item);
}

export function chatRequestHistory(messages: ChatMessage[]) {
  const selected: { role: "user" | "assistant"; text: string }[] = [];
  let characters = 0;
  for (const message of messages.slice().reverse()) {
    if (message.kind === "status" || message.kind === "answer" || message.id.endsWith(":receipt")) continue;
    const text = message.text.trim();
    if (!text) continue;
    if (text.length > 16000 || characters + text.length > 96000 || selected.length >= 128) break;
    selected.unshift({ role: message.role, text });
    characters += text.length;
  }
  return selected;
}
