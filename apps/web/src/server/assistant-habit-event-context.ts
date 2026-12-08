import type { PrismaClient } from "@/generated/prisma/client";
import { observationDay, recentHabitContext, type OwnedHabit } from "./assistant-command";
import type { AssistantHistory } from "@stepmark/contracts";
import { isOpportunityCorrection } from "./assistant-opportunity-identity";

export type AssistantHabitEventContext = {
  id: string; habitId: string; opportunityKey: string; revision: number;
  eligible: boolean; completed: boolean; sourceQuote?: string;
};

/** Only bounded, owned events for the stated day are offered as candidate references. */
export async function readAssistantHabitEventContext(
  db: PrismaClient, userId: string, localDate: string, message: string, habits: readonly OwnedHabit[], history: AssistantHistory = []
): Promise<AssistantHabitEventContext[]> {
  const named = habits.filter(habit => message.includes(habit.title));
  const target = named.length ? named : recentHabitContext(history, habits);
  if (target.length !== 1) return [];
  const day = /\d{4}-\d{2}-\d{2}/u.exec(message)?.[0] ??
    observationDay(localDate, message.includes("昨天") ? "yesterday" : "today");
  const rows = await db.habitEvent.findMany({ where: {
    habit: { userId, archivedAt: null }, habitId: target[0]!.id,
    ...(isOpportunityCorrection(message) ? {} : {
      OR: [{ opportunityKey: `daily:${day}` }, { opportunityKey: { startsWith: `session:${day}:` } }]
    })
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 12,
  select: { id:true, habitId:true, opportunityKey:true, revision:true, eligible:true, completed:true, context:true } });
  return rows.map(({ context, ...row }) => {
    const source = context && typeof context === "object" && !Array.isArray(context) && typeof context.sourceQuote === "string"
      ? context.sourceQuote : undefined;
    return { ...row, ...(source ? { sourceQuote: source.slice(0, 240) } : {}) };
  });
}
