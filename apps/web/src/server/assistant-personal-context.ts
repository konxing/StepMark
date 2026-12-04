import type { PrismaClient } from "@/generated/prisma/client";
import type { AssistantRequest } from "./assistant-request";
import type { OwnedHabit } from "./assistant-command";
import type { OwnedGoal } from "./assistant-goal-command";
import { readAbilityEvidenceStates } from "./ability-evidence";
import { readHabitPredictionDiagnostics } from "./habit-prediction-diagnostics";
import { readPracticePrediction } from "./growth-practice-store";

const DAY_MS = 86_400_000;
const abilityNames = {
  thinking: /思维|思考|推理|反例|问题分解|reasoning/iu,
  expression: /表达|写作|沟通|解释|语言|writing/iu,
  observation: /观察|异常|日志|核对|observation/iu,
  prediction: /预测|概率|误差|forecast/iu
};

export async function readAssistantPersonalContext(db: PrismaClient, ownerId: string, body: AssistantRequest,
  goals: readonly OwnedGoal[], habits: readonly OwnedHabit[], candidateBytes = 0) {
  if (body.personalGrowthContext !== "summary-v1") return;
  const budget = Math.max(0, 4096 - candidateBytes);
  const now = new Date();
  const since = new Date(now.getTime() - 14 * DAY_MS);
  const relevantGoals = goals.filter(({ id, title, currentStage }) => id === body.selectedGoalId ||
    Boolean(currentStage) || body.message.includes(title)).slice(0, 2);
  const links = relevantGoals.length ? await db.goalLink.findMany({
    where: { goal: { userId: ownerId }, goalId: { in: relevantGoals.map(({ id }) => id) }, targetType: { in: ["habit", "ability"] } },
    orderBy: { id: "asc" }, take: 12, select: { targetId: true, targetType: true }
  }) : [];
  const relatedHabits = habits.filter(({ id, title }) => body.message.includes(title) ||
    links.some((link) => link.targetType === "habit" && link.targetId === id)).slice(0, 2);
  const abilityCodes = (Object.keys(abilityNames) as (keyof typeof abilityNames)[]).filter((code) =>
    abilityNames[code].test(body.message) || links.some((link) => link.targetType === "ability" && link.targetId === code));
  const habitIds = relatedHabits.map(({ id }) => id);
  const [abilities, events, forecastErrors, validations, practices] = await Promise.all([
    abilityCodes.length ? readAbilityEvidenceStates(db, ownerId, now.getTime()) : [],
    habitIds.length ? db.habitEvent.findMany({ where: { habitId: { in: habitIds }, habit: { userId: ownerId },
      occurredAt: { gte: since, lte: now }, createdAt: { lte: now }, eligible: true,
      OR: [{ outcomeState: null }, { outcomeState: { in: ["DONE", "MISSED"] } }] },
      select: { habitId: true, occurredAt: true, completed: true }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], take: 112 }) : [],
    Promise.all(relatedHabits.map(({ id }) => readHabitPredictionDiagnostics(db, { userId: ownerId, habitId: id, limit: 14, closedAsOf: now }))),
    habitIds.length ? db.modelValidationRun.findMany({ where: { userId: ownerId, subjectType: "habit", subjectId: { in: habitIds },
      testThrough: { lt: now }, candidateModelVersion: { status: { in: ["ACTIVE", "SHADOW"] } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 6, select: { subjectId: true, decision: true } }) : [],
    abilityCodes.length || body.selectedPractice ? db.growthPractice.findMany({ where: {
      userId: ownerId,
      OR: [
        ...(abilityCodes.length ? [{ dimension: { in: abilityCodes }, evidence: { not: "" } }] : []),
        ...(body.selectedPractice ? [{ id: body.selectedPractice.id, revision: body.selectedPractice.revision }] : [])
      ]
    }, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 3,
    select: { dimension: true, title: true, evidence: true, completedAt: true, prediction: true } }) : []
  ]);
  const summary = {
    goals: relevantGoals.map(({ id, title, currentStage, status, progressMode, completed, planningStats }) => ({
      id, title: title.slice(0, 100), stage: currentStage?.slice(0, 100) ?? null, status,
      reportedQuantity: progressMode === "quantity" ? completed ?? null : null,
      feedback: planningStats ? { avgIntervalDays: planningStats.avgIntervalDays, avgDelta: planningStats.avgDelta } : null
    })),
    abilities: abilities.filter(({ abilityCode }) => abilityCodes.includes(abilityCode)).map((row) => ({
      abilityCode: row.abilityCode, status: row.status, evidenceCount: row.evidenceCount, trend: row.trend,
      independentBehaviorLevel: row.level, comparison: row.comparison,
      missing: row.evidenceCount < 3 ? "comparable_independent_tasks" : null
    })),
    practices: practices.map(({ dimension, title, evidence, completedAt, prediction }) => {
      const resolution = readPracticePrediction(prediction)?.resolution;
      return { dimension, title: title.slice(0, 80), completed: completedAt !== null,
        selfReportedResult: evidence.slice(-140) || null,
        selfReportedForecast: resolution ? { outcome: resolution.outcome, brier: resolution.brier } : null };
    }),
    habits: relatedHabits.map(({ id, title }, index) => {
      const own = events.filter(({ habitId }) => habitId === id);
      const recent = own.filter(({ occurredAt }) => now.getTime() - occurredAt.getTime() <= 7 * DAY_MS);
      const previous = own.filter(({ occurredAt }) => now.getTime() - occurredAt.getTime() > 7 * DAY_MS);
      const forecast = forecastErrors[index];
      return { id, title: title.slice(0, 100), recent: { observed: recent.length, completed: recent.filter((row) => row.completed).length },
        previous: { observed: previous.length, completed: previous.filter((row) => row.completed).length }, capped: events.length === 112,
        closedForecastError: forecast?.scoredCount ? { samples: forecast.scoredCount, meanLogLoss: forecast.meanLogLoss } : null,
        heldOutVerdicts: validations.filter(({ subjectId }) => subjectId === id).slice(0, 3).map(({ decision }) => decision) };
    })
  };
  if (!summary.goals.length && !summary.abilities.length && !summary.habits.length && !summary.practices.length) return;
  return Buffer.byteLength(JSON.stringify(summary), "utf8") <= budget ? summary : undefined;
}

export type PersonalGrowthSummary = NonNullable<Awaited<ReturnType<typeof readAssistantPersonalContext>>>;
