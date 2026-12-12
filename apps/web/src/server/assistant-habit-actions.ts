import type { Prisma } from "@/generated/prisma/client";
import {
  assistantObservedDay,
  conversationalOpportunityKey,
  verifiedInitiationEvidence,
  type SafeAssistantCommand
} from "./assistant-command";
import { readChatAutomaticity } from "./chat-automaticity";
import type { SafeGoalAction } from "./assistant-goal-command";
import { enqueueHabitEvidenceResearch, enqueueHabitFitCheck } from "./model-fit/enqueue";
import {
  MAX_ACTIVE_HABITS
} from "./habit-service";
import { habitEstimateStageLabel } from "./habit-estimate-evidence";
import { habitExecutionCalendar, type HabitExecutionClock } from "./habit-execution-calendar";
import { readHabitProgressResults } from "./habit-progress-result";
import { ApiError } from "./security";
import { refreshHabitAbilityPractice, replaceHabitAbilityLinks } from "./habit-training-evidence";
import { createGoal } from "./goals/plan";
import { refreshHabitShadowSnapshot } from "./quant-snapshots";
import { invalidateHabitPredictionEvidence } from "./prediction-record-service";
import { resolveOpportunityIdentity, refersToExistingOpportunity, isOpportunityCorrection, statesAdditionalOpportunity } from "./assistant-opportunity-identity";
import { groundedHabitInitiationQuote } from "./habit-annotation-grounding";
import { completionSticker, type Encouragement } from "./assistant-encouragement";

export type AssistantHabitResult = {
  reply: string;
  encouragement?: Encouragement;
  /** A goal already persisted and linked by this habit plan in the same transaction. */
  linkedGoal?: { op: "create_goal" | "link"; goalId: string; title: string; status: string };
  actionStatus?: "needs_clarification";
  habitContext?: { habitId: string; habitTitle: string; eventId?: string };
  change: null | {
    kind: "habit_created" | "opportunity_recorded" | "reflection_recorded";
    habitId: string;
    habitTitle: string;
    eventId?: string;
    reflectionId?: string;
  };
  progress: null | {
    habitId: string;
    percent: number;
    repetitions: number;
    evidenceStale: boolean;
  };
};

export function linkedGoalReceipt(linked: AssistantHabitResult["linkedGoal"]) {
  if (!linked) return "";
  return linked.op === "link" ? `已关联已有成长目标「${linked.title}」。` : `已新建并关联成长目标「${linked.title}」。`;
}

type HabitAction = {
  tx: Prisma.TransactionClient;
  userId: string;
  localDate: string;
  clock?: HabitExecutionClock | undefined;
  command: SafeAssistantCommand;
  goalAction?: SafeGoalAction | null;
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

async function createHabit({ tx, userId, command, goalAction }: HabitAction): Promise<AssistantHabitResult> {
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
  let linkedGoal: AssistantHabitResult["linkedGoal"];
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
    const title = plan.goalTitle.trim();
    if (command.allowLinkedGoal !== false && title.length >= 2) {
      const previousGoal = await tx.goal.findFirst({ where: { userId, title, archivedAt: null,
        status: { notIn: ["COMPLETED", "CANCELLED", "ARCHIVED"] } },
        select: { id: true, title: true, status: true, nextAction: true } });
      // Only the separately authorized creation can contribute an explicit
      // deadline or quantity. The accepted plan owns its stages.
      const same = goalAction?.op === "create_goal" && goalAction.title === title ? goalAction : null;
      const quantity = same?.progressMode === "quantity" && same.quantityTotal && same.quantityUnit;
      const goal = previousGoal ?? await createGoal(tx, userId, { title, goalType: "learning",
        progressMode: plan.stages?.length ? "staged" : quantity ? "quantity" : "open", stages: plan.stages ?? [],
        quantityTotal: same?.quantityTotal ?? null, quantityUnit: same?.quantityUnit ?? null, dueDate: same?.dueDate ?? null,
        status: "ACTIVE", description: plan.mechanism, completionCriterion: plan.feedback }, "assistant");
      if (!await tx.goalLink.findFirst({ where: { goalId: goal.id, targetType: "habit", targetId: created.id } })) {
        await tx.goalLink.create({ data: { goalId: goal.id, targetType: "habit", targetId: created.id, role: "supports" } });
      }
      if (!previousGoal) {
        await tx.goal.update({ where: { id: goal.id }, data: { nextAction: plan.minimumAction } });
      } else if (previousGoal.nextAction === null) {
        // A concurrent edit after the title lookup must also win.
        await tx.goal.updateMany({ where: { id: goal.id, userId, nextAction: null }, data: { nextAction: plan.minimumAction } });
      }
      linkedGoal = { op: previousGoal ? "link" : "create_goal", goalId: goal.id, title: goal.title, status: goal.status };
    }
  }
  const linked = linkedGoalReceipt(linkedGoal);
  return {
    reply: existing
      ? "相同的习惯近期已经建立，没有重复创建。" + linked
      : `已建立「${created.title}」。${linked}以后直接告诉我实际执行和感受即可。`,
    ...(linkedGoal ? { linkedGoal } : {}),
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
  const proof = command.dateCorrection;
  const opportunityKey = proof
    ? proof.key.replace(/\d{4}-\d{2}-\d{2}/u, day)
    : conversationalOpportunityKey(day, message);
  const where = { habitId_opportunityKey: { habitId: habit.id, opportunityKey } };
  let existing = await tx.habitEvent.findUnique({ where, include: { reflection: { select: { id: true } } } });
  let key = opportunityKey;
  let refined = false;
  if (proof) {
    const source = await tx.habitEvent.findFirst({ where: {
      id: proof.id, habitId, revision: proof.revision, opportunityKey: proof.key,
      eligible: true, completed: true, habit: { userId, archivedAt: null }
    }, include: { reflection: { select: { id: true } } } });
    if (!source || (existing && existing.id !== source.id)) return {
      reply: "原记录已变化，或更正日期已有另一条记录。请确认具体是哪一次。",
      change: null, progress: null, actionStatus: "needs_clarification"
    };
    existing = source;
    refined = proof.key !== key;
  }
  if (!existing || (proof && refined) || statesAdditionalOpportunity(message) ||
      (command.eventId && command.eventId !== existing.id && refersToExistingOpportunity(message))) {
    const candidates = await tx.habitEvent.findMany({ where: { habitId: habit.id,
      OR: [{ opportunityKey: `daily:${day}` }, { opportunityKey: { startsWith: `session:${day}:` } },
        ...(!proof && command.eventId && command.opportunityRelation === "correct" && isOpportunityCorrection(message)
          ? [{ id:command.eventId }] : [])] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 51,
      include: { reflection: { select: { id: true } } } });
    const identities = candidates.map(event => {
      const context = event.context && typeof event.context === "object" && !Array.isArray(event.context) ? event.context : {};
      return { id: event.id, opportunityKey: event.opportunityKey,
        aliases: Array.isArray(context.opportunityAliases) ? context.opportunityAliases.filter((value): value is string => typeof value === "string") : [] };
    });
    // A date amendment proves the source, not that the destination is free.
    // Check the target day independently, including aliases and coarser slots.
    const identity = candidates.length > 50 ? { kind: "clarify" as const }
      : proof ? resolveOpportunityIdentity(opportunityKey, "", identities)
      : resolveOpportunityIdentity(opportunityKey, message, identities,
        { eventId: command.eventId ?? null, relation: command.opportunityRelation ?? null });
    if (identity.kind === "clarify" || (proof && identity.kind !== "new")) return {
      reply: `这次是补充或更正「${habit.title}」已有的哪次记录，还是另一件真实机会？请说明时段或次序，我不会增加未核对的次数。`,
      change: null, progress: null, actionStatus:"needs_clarification"
    };
    if (identity.kind === "existing") {
      existing = candidates.find(event => event.id === identity.eventId)!;
      key = identity.key;
      refined = identity.refined;
    }
  }
  let corrected = false;

  const statusChanged = existing && (existing.outcomeState === "UNKNOWN" ||
    existing.completed !== completed || existing.eligible !== eligible);
  if (existing && (statusChanged || refined)) {
    if (!statusChanged || isOpportunityCorrection(message)) {
      const outcomeState = completed ? "DONE" : eligible ? "MISSED" : "NO_CUE";
      const context = existing.context && typeof existing.context === "object" && !Array.isArray(existing.context) ? existing.context : {};
      const aliases = Array.isArray(context.opportunityAliases) ? context.opportunityAliases.filter((value): value is string => typeof value === "string") : [];
      const previousDay = /^(?:daily|session):(\d{4}-\d{2}-\d{2})/u.exec(existing.opportunityKey)?.[1];
      const movedDay = refined && previousDay !== day;
      const occurredAt = movedDay ? (day === localDate ? new Date() : new Date(day + "T12:00:00.000Z")) : existing.occurredAt;
      const updated = await tx.habitEvent.updateMany({ where: { id: existing.id, revision: existing.revision,
        habit: { userId, archivedAt: null } }, data: { eligible, completed, outcomeState,
        ...(refined ? { opportunityKey: key, contextTag: key.startsWith("session:") ? key.split(":").slice(2).join(":") : null, context: {
          ...context, opportunityAliases: movedDay ? [] : [...new Set([...aliases, existing.opportunityKey])],
          timingAmendmentQuote: message.slice(0, 16000) }, occurredAt } : {}), revision: { increment: 1 } } });
      if (updated.count !== 1) throw new ApiError(409, "STALE_OPPORTUNITY_REVISION");
      await tx.habitEventCorrection.create({ data: { eventId: existing.id, revision: existing.revision + 1,
        previousEligible: existing.eligible, previousCompleted: existing.completed,
        updatedEligible: eligible, updatedCompleted: completed, previousOutcomeState: existing.outcomeState,
        updatedOutcomeState: outcomeState, ...(refined ? { contextTag: "timing_refined" } : {}), source: "assistant" } });
      if (refined) await tx.auditLog.create({ data: { userId, action:"habit_event.correct_identity", subject:existing.id,
        details:{ previous:{opportunityKey:existing.opportunityKey,occurredAt:existing.occurredAt.toISOString()},
          next:{opportunityKey:key,occurredAt:occurredAt.toISOString()},quote:message.slice(0,16000),revision:existing.revision+1 } } });
      if (movedDay) await tx.habitReflection.updateMany({ where:{eventId:existing.id},
        data:{observedAt:occurredAt,timePrecision:"day"} });
      await invalidateHabitPredictionEvidence(tx, { userId, habitId, evidenceId: existing.reflection?.id ?? existing.id,
        previousAtMs: existing.occurredAt.getTime(), nextAtMs: occurredAt.getTime(), reason: "evidence_corrected" });
      await refreshHabitShadowSnapshot({ db: tx, userId, habitId, invalidateParameters: true });
      await refreshHabitAbilityPractice(tx, userId, habitId);
      existing = { ...existing, eligible, completed, outcomeState, occurredAt, opportunityKey: key, revision: existing.revision + 1 };
      corrected = true;
    } else {
      return {
        reply: `${day} 的「${habit.title}」已有不同状态。请说明要“更正”哪次执行，我会保留审计历史。`,
        actionStatus:"needs_clarification",
        change: null,
        progress: null
      };
    }
  }

  const event = existing ?? await tx.habitEvent.create({
    data: {
      habitId: habit.id,
      opportunityKey: key,
      eligible,
      completed,
      occurredAt: day === localDate ? new Date() : new Date(day + "T12:00:00.000Z"),
      source: "assistant",
      contextTag: key.startsWith("session:") ? key.split(":").slice(2).join(":") : null,
      context: { sourceQuote: message.slice(0, 16000) },
      outcomeState: completed ? "DONE" : eligible ? "MISSED" : "NO_CUE"
    },
    select: { id: true }
  });

  const evidence = completed ? verifiedInitiationEvidence(command, message) : null;
  const hasFeeling = completed && command.quote && [0, 1, 2, 3, 4].some(level =>
    groundedHabitInitiationQuote(message, command.quote!, level));
  let change: AssistantHabitResult["change"] = existing && !corrected
    ? null
    : { kind: "opportunity_recorded", habitId: habit.id, habitTitle: habit.title, eventId: event.id };
  if (
    (evidence || hasFeeling) &&
    (!existing ||
      !(await tx.habitReflection.findUnique({
        where: { eventId: existing.id },
        select: { id: true }
      })))
  ) {
    const reflection = await tx.habitReflection.create({
      data: {
        habitId: habit.id,
        eventId: event.id,
        ...assistantReflectionData(message, model, evidence)
      },
      select: { id:true }
    });
    change = { kind: "reflection_recorded", habitId: habit.id, habitTitle: habit.title, eventId:event.id, reflectionId:reflection.id };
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
    reply: `${corrected ? "已更正" : existing ? "已核对已有记录" : "已记录"}「${habit.title}」${day}${key.startsWith("session:") ? " 本次独立机会" : ""}，${state}。`,
    habitContext: { habitId: habit.id, habitTitle: habit.title, eventId: event.id },
    ...(!existing && completed ? completionSticker(message, "habit") : {}),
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

  // An undated answer may follow an exact, already completed conversation event.
  // The proof comes from server context, never the model's bare eventId.
  const contextEvent = command.reflectionEvent;
  const eventDay = command.when || command.occurredOn ? assistantObservedDay(localDate, command) : null;
  let event = contextEvent && !eventDay
    ? await tx.habitEvent.findFirst({ where: { id: contextEvent.id, habitId: habit.id,
        habit: { userId, archivedAt: null }, eligible: true, completed: true,
        OR: [{ opportunityKey: `daily:${contextEvent.day}` }, { opportunityKey: { startsWith: `session:${contextEvent.day}:` } }] },
      select: { id: true, completed: true } })
    : eventDay
    ? await tx.habitEvent.findUnique({
        where: { habitId_opportunityKey: { habitId: habit.id, opportunityKey: conversationalOpportunityKey(eventDay, message) } },
        select: { id: true, completed: true }
      })
    : null;
  if (eventDay && !event && !contextEvent) {
    const candidates = await tx.habitEvent.findMany({ where: { habitId: habit.id,
      OR: [{ opportunityKey: `daily:${eventDay}` }, { opportunityKey: { startsWith: `session:${eventDay}:` } }] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 51,
      select: { id:true, completed:true, opportunityKey:true, context:true } });
    const identity = candidates.length > 50 ? { kind: "clarify" as const } : resolveOpportunityIdentity(
      conversationalOpportunityKey(eventDay, message), message, candidates.map(candidate => {
        const context = candidate.context && typeof candidate.context === "object" && !Array.isArray(candidate.context) ? candidate.context : {};
        return { id:candidate.id, opportunityKey:candidate.opportunityKey,
          aliases:Array.isArray(context.opportunityAliases) ? context.opportunityAliases.filter((value): value is string => typeof value === "string") : [] };
      }), {eventId:command.eventId ?? null, relation:command.opportunityRelation ?? null});
    if (identity.kind === "existing") event = candidates.find(candidate => candidate.id === identity.eventId) ?? null;
  }
  const existingReflection = event?.completed
    ? await tx.habitReflection.findUnique({
        where: { eventId: event.id },
        select: { id: true, revision: true, initiationLevel: true, aiLevel: true, aiPromptVersion: true, reviewStatus: true }
      })
    : null;
  const evidence = verifiedInitiationEvidence(command, message);
  let linkedEventId = event?.completed && !existingReflection ? event.id : null;
  const authorizedFeeling = command.intent === "record_reflection" && command.target?.id === habit.id;
  if (event?.completed && existingReflection && authorizedFeeling && canEnrichUnscoredConversationReflection(existingReflection)) {
    // A feeling can be authorized even when no numeric interpretation passes.
    // Keep the earlier note verbatim and supersede only its unscored event slot
    // in this transaction; manual and already scored reflections are never moved.
    const released = await tx.habitReflection.updateMany({ where: {
      id: existingReflection.id, habitId: habit.id, eventId: event.id, revision: existingReflection.revision,
      initiationLevel: null, aiLevel: null, aiPromptVersion: "conversation-intent-v1", reviewStatus: "provisional"
    }, data: { eventId: null, reviewStatus: "superseded", revision: { increment: 1 } } });
    if (released.count === 1) linkedEventId = event.id;
  }

  const day = eventDay ?? (event && contextEvent ? contextEvent.day : null);
  const created = await tx.habitReflection.create({
    data: {
      habitId: habit.id,
      eventId: linkedEventId,
      observedAt: day ? (day === localDate ? new Date() : new Date(day + "T12:00:00Z")) : null,
      observedLocalDate: linkedEventId ? null : day,
      timePrecision: day ? "day" : "unknown",
      contextQuote: command.cue && message.includes(command.cue) ? command.cue : null,
      ...assistantReflectionData(message, model, evidence)
    },
    select: { id: true }
  });
  if (linkedEventId && evidence) {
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

  const linkage = day
    ? event?.completed
      ? "已核对对应日期的完成记录。"
      : "该日期没有对应的完成记录，感受没有强行关联事件。"
    : "没有明确日期，感受不会自动绑定今天的完成记录。";
  const reply = evidence
    ? `已记录「${habit.title}」的感受。AI 根据你的原话暂定自然启动等级 ${evidence.level}/4；这只是待校验的解释，不是你亲自选择的评分。`
    : `已保存「${habit.title}」的原话感受。由于缺少明确依据，AI 没有擅自给出自然启动评分。`;
  return {
    reply: reply + linkage,
    habitContext: { habitId: habit.id, habitTitle: habit.title, ...(linkedEventId ? { eventId: linkedEventId } : {}) },
    change: { kind: "reflection_recorded", habitId: habit.id, habitTitle: habit.title, reflectionId:created.id,
      ...(linkedEventId ? {eventId:linkedEventId} : {}) },
    progress: null
  };
}

export function canEnrichUnscoredConversationReflection(reflection: {
  initiationLevel: number | null; aiLevel: number | null; aiPromptVersion: string | null; reviewStatus: string;
}) {
  return reflection.initiationLevel === null && reflection.aiLevel === null &&
    reflection.aiPromptVersion === "conversation-intent-v1" && reflection.reviewStatus === "provisional";
}

function assistantReflectionData(
  message: string,
  model: string,
  evidence: ReturnType<typeof verifiedInitiationEvidence>
) {
  return {
    note: message.slice(0, 600),
    sourceQuote: message.slice(0, 600),
    initiationLevel: null,
    aiConsent: true,
    aiStatus: "COMPLETED" as const,
    aiLevel: evidence?.level ?? null,
    aiConfidence: evidence?.confidence ?? null,
    aiQuote: evidence?.quote ?? null,
    aiModelId: model.slice(0, 100),
    aiPromptVersion: "conversation-intent-v1",
    reviewStatus: "provisional",
    reviewedAt: new Date()
  };
}

async function checkProgress(
  { tx, userId, clock, message, localDate }: HabitAction,
  habitId: string
): Promise<AssistantHabitResult> {
  const habit = await tx.habit.findFirst({
    where: { id: habitId, userId, archivedAt: null },
    select: { id: true, title: true, reviewEnabled: true }
  });
  if (!habit) throw new ApiError(404, "HABIT_NOT_FOUND");

  const nowMs = Date.now();
  const [results, chatAutomaticity] = await Promise.all([
    readHabitProgressResults(tx, userId, [habit], nowMs, clock),
    readChatAutomaticity(tx, habit.id, nowMs)
  ]);
  const status = results.get(habit.id)!;
  const { completed, today } = status.execution;
  const asksToday = /今天|今日|今早|今晚/u.test(message);
  const sameDay = asksToday && habitExecutionCalendar(nowMs, clock).today === localDate;
  const daily = !asksToday ? "" : !today || !sameDay ? "暂时无法核对提问当天的记录。"
    : today.eligible === 0 ? "今天暂无已确认的执行机会，不能判断是否漏做。"
    : `今天已记录 ${today.eligible} 次执行机会，完成 ${today.completed} 次。`;
  const execution = daily + (
    status.observedCompletionRate === null
      ? "暂无已记录的执行机会。"
      : `累计已记录 ${status.eligibleOpportunities} 次执行机会，完成 ${completed} 次（${Math.round(status.observedCompletionRate * 100)}%）。`);
  const feedback =
    status.evidenceCount === 0
      ? "自然启动程度暂无足够的感受证据。"
      : `自然启动证据：本人自评 ${status.directRatingDays} 天，对话估计 ${status.inferredDays} 天。`;
  const freshness = status.freshness.status === "historical" ? "最近的感受证据已过时，建议简短复查。"
    : status.freshness.status === "unknown" ? "尚不能判断自然启动状态是否足够新。" : "";
  const occurrence = status.execution.lastLocalDate ? `最近一次完成发生于 ${status.execution.lastLocalDate}；保存或补录日期不代表当天进步。` : "";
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
  const phase = habitEstimateStageLabel(status);

  return {
    reply: `「${habit.title}」${execution}当前处于「${phase}」阶段。${occurrence}${feedback}${freshness}${chatSignal}${consistency}阶段反映目前的记录和感受。对话估计权重较低，仍待验证。判断能力变化还需要可比任务的表现。`,
    change: null,
    progress: {
      habitId: habit.id,
      percent: status.progress,
      repetitions: completed,
      evidenceStale: status.evidenceStale
    }
  };
}
