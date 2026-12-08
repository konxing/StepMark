import type { Prisma } from "@/generated/prisma/client";
import { calculateHabitProgress } from "@stepmark/core";
import {
  assistantObservedDay,
  conversationalOpportunityKey,
  directInitiationEvidence,
  verifiedInitiationEvidence,
  type SafeAssistantCommand
} from "./assistant-command";
import { readChatAutomaticity } from "./chat-automaticity";
import { enqueueHabitEvidenceResearch, enqueueHabitFitCheck } from "./model-fit/enqueue";
import {
  habitSelfRatingEvidence,
  MAX_ACTIVE_HABITS,
  readHabitOpportunityCounts,
  recentHabitSelfRatings
} from "./habit-service";
import { ApiError } from "./security";
import { refreshHabitAbilityPractice, replaceHabitAbilityLinks } from "./habit-training-evidence";
import { createGoal } from "./goals/plan";
import { refreshHabitShadowSnapshot } from "./quant-snapshots";
import { invalidateHabitPredictionEvidence } from "./prediction-record-service";

export type AssistantHabitResult = {
  reply: string;
  change: null | {
    kind: "habit_created" | "opportunity_recorded" | "reflection_recorded";
    habitId: string;
    habitTitle: string;
  };
  progress: null | {
    habitId: string;
    percent: number;
    repetitions: number;
    evidenceStale: boolean;
  };
};

type HabitAction = {
  tx: Prisma.TransactionClient;
  userId: string;
  localDate: string;
  command: SafeAssistantCommand;
  message: string;
  model: string;
};

export async function executeAssistantHabitAction(
  action: HabitAction
): Promise<AssistantHabitResult | null> {
  const { command } = action;
  if (command.intent === "create_habit") return createHabit(action);
  if (!command.target) return null;

  switch (command.intent) {
    case "record_opportunity":
      return recordOpportunity(action, command.target.id);
    case "record_reflection":
      return recordReflection(action, command.target.id);
    case "check_progress":
      return checkProgress(action, command.target.id);
    default:
      return null;
  }
}

async function createHabit({ tx, userId, command }: HabitAction): Promise<AssistantHabitResult> {
  const existing = await tx.habit.findFirst({
    where: {
      userId,
      archivedAt: null,
      title: command.title!,
      action: command.action!,
      createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) }
    },
    select: { id: true, title: true }
  });
  if (!existing) {
    const count = await tx.habit.count({ where: { userId, archivedAt: null } });
    if (count >= MAX_ACTIVE_HABITS) throw new ApiError(409, "HABIT_QUOTA_EXCEEDED");
  }
  const created =
    existing ??
    (await tx.habit.create({
      data: { userId, title: command.title!, action: command.action!, cue: command.cue },
      select: { id: true, title: true }
    }));
  const plan = command.habitPlan;
  if (plan) {
    await replaceHabitAbilityLinks(tx, userId, created.id, [{ abilityCode: plan.abilityCode, subdimension: plan.subdimension,
      referenceScope: plan.referenceScope, reason: plan.mechanism.slice(0, 200) }]);
    const constructCode = `ability.${plan.abilityCode}`;
    const association = await tx.habitAssociation.findUniqueOrThrow({
      where: { habitId_constructCode: { habitId: created.id, constructCode } }, select: { context: true }
    });
    const context = association.context && typeof association.context === "object" && !Array.isArray(association.context) ? association.context : {};
    await tx.habitAssociation.update({ where: { habitId_constructCode: { habitId: created.id, constructCode } },
      data: { context: { ...context, plan: { minimumAction: plan.minimumAction, frequency: plan.frequency,
        feedback: plan.feedback, adjustment: plan.adjustment } } } });
    const previousGoal = await tx.goal.findFirst({ where: { userId, title: plan.goalTitle, archivedAt: null,
      status: { notIn: ["COMPLETED", "CANCELLED", "ARCHIVED"] } }, select: { id: true, title: true } });
    const goal = previousGoal ?? await createGoal(tx, userId, { title: plan.goalTitle, goalType: "learning", progressMode: "open",
      status: "ACTIVE", description: plan.mechanism, completionCriterion: plan.feedback }, "assistant");
    if (!await tx.goalLink.findFirst({ where: { goalId: goal.id, targetType: "habit", targetId: created.id } })) {
      await tx.goalLink.create({ data: { goalId: goal.id, targetType: "habit", targetId: created.id, role: "supports" } });
    }
    await tx.goal.update({ where: { id: goal.id }, data: { nextAction: plan.minimumAction } });
  }
  return {
    reply: existing
      ? "相同的习惯近期已经建立，没有重复创建。"
      : `已建立「${created.title}」${plan ? `，并关联成长目标「${plan.goalTitle}」` : ""}。以后直接告诉我实际执行和感受即可。`,
    change: { kind: "habit_created", habitId: created.id, habitTitle: created.title },
    progress: null
  };
}

async function findActiveHabit(tx: Prisma.TransactionClient, userId: string, habitId: string) {
  const habit = await tx.habit.findFirst({
    where: { id: habitId, userId, archivedAt: null },
    select: { id: true, title: true }
  });
  if (!habit) throw new ApiError(404, "HABIT_NOT_FOUND");
  return habit;
}

async function recordOpportunity(
  { tx, userId, command, localDate, message, model }: HabitAction,
  habitId: string
): Promise<AssistantHabitResult> {
  const habit = await findActiveHabit(tx, userId, habitId);
  const day = assistantObservedDay(localDate, command);
  const eligible = command.status !== "no_cue";
  const completed = command.status === "done";
  const opportunityKey = conversationalOpportunityKey(day, message);
  const where = { habitId_opportunityKey: { habitId: habit.id, opportunityKey } };
  let existing = await tx.habitEvent.findUnique({ where, include: { reflection: { select: { id: true } } } });
  let corrected = false;

  if (existing && (existing.completed !== completed || existing.eligible !== eligible)) {
    if (/(?:更正|纠正|刚才记错|之前记错|实际|其实)/u.test(message)) {
      const outcomeState = completed ? "DONE" : eligible ? "MISSED" : "NO_CUE";
      const updated = await tx.habitEvent.updateMany({ where: { id: existing.id, revision: existing.revision,
        habit: { userId, archivedAt: null } }, data: { eligible, completed, outcomeState, revision: { increment: 1 } } });
      if (updated.count !== 1) throw new ApiError(409, "STALE_OPPORTUNITY_REVISION");
      await tx.habitEventCorrection.create({ data: { eventId: existing.id, revision: existing.revision + 1,
        previousEligible: existing.eligible, previousCompleted: existing.completed,
        updatedEligible: eligible, updatedCompleted: completed, previousOutcomeState: existing.outcomeState,
        updatedOutcomeState: outcomeState, source: "assistant" } });
      await invalidateHabitPredictionEvidence(tx, { userId, habitId, evidenceId: existing.reflection?.id ?? existing.id,
        previousAtMs: existing.occurredAt.getTime(), reason: "evidence_corrected" });
      await refreshHabitShadowSnapshot({ db: tx, userId, habitId, invalidateParameters: true });
      await refreshHabitAbilityPractice(tx, userId, habitId);
      existing = { ...existing, eligible, completed, outcomeState, revision: existing.revision + 1 };
      corrected = true;
    } else {
      return {
        reply: `${day} 的「${habit.title}」已有不同状态。请说明要“更正”哪次执行，我会保留审计历史。`,
        change: null,
        progress: null
      };
    }
  }

  const event = existing ?? await tx.habitEvent.create({
    data: {
      habitId: habit.id,
      opportunityKey,
      eligible,
      completed,
      occurredAt: day === localDate ? new Date() : new Date(day + "T12:00:00.000Z"),
      source: "assistant",
      contextTag: opportunityKey.startsWith("session:") ? opportunityKey.split(":").slice(2).join(":") : null,
      outcomeState: completed ? "DONE" : eligible ? "MISSED" : "NO_CUE"
    },
    select: { id: true }
  });

  const evidence = completed ? verifiedInitiationEvidence(command, message) : null;
  const directEvidence = completed ? directInitiationEvidence(message) : null;
  let change: AssistantHabitResult["change"] = existing && !corrected
    ? null
    : { kind: "opportunity_recorded", habitId: habit.id, habitTitle: habit.title };
  if (
    (evidence || directEvidence) &&
    (!existing ||
      !(await tx.habitReflection.findUnique({
        where: { eventId: existing.id },
        select: { id: true }
      })))
  ) {
    await tx.habitReflection.create({
      data: {
        habitId: habit.id,
        eventId: event.id,
        ...assistantReflectionData(message, model, evidence, directEvidence)
      }
    });
    change = { kind: "reflection_recorded", habitId: habit.id, habitTitle: habit.title };
    if (!command.requestRefit) await enqueueHabitFitCheck(tx, {
      userId,
      habitId: habit.id,
      source: "new_evidence",
      scope: `day:${day}`
    });
  }

  if (!existing || corrected || change?.kind === "reflection_recorded") {
    await enqueueHabitEvidenceResearch(tx, {
      userId,
      habitId: habit.id,
      source: "new_evidence"
    });
  }
  const state = completed ? "已执行" : eligible ? "有机会但未执行" : "没有出现触发情境";
  return {
    reply: `${corrected ? "已更正" : existing ? "已核对已有记录" : "已记录"}「${habit.title}」${day}${opportunityKey.startsWith("session:") ? " 本次独立机会" : ""}，${state}。`,
    change,
    progress: null
  };
}

async function recordReflection(
  { tx, userId, command, localDate, message, model }: HabitAction,
  habitId: string
): Promise<AssistantHabitResult> {
  const habit = await findActiveHabit(tx, userId, habitId);
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const count = await tx.habitReflection.count({
    where: { habitId: habit.id, createdAt: { gte: start } }
  });
  if (count >= 20) throw new ApiError(429, "REFLECTION_DAILY_LIMIT");

  // A present-tense self-report is observed today, but only an explicit event date can bind a completion.
  const eventDay = command.when || command.occurredOn ? assistantObservedDay(localDate, command) : null;
  const day = eventDay ?? localDate;
  const event = eventDay
    ? await tx.habitEvent.findUnique({
        where: { habitId_opportunityKey: { habitId: habit.id, opportunityKey: conversationalOpportunityKey(eventDay, message) } },
        select: { id: true, completed: true }
      })
    : null;
  const existingReflection = event?.completed
    ? await tx.habitReflection.findUnique({
        where: { eventId: event.id },
        select: { id: true }
      })
    : null;
  const evidence = verifiedInitiationEvidence(command, message);
  const directEvidence = directInitiationEvidence(message);
  const linkedEventId = event?.completed && !existingReflection ? event.id : null;

  const created = await tx.habitReflection.create({
    data: {
      habitId: habit.id,
      eventId: linkedEventId,
      observedAt: day ? (day === localDate ? new Date() : new Date(day + "T12:00:00Z")) : null,
      timePrecision: day ? "day" : "unknown",
      contextQuote: command.cue && message.includes(command.cue) ? command.cue : null,
      ...assistantReflectionData(message, model, evidence, directEvidence)
    },
    select: { id: true }
  });
  if (directEvidence || (linkedEventId && evidence)) {
    if (!command.requestRefit) await enqueueHabitFitCheck(tx, {
      userId,
      habitId: habit.id,
      source: "new_evidence",
      scope: `reflection:${created.id}`
    });
    await enqueueHabitEvidenceResearch(tx, {
      userId,
      habitId: habit.id,
      source: "new_evidence"
    });
  }

  const linkage = eventDay
    ? event?.completed
      ? "已核对对应日期的完成记录。"
      : "该日期没有对应的完成记录，感受没有强行关联事件。"
    : "没有明确日期，感受不会自动绑定今天的完成记录。";
  const reply = directEvidence
    ? `已保存你对「${habit.title}」的原话感受，并纳入本人自然启动记录。`
    : evidence
    ? `已记录「${habit.title}」的感受。AI 根据你的原话暂定自然启动等级 ${evidence.level}/4；这只是待校验的解释，不是你亲自选择的评分。`
    : `已保存「${habit.title}」的原话感受。由于缺少明确依据，AI 没有擅自给出自然启动评分。`;
  return {
    reply: reply + linkage,
    change: { kind: "reflection_recorded", habitId: habit.id, habitTitle: habit.title },
    progress: null
  };
}

function assistantReflectionData(
  message: string,
  model: string,
  evidence: ReturnType<typeof verifiedInitiationEvidence>,
  directEvidence: ReturnType<typeof directInitiationEvidence>
) {
  return {
    note: message.slice(0, 600),
    sourceQuote: directEvidence?.quote ?? evidence?.quote ?? null,
    initiationLevel: directEvidence?.level ?? null,
    aiConsent: true,
    aiStatus: "COMPLETED" as const,
    aiLevel: directEvidence ? null : evidence?.level ?? null,
    aiConfidence: evidence?.confidence ?? null,
    aiQuote: directEvidence ? null : evidence?.quote ?? null,
    aiModelId: model.slice(0, 100),
    aiPromptVersion: directEvidence ? "literal-self-report-v1" : "conversation-intent-v1",
    reviewStatus: directEvidence ? "user_confirmed" : "provisional",
    reviewedAt: new Date()
  };
}

async function checkProgress(
  { tx, userId }: HabitAction,
  habitId: string
): Promise<AssistantHabitResult> {
  const habit = await tx.habit.findFirst({
    where: { id: habitId, userId, archivedAt: null },
    select: { id: true, title: true, reviewEnabled: true }
  });
  if (!habit) throw new ApiError(404, "HABIT_NOT_FOUND");

  const nowMs = Date.now();
  const [counts, notes, chatAutomaticity] = await Promise.all([
    readHabitOpportunityCounts(tx, [habit.id]),
    // Filter before applying the limit so AI-only entries cannot evict self-ratings.
    tx.habitReflection.findMany({
      ...recentHabitSelfRatings,
      where: { habitId: habit.id, ...recentHabitSelfRatings.where }
    }),
    readChatAutomaticity(tx, habit.id, nowMs)
  ]);
  const { completed, eligible, lastCompletedAtMs, recentOpportunities } = counts.get(habit.id)!;
  const status = calculateHabitProgress({
    completedRepetitions: completed,
    eligibleOpportunities: eligible,
    completedOpportunities: completed,
    observations: habitSelfRatingEvidence(notes),
    nowMs,
    lastCompletedAtMs,
    recentOpportunities,
    seed: habit.id,
    reviewEnabled: habit.reviewEnabled
  });
  const execution =
    status.observedCompletionRate === null
      ? "暂无已记录的执行机会。"
      : `已记录 ${status.eligibleOpportunities} 次执行机会，完成 ${completed} 次（${Math.round(status.observedCompletionRate * 100)}%）。`;
  const feedback =
    status.evidenceCount === 0
      ? "自然启动程度暂无本人自评。"
      : `自然启动程度有 ${status.evidenceCount} 天的本人自评。`;
  const freshness =
    status.evidenceCount > 0 && status.evidenceStale ? "最近的感受证据已过时，建议简短复查。" : "";
  const consistency = status.recentExecution?.inconsistent
    ? "近期多次有机会但未执行，先核对触发情境是否合适。"
    : "";
  const chatSignal = chatAutomaticity
    ? `聊天启动感受暂定为 ${
        chatAutomaticity.medianLow === chatAutomaticity.medianHigh
          ? chatAutomaticity.medianLow
          : `${chatAutomaticity.medianLow}–${chatAutomaticity.medianHigh}`
      }/4，来自 ${chatAutomaticity.days} 个实际执行日。${chatAutomaticity.stale ? "这是历史证据。" : ""}`
    : "";

  return {
    reply: `「${habit.title}」${execution}${feedback}${freshness}${chatSignal}${consistency}`,
    change: null,
    progress: {
      habitId: habit.id,
      percent: status.progress,
      repetitions: completed,
      evidenceStale: status.evidenceStale
    }
  };
}
