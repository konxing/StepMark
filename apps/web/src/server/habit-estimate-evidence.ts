import { HABIT_CHAT_EVIDENCE_WEIGHT, type HabitProgress, type InitiationEvidence } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import { groundedChatInitiation, type ChatInitiationRow } from "./chat-automaticity";
import { habitSelfRatingEvidence, recentHabitSelfRatings } from "./habit-service";

/** Only grounded current-source interpretations can support a conversation
 * estimate. Legacy literal codes and free-standing AI labels remain excluded. */
export function conversationEstimateEvidence(rows: readonly ChatInitiationRow[], nowMs: number): InitiationEvidence[] {
  return rows.flatMap(row => {
    if (row.aiPromptVersion !== "conversation-intent-v1" || row.initiationLevel != null) return [];
    const grounded = groundedChatInitiation(row, nowMs);
    return grounded ? [{ atMs: grounded.atMs, recordedAtMs: row.createdAt?.getTime(), localDate: grounded.day, level: grounded.level as 0 | 1 | 2 | 3 | 4,
      source: "chat_coded" as const, confidence: HABIT_CHAT_EVIDENCE_WEIGHT }] : [];
  });
}

/** Bounded per-habit reads keep inferred notes from evicting direct ratings.
 * This performs no AI call and does not turn an interpretation into a self-rating. */
export async function readHabitEstimateEvidence(
  db: Pick<Prisma.TransactionClient, "habit">, userId: string, habitIds: readonly string[], nowMs = Date.now()
): Promise<Map<string, InitiationEvidence[]>> {
  if (!habitIds.length) return new Map();
  const where = { userId, archivedAt: null, id: { in: [...new Set(habitIds)] } };
  const [direct, conversation] = await Promise.all([
    db.habit.findMany({ where, select: { id: true, reflections: recentHabitSelfRatings } }),
    db.habit.findMany({ where, select: { id: true, reflections: {
      where: { initiationLevel: null, aiLevel: { not: null }, aiQuote: { not: null },
        aiPromptVersion: "conversation-intent-v1", aiStatus: "COMPLETED", aiConsent: true,
        event: { eligible: true, completed: true, occurredAt: { lte: new Date(nowMs) } } },
      orderBy: [{ event: { occurredAt: "desc" } }, { id: "desc" }], take: 120,
      select: { createdAt: true, note: true, aiQuote: true, aiLevel: true, initiationLevel: true, aiPromptVersion: true,
        event: { select: { occurredAt: true, opportunityKey: true } } }
    } } })
  ]);
  const evidence = new Map(direct.map(habit => [habit.id, habitSelfRatingEvidence(habit.reflections)]));
  for (const habit of conversation) evidence.set(habit.id,
    [...(evidence.get(habit.id) ?? []), ...conversationEstimateEvidence(habit.reflections, nowMs)]);
  return evidence;
}

export function habitEstimateStageLabel(progress: Pick<HabitProgress, "stage" | "inferredDays" | "evidenceStale">) {
  if (progress.inferredDays > 0 && progress.stage === "maintaining") return "根据对话估计趋稳";
  const label = { collecting_evidence: "积累证据", developing: "形成中", maintaining: "保持中",
    review_due: "待复查", needs_fresh_evidence: "待近期反馈" }[progress.stage];
  return progress.inferredDays > 0 ? `${label} · 含对话估计` : label;
}
