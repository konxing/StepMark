import type { PrismaClient } from "@/generated/prisma/client";
import { conversationalOpportunityKey, observationDay, recentHabitContext, type OwnedHabit, type ParsedAssistantCommand, type SafeAssistantCommand } from "./assistant-command";
import type { AssistantHistory } from "@stepmark/contracts";
import { isOpportunityCorrection } from "./assistant-opportunity-identity";
import type { AssistantRequest } from "./assistant-request";
import { declinesRecording } from "./recording-consent";

const dateOnlyCorrection = /^(?:其实|实际|更正一下[，,]?)是(昨天|今天)[。！!]?$/u;

/** Only the referenced preceding conversation's committed receipt can carry
 * an unnamed target forward. Neither a global recent event nor client metadata
 * can supply this identity. */
export async function readPreviousConversationHabit(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[], previousConversationRequestId?: string) {
  const ref = previousConversationRequestId ? `${previousConversationRequestId}:user`
    : body.historyRefs?.filter(value => value.endsWith(":user")).at(-1);
  const previousUser = body.history?.filter(turn => turn.role === "user").at(-1)?.text;
  if (body.responseMode !== "conversation" || !ref || !previousUser) return;
  const row = await db.assistantAction.findUnique({
    where: { userId_requestId: { userId, requestId: ref.slice(0, -5) } }, select: { intent: true, result: true }
  });
  const data = row?.result as { userMessage?: string; analysisReceipt?: {
    analysisIntent?: string; actionStatus?: string;
    conversationHabitContextSource?: string; goal?: unknown; progress?: unknown; workEvidenceAdded?: number;
    habitContext?: { habitId?: string; habitTitle?: string; eventId?: string };
    change?: { habitId?: string; habitTitle?: string; eventId?: string };
  } } | undefined;
  const receipt = data?.analysisReceipt;
  const validatedRetelling = receipt?.analysisIntent === "chat" && receipt.conversationHabitContextSource === "validated_retelling" &&
    receipt.habitContext?.eventId && !receipt.change && !receipt.progress;
  if (row?.intent !== "conversation" || data?.userMessage !== previousUser || !receipt ||
    receipt.actionStatus === "needs_clarification" || (!validatedRetelling &&
      !["record_opportunity", "record_reflection", "check_progress"].includes(receipt.analysisIntent ?? ""))) return;
  const context = receipt.habitContext ?? receipt.change;
  // A bare date cannot identify which of several writes to amend.
  if (dateOnlyCorrection.test(body.message.trim()) && (receipt.goal || receipt.workEvidenceAdded)) return;
  const habit = habits.find(habit => habit.id === context?.habitId && habit.title === context.habitTitle);
  if (!habit || habits.some(other => body.message.includes(other.title) && other.id !== habit.id)) return;
  return { ...habit, ...(context?.eventId ? { eventId: context.eventId } : {}) };
}

export type AssistantHabitEventContext = {
  id: string; habitId: string; opportunityKey: string; revision: number;
  eligible: boolean; completed: boolean; sourceQuote?: string; followsCompletion?: boolean;
};

/** A restatement is not new execution or a new feeling. This acknowledgement
 * requires both the exact committed prior receipt and this turn's owned event. */
export function validatedConversationRetelling(message: string,
  previous: (OwnedHabit & { eventId?: string }) | undefined, events: readonly AssistantHabitEventContext[]) {
  const simple = /^(?:我)?(?:刚才|刚刚|刚)(?:说|讲|提到)的(?:就)?是同一次[。！!]?$/.test(message.trim());
  if (!previous?.eventId || !/(?:同一(?:次|件)|那一次|那次|刚说的|刚才那)/u.test(message) ||
      (!simple && !/(?:不是|并非|没有|没)(?:又|另|再|新增|新的?)[^，,。！？!?；;]{0,10}(?:一次|做|完成)/u.test(message)) ||
      isOpportunityCorrection(message) ||
      /\d{4}-\d{2}-\d{2}|天|日|周|月|号|时间|感觉|感受|开始|启动|自然|顺手|提醒|犹豫|刻意|没(?:有)?(?:做|完成)|未(?:做|完成)|(?:并非|不是)(?:做|完成)|创建|建立|添加|目标|评分|评估|删除|取消|归档|如果|假如|[？?]/u.test(message)) return;
  const matching = events.filter(event => event.id === previous.eventId && event.habitId === previous.id && event.eligible && event.completed);
  if (matching.length !== 1) return;
  const event = matching[0]!;
  const day = /^(?:daily|session):(\d{4}-\d{2}-\d{2})(?::|$)/u.exec(event.opportunityKey)?.[1];
  if (!day) return;
  const mentionedKey = conversationalOpportunityKey(day, message);
  if (mentionedKey.startsWith("session:") && mentionedKey !== event.opportunityKey &&
      !event.opportunityKey.startsWith(mentionedKey + ":")) return;
  const reply = `已核对「${previous.title}」，说的是原来同一次记录，没有新增执行或感受。`;
  return { reply, analysisNotice: reply, analysisIntent: "chat" as const, change: null, progress: null,
    conversationHabitContextSource: "validated_retelling" as const,
    habitContext: { habitId: previous.id, habitTitle: previous.title, eventId: event.id } };
}

/** A short date correction supplies no new outcome. Only a committed, still-completed
 * event referenced by the previous conversation can supply it. */
export function groundConversationDateCorrection(command: SafeAssistantCommand, candidate: ParsedAssistantCommand,
  message: string, previous: (OwnedHabit & { eventId?: string }) | undefined,
  events: readonly AssistantHabitEventContext[]): SafeAssistantCommand {
  const day = dateOnlyCorrection.exec(message.trim())?.[1];
  if (!day) return command;
  const matching = events.filter(item => item.habitId === previous?.id && item.id === previous?.eventId &&
    item.completed && item.eligible && /^(?:daily|session):\d{4}-\d{2}-\d{2}(?::|$)/u.test(item.opportunityKey));
  const event = matching[0];
  if (!previous || !event || matching.length !== 1 || (candidate.habitId && candidate.habitId !== previous.id) ||
      (candidate.eventId && candidate.eventId !== event.id) || (candidate.status && candidate.status !== "done") ||
      !["chat", "clarify", "record_opportunity"].includes(candidate.intent)) {
    return { ...command, intent: "clarify", target: null, reply: "你想更正哪项习惯的哪一次记录？" };
  }
  return { ...command, intent: "record_opportunity", target: previous, habitId: previous.id,
    eventId: event.id, opportunityRelation: "correct", status: "done", when: day === "昨天" ? "yesterday" : "today",
    occurredOn: null, quote: null, initiationLevel: null, reply: "", requestRefit: false,
    dateCorrection: { id: event.id, key: event.opportunityKey, revision: event.revision } };
}

export function requireHabitRecordingConsent(command: SafeAssistantCommand, enabled: boolean, message: string): SafeAssistantCommand {
  if (command.intent !== "record_opportunity" && command.intent !== "record_reflection") return command;
  if (enabled && !declinesRecording(message)) return command;
  return { ...command, intent: "clarify", target: null, requestRefit: false,
    reply: enabled ? "已按你的要求跳过这次习惯记录。" : "本次没有开启成长证据记录，未保存习惯执行或感受。" };
}

/** Bounded owned events for the stated day, plus an exact prior-turn completion. */
export async function readAssistantHabitEventContext(
  db: PrismaClient, userId: string, localDate: string, message: string, habits: readonly OwnedHabit[], history: AssistantHistory = [],
  previousEventId?: string
): Promise<AssistantHabitEventContext[]> {
  const named = habits.filter(habit => message.includes(habit.title));
  let target = named.length ? named : recentHabitContext(history, habits);
  let previousUserIndex = history.length - 1;
  while (previousUserIndex >= 0 && history[previousUserIndex]?.role !== "user") previousUserIndex--;
  const previousUser = history[previousUserIndex]?.text;
  const followsUndatedReply = !/\d{4}-\d{2}-\d{2}|今天|昨天|刚才|刚刚/u.test(message) && Boolean(previousUser);
  // An anonymous completion can itself follow the unique conversation target.
  // Look back across only that one user turn; the exact completed source below
  // must prove the link before it can authorize the subsequent feeling.
  if (!target.length && followsUndatedReply)
    target = recentHabitContext(history.slice(0, previousUserIndex), habits);
  if (target.length !== 1) return [];
  const day = /\d{4}-\d{2}-\d{2}/u.exec(message)?.[0] ??
    observationDay(localDate, message.includes("昨天") ? "yesterday" : "today");
  const rows = await db.habitEvent.findMany({ where: {
    habit: { userId, archivedAt: null }, habitId: target[0]!.id,
    ...(isOpportunityCorrection(message) ? {} : {
      OR: [{ opportunityKey: `daily:${day}` }, { opportunityKey: { startsWith: `session:${day}:` } },
        ...(followsUndatedReply && !previousEventId ? [{ context: { path: ["sourceQuote"], equals: previousUser! } }] : []),
        ...(previousEventId && (followsUndatedReply || /同一次|那一次/u.test(message)) ? [{ id: previousEventId }] : [])]
    })
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 12,
  select: { id:true, habitId:true, opportunityKey:true, revision:true, eligible:true, completed:true, context:true } });
  // Identical words can describe real completions on different days. A verified
  // receipt supersedes text matching, even when its event is no longer available.
  const priorCompletions = rows.filter(row => row.completed && row.eligible && (previousEventId
    ? row.id === previousEventId
    : rows.length < 12 && row.context && typeof row.context === "object" && !Array.isArray(row.context) &&
      row.context.sourceQuote === previousUser));
  return rows.map(({ context, ...row }) => {
    const source = context && typeof context === "object" && !Array.isArray(context) && typeof context.sourceQuote === "string"
      ? context.sourceQuote : undefined;
    return { ...row, ...(source ? { sourceQuote: source.slice(0, 240) } : {}),
      ...(followsUndatedReply && priorCompletions.length === 1 && priorCompletions[0]!.id === row.id
        ? { followsCompletion: true } : {}) };
  });
}

export function completedConversationHabit(events: readonly AssistantHabitEventContext[]) {
  const matching = events.filter(event => event.eligible && event.completed && event.followsCompletion);
  return matching.length === 1 ? matching[0]!.habitId : undefined;
}

/** A feeling never proves execution. Require a completed, owned event from
 * the prior receipt or, absent that reference, its unique full source quote. */
export function groundConversationReflectionEvent(command: SafeAssistantCommand, events: readonly AssistantHabitEventContext[]) {
  if (command.intent !== "record_reflection" || !command.target || command.when || command.occurredOn) return command;
  const matching = events.filter(event => event.habitId === command.target!.id && event.eligible && event.completed && event.followsCompletion);
  if (matching.length !== 1 || (command.eventId && command.eventId !== matching[0]!.id)) return command;
  const event = matching[0]!;
  const day = /^(?:daily|session):(\d{4}-\d{2}-\d{2})(?::|$)/u.exec(event.opportunityKey)?.[1];
  return day ? { ...command, reflectionEvent: { id: event.id, day } } : command;
}
