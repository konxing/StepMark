import type { PrismaClient } from "@/generated/prisma/client";
import type { AssistantRequest } from "./assistant-request";
import type { OwnedHabit } from "./assistant-command";
import { titleGrounded, type OwnedGoal } from "./assistant-goal-command";
import { rankPracticesForMessage } from "./assistant-practice";
import { readAbilityGrowthSummaries } from "./ability-growth-summary";
import { readHabitPredictionDiagnostics } from "./habit-prediction-diagnostics";
import { readPracticePrediction } from "./growth-practice-store";
import { QUANT_MODELS } from "./quant-models";
import { readHabitGrowthSummaries } from "./habit-growth-summary";
import { legacyHabitSourceIds, usableHabitSourceValue } from "./habit-source-policy";

const DAY_MS = 86_400_000;
const SUMMARY_LIMIT = 4 * 1024;
const HABIT_SHADOW_MODEL = QUANT_MODELS.find(({ code }) => code === "habit-state-space-v1")!;
const HABIT_EVIDENCE_MAX_AGE = 45 * DAY_MS;
const practiceFeedbackSelect = {
  id: true, revision: true, dimension: true, title: true, nextAction: true,
  evidence: true, reflection: true, completedAt: true, prediction: true
} as const;
const abilityNames = {
  thinking: /思维|思考|推理|反例|问题分解|reasoning/iu,
  expression: /表达|写作|沟通|解释|语言|writing/iu,
  observation: /观察|异常|日志|核对|observation/iu,
  prediction: /预测|概率|误差|forecast/iu,
  learning_memory: /学习|记忆|知识保持|知识迁移|learning/iu,
  metacognition: /反思|复盘|自我监控|reflection/iu,
  goal_execution: /目标分解|执行|交付|delivery/iu,
  creativity: /创意|创造|方案设计|creativity/iu,
  emotion_regulation: /情绪调节|应对情绪|emotion regulation/iu,
  collaboration: /协作|分工|协同|collaboration/iu
};

function excerpt(text: string, limit: number, tail = false) {
  const characters = Array.from(text.trim());
  if (characters.length <= limit) return characters.join("");
  return tail ? "…" + characters.slice(1 - limit).join("") : characters.slice(0, limit - 1).join("") + "…";
}

export async function readAssistantPersonalContext(db: PrismaClient, ownerId: string, body: AssistantRequest,
  goals: readonly OwnedGoal[], habits: readonly OwnedHabit[], candidateBytes = 0, previousTurn = "") {
  if (body.personalGrowthContext !== "summary-v1") return;
  const budget = SUMMARY_LIMIT - candidateBytes;
  if (budget < 72) return;
  const now = new Date();
  const since = new Date(now.getTime() - 14 * DAY_MS);
  const selectedGoal = goals.find(({ id }) => id === body.selectedGoalId);
  const namedGoals = goals.filter(({ title }) => titleGrounded(title, body.message));
  const relevantGoals = (selectedGoal ? [selectedGoal] : namedGoals.length ? namedGoals :
    goals.filter(({ title }) => titleGrounded(title, previousTurn))).slice(0, 2);
  const links = relevantGoals.length ? await db.goalLink.findMany({
    where: { goal: { userId: ownerId }, goalId: { in: relevantGoals.map(({ id }) => id) }, targetType: { in: ["habit", "ability"] } },
    orderBy: { id: "asc" }, take: 12, select: { targetId: true, targetType: true }
  }) : [];
  const currentNamedHabits = habits.filter(({ title }) => title && body.message.includes(title));
  const previousNamedHabits = habits.filter(({ title }) => title && previousTurn.includes(title));
  const directlyNamedHabits = currentNamedHabits.length ? currentNamedHabits
    : previousNamedHabits.length === 1 ? previousNamedHabits : [];
  const relatedHabits = [...directlyNamedHabits, ...habits.filter((habit) => !directlyNamedHabits.includes(habit) &&
    links.some((link) => link.targetType === "habit" && link.targetId === habit.id))].slice(0, 2);
  const allAbilityCodes = Object.keys(abilityNames) as (keyof typeof abilityNames)[];
  const directlyNamedAbility = allAbilityCodes.some(code => abilityNames[code].test(body.message));
  const asksAllAbilities = !directlyNamedAbility && /(?:我的|当前|各项|整体|所有|哪些|多少|为什么|为何).{0,8}能力|能力.{0,8}(?:分数|评分|状态|未评估|多少|怎么样)/u.test(body.message);
  const abilityCodes = allAbilityCodes.filter((code) =>
    abilityNames[code].test(body.message) || links.some((link) => link.targetType === "ability" && link.targetId === code) || asksAllAbilities);
  const habitIds = relatedHabits.map(({ id }) => id);
  const practiceRef = body.selectedPractice;
  const mentionedIds = (body.message.match(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu) ?? [])
    .slice(0, 4).map((id) => id.toLowerCase());
  const habitModel = { code: HABIT_SHADOW_MODEL.code, version: HABIT_SHADOW_MODEL.version };
  const [abilities, events, forecastErrors, validations, snapshots, practiceRows, currentHabitGrowth, legacyHabits] = await Promise.all([
    abilityCodes.length ? readAbilityGrowthSummaries(db, ownerId, now) : [],
    habitIds.length ? db.habitEvent.findMany({ where: { habitId: { in: habitIds }, habit: { userId: ownerId },
      occurredAt: { gte: since, lte: now }, createdAt: { lte: now }, eligible: true,
      OR: [{ outcomeState: null }, { outcomeState: { in: ["DONE", "MISSED"] } }] },
      select: { habitId: true, occurredAt: true, completed: true }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], take: 112 }) : [],
    Promise.all(relatedHabits.map(({ id }) => readHabitPredictionDiagnostics(db, { userId: ownerId, habitId: id, limit: 14, closedAsOf: now }))),
    habitIds.length ? db.modelValidationRun.findMany({ where: { userId: ownerId, subjectType: "habit", subjectId: { in: habitIds },
      testThrough: { lt: now }, candidateModelVersion: habitModel,
      NOT: { reason: { startsWith: "shadow_chat_coded:" } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 6, select: { subjectId: true, decision: true, metrics: true } }) : [],
    Promise.all(habitIds.map((subjectId) => db.quantStateSnapshot.findFirst({ where: {
      userId: ownerId, subjectType: "habit", subjectId, modelVersion: habitModel, staleAt: null,
      evidenceThrough: { gte: new Date(now.getTime() - HABIT_EVIDENCE_MAX_AGE), lte: now }
    }, orderBy: [{ calculatedAt: "desc" }, { id: "desc" }], select: { state: true, evidenceThrough: true } }))),
    db.growthPractice.findMany({ where: {
      userId: ownerId,
      ...(practiceRef ? { id: practiceRef.id, revision: practiceRef.revision } :
        mentionedIds.length ? { id: { in: mentionedIds } } : { evidence: { not: "" } })
    }, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 16, select: practiceFeedbackSelect }),
    body.responseMode === "conversation" ? readHabitGrowthSummaries(db, ownerId, habitIds, now) : new Map(),
    legacyHabitSourceIds(db, ownerId, habitIds)
  ]);
  const pinnedPractices = Boolean(practiceRef || mentionedIds.length);
  const practices = (pinnedPractices ? practiceRows : rankPracticesForMessage(practiceRows, body.message)).slice(0, 3);
  const goalRows = relevantGoals.map(({ id, revision, title, currentStage, status, progressMode, completed, planningStats }) => ({
      id, revision: revision ?? null, title: excerpt(title, 90), stage: currentStage ? excerpt(currentStage, 90) : null, status,
      reportedQuantity: progressMode === "quantity" ? completed ?? null : null,
      feedback: planningStats ? { avgIntervalDays: planningStats.avgIntervalDays, avgDelta: planningStats.avgDelta } : null
    }));
  const abilityRows = abilities.filter(({ abilityCode }) => abilityCodes.includes(abilityCode)).map((row) => ({
      abilityCode: row.abilityCode, status: row.evidenceStatus, independentTaskCount: row.independentTaskCount,
      stale: row.stale, updating: row.updating, scale: row.scale, validationLevel: row.model.validationLevel,
      overallScore: row.overallScore, reason: excerpt(row.note, 120), subdimension: row.overallScore === null && row.displayedTrack
        ? { label: row.displayedTrack.label, score: row.displayedTrack.score } : null,
      comparison: row.scope?.label ?? null,
      missing: row.stale || row.evidenceStatus === "insufficient" ? "recent_comparable_performance_tasks" : null
    }));
  const feedbackRows = practices.map(({ id, revision, dimension, title, nextAction, evidence, reflection, completedAt, prediction }) => {
      const resolution = readPracticePrediction(prediction)?.resolution;
      const mostRecentAssistance = /^用户自述 · (辅助程度未知|本人称独立完成|AI 辅助|工具辅助|他人或 AI 代做)\s*[。]/u.exec(reflection)?.[1];
      return { id, revision, dimension, title: excerpt(title, 75), plannedAction: excerpt(nextAction, 120),
        markedComplete: completedAt !== null, reportedFeedback: excerpt(evidence, 180, true) || null,
        source: "user_report" as const, mostRecentAssistance: mostRecentAssistance ?? "unknown",
        selfReportedForecast: resolution ? { outcome: resolution.outcome, brier: resolution.brier } : null };
    });
  const habitRows = relatedHabits.map(({ id, title }, index) => {
      const own = events.filter(({ habitId }) => habitId === id);
      const recent = own.filter(({ occurredAt }) => now.getTime() - occurredAt.getTime() <= 7 * DAY_MS);
      const previous = own.filter(({ occurredAt }) => now.getTime() - occurredAt.getTime() > 7 * DAY_MS);
      const forecast = forecastErrors[index];
      const snapshot = snapshots[index];
      const state = snapshot?.state;
      const personalEstimate = usableHabitSourceValue(state, legacyHabits.has(id)) && state && typeof state === "object" && !Array.isArray(state) &&
        state.parameterSource === "active" && typeof state.mean === "number" && typeof state.variance === "number" &&
        snapshot?.evidenceThrough ? {
          mean: state.mean,
          standardDeviation: Math.sqrt(state.variance),
          ratedThrough: snapshot.evidenceThrough.toISOString().slice(0, 10)
        } : null;
      return { id, title: excerpt(title, 90), ...(currentHabitGrowth.has(id) ? { current: currentHabitGrowth.get(id) } : {}),
        recent: { observed: recent.length, completed: recent.filter((row) => row.completed).length },
        previous: { observed: previous.length, completed: previous.filter((row) => row.completed).length }, capped: events.length === 112,
        personalInitiationEstimate: personalEstimate,
        closedForecastError: forecast?.scoredCount ? { samples: forecast.scoredCount, meanLogLoss: forecast.meanLogLoss } : null,
        heldOutVerdicts: validations.filter(({ subjectId, metrics }) => subjectId === id &&
          usableHabitSourceValue(metrics, legacyHabits.has(id))).slice(0, 3).map(({ decision }) => decision) };
    });
  const summary = {
    goals: [] as typeof goalRows,
    abilities: [] as typeof abilityRows,
    practices: [] as typeof feedbackRows,
    habits: [] as typeof habitRows,
    truncated: true as true | undefined
  };
  let truncated = false;
  function retain<T>(target: T[], row: T, compact?: T) {
    target.push(row);
    if (Buffer.byteLength(JSON.stringify(summary), "utf8") <= budget) return;
    truncated = true;
    target.pop();
    if (compact) {
      target.push(compact);
      if (Buffer.byteLength(JSON.stringify(summary), "utf8") > budget) target.pop();
    }
  }
  function retainFeedback(row: (typeof feedbackRows)[number]) {
    retain(summary.practices, row, {
      ...row, plannedAction: excerpt(row.plannedAction, 44),
      reportedFeedback: row.reportedFeedback ? excerpt(row.reportedFeedback, 70, true) : null
    });
  }
  for (const row of goalRows) retain(summary.goals, row, { ...row, title: excerpt(row.title, 40), stage: null, feedback: null });
  if (pinnedPractices) for (const row of feedbackRows) retainFeedback(row);
  for (const row of abilityRows) retain(summary.abilities, row);
  for (const row of habitRows) retain(summary.habits, row, { ...row, closedForecastError: null, heldOutVerdicts: [] });
  if (!pinnedPractices) for (const row of feedbackRows) retainFeedback(row);
  summary.truncated = truncated ? true : undefined;
  return summary.goals.length || summary.abilities.length || summary.practices.length || summary.habits.length || truncated ? summary : undefined;
}

export type PersonalGrowthSummary = NonNullable<Awaited<ReturnType<typeof readAssistantPersonalContext>>>;
