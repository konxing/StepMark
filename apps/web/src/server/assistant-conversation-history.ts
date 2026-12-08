import type { AssistantHistory } from "@stepmark/contracts";
import type { PrismaClient } from "@/generated/prisma/client";
import { ApiError } from "./security";

export const CONVERSATION_HISTORY_PAGE_SIZE = 64;
export const CONVERSATION_HISTORY_BYTES = 192 * 1024;
const CONTEXT_CHARS = 96000;
const CONTEXT_MESSAGE_CHARS = 16000;
const historyRef = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(user|assistant)$/iu;
type HistoryRow = { id: string; requestId: string; createdAt: Date; result: unknown };

export function conversationHistoryCursor(row: Pick<HistoryRow, "id" | "createdAt">) {
  return Buffer.from(JSON.stringify([row.createdAt.toISOString(), row.id])).toString("base64url");
}

export function parseConversationHistoryCursor(value: string | undefined) {
  if (value === undefined) return;
  try {
    if (value.length > 180 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error();
    const tuple: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(tuple) || tuple.length !== 2 || typeof tuple[0] !== "string" ||
      typeof tuple[1] !== "string" || !historyRef.test(`${tuple[1]}:user`)) throw new Error();
    const createdAt = new Date(tuple[0]);
    if (!Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== tuple[0]) throw new Error();
    return { createdAt, id: tuple[1] };
  } catch { throw new ApiError(400, "INVALID_HISTORY_CURSOR"); }
}

/** User materials fit the input limit; longer assistant prose keeps both ends with an explicit omission. */
function boundedContextText(text: string) {
  if (text.length <= CONTEXT_MESSAGE_CHARS) return text;
  const marker = "\n[较长回复的中间内容已省略]\n";
  const head = Math.floor((CONTEXT_MESSAGE_CHARS - marker.length) / 2);
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/u, "") + marker +
    text.slice(-(CONTEXT_MESSAGE_CHARS - marker.length - head)).replace(/^[\uDC00-\uDFFF]/u, "");
}

export function boundConversationContext(messages: AssistantHistory): AssistantHistory {
  const retained: AssistantHistory = [];
  let chars = 0;
  for (const message of [...messages].reverse()) {
    const text = boundedContextText(message.text.trim());
    if (!text) continue;
    if (retained.length >= 128 || chars + text.length > CONTEXT_CHARS) break;
    retained.unshift({ role: message.role, text });
    chars += text.length;
  }
  return retained;
}

function rowMessages(row: HistoryRow): AssistantHistory {
  const data = row.result as { userMessage?: string; reply?: string } | null;
  return data && typeof data.userMessage === "string" && typeof data.reply === "string"
    ? [{ role: "user", text: data.userMessage }, { role: "assistant", text: data.reply }] : [];
}

/** Resolve owner-scoped stable references to the complete saved original, never a client prefix. */
export async function readConversationContext(db: PrismaClient, userId: string,
  history: AssistantHistory = [], refs: readonly string[] = [], options: { asOf?: Date; excludeRequestId?: string } = {}): Promise<AssistantHistory> {
  const parsed = refs.flatMap(ref => {
    const match = historyRef.exec(ref);
    return match ? [{ id: match[1]!, role: match[2]! as "user" | "assistant" }] : [];
  });
  const rows = await db.assistantAction.findMany({
    where: { userId, intent: "conversation", createdAt: { lte: options.asOf ?? new Date() },
      requestId: { ...(parsed.length ? { in: parsed.map(ref => ref.id) } : {}),
        ...(options.excludeRequestId ? { not: options.excludeRequestId } : {}) } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: CONVERSATION_HISTORY_PAGE_SIZE,
    select: { id: true, requestId: true, createdAt: true, result: true }
  });
  if (parsed.length) {
    const originals = new Map(rows.flatMap(row => rowMessages(row).map(message => [`${row.requestId}:${message.role}`, message] as const)));
    const complete = parsed.flatMap(ref => {
      const original = originals.get(`${ref.id}:${ref.role}`);
      return original ? [original] : [];
    });
    // Unsaved client messages still belong to this request; referenced originals always win.
    const unsaved = history.filter(message => !complete.some(saved => saved.role === message.role &&
      (saved.text === message.text || saved.text.startsWith(message.text))));
    return boundConversationContext([...complete, ...unsaved]);
  }
  const saved = [...rows].reverse().flatMap(rowMessages);
  const unsaved = history.filter(message => !saved.some(original => original.role === message.role &&
    (original.text === message.text || original.text.startsWith(message.text))));
  return boundConversationContext([...saved, ...unsaved]);
}

export async function readConversationRows(db: PrismaClient, userId: string, before?: string) {
  const cursor = parseConversationHistoryCursor(before);
  return db.assistantAction.findMany({ where: { userId, intent: "conversation", ...(cursor ? {
    OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }]
  } : {}) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: CONVERSATION_HISTORY_PAGE_SIZE + 1,
  select: { id: true, requestId: true, result: true, createdAt: true } });
}
