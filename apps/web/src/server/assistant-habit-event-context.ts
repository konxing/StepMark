import type { PrismaClient } from "@/generated/prisma/client";
import { observationDay, recentHabitContext, type OwnedHabit, type SafeAssistantCommand } from "./assistant-command";
import type { AssistantHistory } from "@stepmark/contracts";
import { isOpportunityCorrection } from "./assistant-opportunity-identity";
import type { AssistantRequest } from "./assistant-request";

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
    habitContext?: { habitId?: string; habitTitle?: string; eventId?: string };
    change?: { habitId?: string; habitTitle?: string; eventId?: string };
  } } | undefined;
  const receipt = data?.analysisReceipt;
  if (row?.intent !== "conversation" || data?.userMessage !== previousUser || !receipt ||
    receipt.actionStatus === "needs_clarification" || !["record_opportunity", "record_reflection", "check_progress"].includes(receipt.analysisIntent ?? "")) return;
  const context = receipt.habitContext ?? receipt.change;
  const habit = habits.find(habit => habit.id === context?.habitId && habit.title === context.habitTitle);
  if (!habit || habits.some(other => body.message.includes(other.title) && other.id !== habit.id)) return;
  return { ...habit, ...(context?.eventId ? { eventId: context.eventId } : {}) };
}

export type AssistantHabitEventContext = {
  id: string; habitId: string; opportunityKey: string; revision: number;
  eligible: boolean; completed: boolean; sourceQuote?: string; followsCompletion?: boolean;
};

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
        ...(followsUndatedReply ? [{ context: { path: ["sourceQuote"], equals: previousUser! } },
          ...(previousEventId ? [{ id: previousEventId }] : [])] : [])]
    })
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 12,
  select: { id:true, habitId:true, opportunityKey:true, revision:true, eligible:true, completed:true, context:true } });
  const priorCompletions = rows.filter(row => row.completed && row.eligible && row.context &&
    typeof row.context === "object" && !Array.isArray(row.context) &&
    (row.context.sourceQuote === previousUser || row.id === previousEventId));
  return rows.map(({ context, ...row }) => {
    const source = context && typeof context === "object" && !Array.isArray(context) && typeof context.sourceQuote === "string"
      ? context.sourceQuote : undefined;
    return { ...row, ...(source ? { sourceQuote: source.slice(0, 240) } : {}),
      ...(followsUndatedReply && rows.length < 12 && priorCompletions.length === 1 && priorCompletions[0]!.id === row.id
        ? { followsCompletion: true } : {}) };
  });
}

export function completedConversationHabit(events: readonly AssistantHabitEventContext[]) {
  const matching = events.filter(event => event.eligible && event.completed && event.followsCompletion);
  return matching.length === 1 ? matching[0]!.habitId : undefined;
}

/** A feeling never proves execution. This proof requires the actual owned,
 * completed event whose full source quote is the preceding user turn. */
export function groundConversationReflectionEvent(command: SafeAssistantCommand, events: readonly AssistantHabitEventContext[]) {
  if (command.intent !== "record_reflection" || !command.target || command.when || command.occurredOn) return command;
  const matching = events.filter(event => event.habitId === command.target!.id && event.eligible && event.completed && event.followsCompletion);
  if (matching.length !== 1 || (command.eventId && command.eventId !== matching[0]!.id)) return command;
  const event = matching[0]!;
  const day = /^(?:daily|session):(\d{4}-\d{2}-\d{2})(?::|$)/u.exec(event.opportunityKey)?.[1];
  return day ? { ...command, reflectionEvent: { id: event.id, day } } : command;
}
