import { abilityCatalog, abilityCodes } from "@stepmark/core";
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
import { habitExecutionCalendar } from "./habit-execution-calendar";
import { legacyHabitSourceIds, usableHabitSourceValue } from "./habit-source-policy";
import { wantsGrowthProfile } from "./assistant-coaching";

const DAY_MS = 86_400_000;
const SUMMARY_LIMIT = 4 * 1024;
const HABIT_SHADOW_MODEL = QUANT_MODELS.find(({ code }) => code === "habit-state-space-v1")!;
const HABIT_EVIDENCE_MAX_AGE = 45 * DAY_MS;
const practiceFeedbackSelect = {
  id: true, revision: true, dimension: true, title: true, nextAction: true,
  evidence: true, reflection: true, completedAt: true, prediction: true
} as const;
const abilityAliases = {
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

function requestedAbilities(message: string, previous: string) {
  const titles = abilityCodes.filter(code => message.includes(abilityCatalog[code].title));
  // Habit execution is not a request for the goal-execution ability.
  const named = titles.length ? titles : abilityCodes.filter(code =>
    !(code === "goal_execution" && message.includes("习惯")) && abilityAliases[code].test(message));
  const overview = /(?:各项|各个|全部|所有|已有|哪些|多少项|每项)能力/u.test(message) ||
    (!named.length &&
      /(?:我的|当前|整体|为什么|为何|我现在|我有).{0,8}能力|能力.{0,8}(?:分数|评分|得分|状态|未评估|多少|怎么样|如何|进步)|我的(?:评分|得分)/u.test(message));
  if (overview || named.length) return { overview, named };
  if (/^(?:那|那我|我)?(?:现在|目前|这项|这个|它|的)?(?:有)?(?:多少分|几分|得分|评分|分数|有进步吗|提高了吗|有变化吗)(?:呢|了|是多少)?[？?。！!]*$/u.test(message)) {
    const prior = abilityCodes.filter(code => previous.includes(abilityCatalog[code].title));
    return { overview: prior.length !== 1, named: prior };
  }
  return { overview, named };
}

function excerpt(text: string, limit: number, tail = false) {
  const characters = Array.from(text.trim());
  if (characters.length <= limit) return characters.join("");
  return tail ? "…" + characters.slice(1 - limit).join("") : characters.slice(0, limit - 1).join("") + "…";
}

export async function readAssistantPersonalContext(db: PrismaClient, ownerId: string, body: AssistantRequest,
  goals: readonly OwnedGoal[], habits: readonly OwnedHabit[], candidateBytes = 0, previousTurn = "") {
  if (body.personalGrowthContext !== "summary-v1" || body.consentUserId?.toLowerCase() !== ownerId.toLowerCase()) return;
  const budget = SUMMARY_LIMIT - candidateBytes;
  if (budget < 72) return;
  const now = new Date();
  const profile = wantsGrowthProfile(body);
  const selectedGoal = goals.find(({ id }) => id === body.selectedGoalId);
  const namedGoals = goals.filter(({ title }) => titleGrounded(title, body.message));
  // The foreground already has owner-scoped goal stages and next actions.
  // A profile needs a cross-domain view, not a previous turn's detailed notes.
  const relevantGoals = profile ? [] : (selectedGoal ? [selectedGoal] : namedGoals.length ? namedGoals :
    goals.filter(({ title }) => titleGrounded(title, previousTurn))).slice(0, 2);
  const links = relevantGoals.length ? await db.goalLink.findMany({
    where: { goal: { userId: ownerId }, goalId: { in: relevantGoals.map(({ id }) => id) }, targetType: { in: ["habit", "ability"] } },
    orderBy: { id: "asc" }, take: 12, select: { targetId: true, targetType: true }
  }) : [];
  const currentNamedHabits = habits.filter(({ title }) => title && body.message.includes(title));
  const overview = /(?:哪些|我的|所有|各个|全部|多少|几个|今天的?|这周的?|养成|培养|坚持|已有|正在练).{0,8}习惯|习惯.{0,6}(?:有哪些|哪些|怎么样|进度|情况|整体|养成|评分|得分|完成|执行)|(?:今天|这周|最近|现在).{0,6}(?:做了什么|做了哪些|完成了什么|先做什么|还有什么|没做什么|有哪些没做|该做什么|要做什么|做得怎么样|在练什么|在坚持什么)|(?:回顾|总结|复盘).{0,4}(?:今天|这周|本周)|my habits/iu.test(body.message)
    && (!currentNamedHabits.length || /哪些|所有|各个|全部/u.test(body.message));
  const previousNamedHabits = habits.filter(({ title }) => title && previousTurn.includes(title));
  const directlyNamedHabits = profile ? [] : currentNamedHabits.length ? currentNamedHabits
    : !overview && previousNamedHabits.length === 1 ? previousNamedHabits : [];
  const relatedHabits = [...directlyNamedHabits, ...habits.filter((habit) => !directlyNamedHabits.includes(habit) &&
    links.some((link) => link.targetType === "habit" && link.targetId === habit.id))].slice(0, 2);
  const requested = requestedAbilities(body.message, previousTurn);
  const asksAllAbilities = profile || requested.overview;
  const selectedCodes = abilityCodes.filter(code => asksAllAbilities || requested.named.includes(code) ||
    links.some(link => link.targetType === "ability" && link.targetId === code));
  const habitIds = relatedHabits.map(({ id }) => id);
  const practiceRef = body.selectedPractice;
  const mentionedIds = (body.message.match(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu) ?? [])
    .slice(0, 4).map((id) => id.toLowerCase());
  const habitModel = { code: HABIT_SHADOW_MODEL.code, version: HABIT_SHADOW_MODEL.version };
  const [abilities, forecastErrors, validations, snapshots, practiceRows, currentHabitGrowth, legacyHabits] = await Promise.all([
    selectedCodes.length ? readAbilityGrowthSummaries(db, ownerId, now, { currentOnly: profile }) : [],
    Promise.all(relatedHabits.map(({ id }) => readHabitPredictionDiagnostics(db, {
      userId: ownerId, habitId: id, limit: 14, closedAsOf: now, incumbentOnly: true
    }))),
    habitIds.length ? db.modelValidationRun.findMany({ where: { userId: ownerId, subjectType: "habit", subjectId: { in: habitIds },
      testThrough: { lt: now }, candidateModelVersion: habitModel,
      NOT: { reason: { startsWith: "shadow_chat_coded:" } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 6, select: { subjectId: true, decision: true, metrics: true } }) : [],
    Promise.all(habitIds.map((subjectId) => db.quantStateSnapshot.findFirst({ where: {
      userId: ownerId, subjectType: "habit", subjectId, modelVersion: habitModel, staleAt: null,
      evidenceThrough: { gte: new Date(now.getTime() - HABIT_EVIDENCE_MAX_AGE), lte: now }
    }, orderBy: [{ calculatedAt: "desc" }, { id: "desc" }], select: { state: true, evidenceThrough: true } }))),
    profile ? [] : db.growthPractice.findMany({ where: {
      userId: ownerId,
      ...(practiceRef ? { id: practiceRef.id, revision: practiceRef.revision } :
        mentionedIds.length ? { id: { in: mentionedIds } } : { evidence: { not: "" } })
    }, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 16, select: practiceFeedbackSelect }),
    readHabitGrowthSummaries(db, ownerId, overview || profile ? habits.map(h => h.id) : habitIds, now, body),
    legacyHabitSourceIds(db, ownerId, habitIds)
  ]);
  const pinnedPractices = Boolean(practiceRef || mentionedIds.length);
  const practices = (pinnedPractices ? practiceRows : rankPracticesForMessage(practiceRows, body.message)).slice(0, 3);
  const goalRows = relevantGoals.map(({ id, revision, title, currentStage, status, progressMode, completed, planningStats }) => ({
      id, revision: revision ?? null, title: excerpt(title, 90), stage: currentStage ? excerpt(currentStage, 90) : null, status,
      reportedQuantity: progressMode === "quantity" ? completed ?? null : null,
      feedback: planningStats ? { avgIntervalDays: planningStats.avgIntervalDays, avgDelta: planningStats.avgDelta } : null
    }));
  const abilityRows = abilities.filter(({ abilityCode }) => selectedCodes.includes(abilityCode)).map((row) => ({
      abilityCode: row.abilityCode, title: abilityCatalog[row.abilityCode].title,
      status: row.evidenceStatus, independentTaskCount: row.independentTaskCount,
      stale: row.stale, updating: row.updating, scale: row.scale, validationLevel: row.model.validationLevel,
      overallScore: row.overallScore, reason: excerpt(row.note, 120), subdimension: row.overallScore === null && row.displayedTrack
        ? { label: row.displayedTrack.label, score: row.displayedTrack.score } : null,
      comparison: row.scope?.label ?? null,
      lastPerformanceOn: row.lastPerformanceAt,
      weeklyPerformanceChange: row.delta,
      weeklyTaskForms: row.weeklyTaskForms ?? [],
      weeklyDimensions: row.weeklyDimensions ?? [],
      ...(row.taskCoverageNote ? { taskCoverageNote: row.taskCoverageNote } : {}),
      pendingPracticeContribution: row.pendingPractice ?? row.displayedTrack?.pendingPractice ?? null,
      progressClaim: row.delta.comparable ? "comparable_performance_change_only" : "no_new_comparable_progress_claim",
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
  const habitRows = relatedHabits.flatMap(({ id, title }, index) => {
      const current = currentHabitGrowth.get(id);
      if (!current) return [];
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
      return { id, title: excerpt(title, 90), current,
        recent: { observed: current.execution.recent.eligible, completed: current.execution.recent.completed },
        previous: { observed: current.execution.previous.eligible, completed: current.execution.previous.completed },
        windowBasis: "occurred_at_not_saved_at" as const, capped: false,
        personalInitiationEstimate: personalEstimate,
        closedForecastError: forecast?.scoredCount ? { samples: forecast.scoredCount, meanLogLoss: forecast.meanLogLoss } : null,
        heldOutVerdicts: validations.filter(({ subjectId, metrics }) => subjectId === id &&
          usableHabitSourceValue(metrics, legacyHabits.has(id))).slice(0, 3).map(({ decision }) => decision) };
    });
  const overviewRows = overview || profile ? habits.flatMap(({ id, title }) => {
    const current = currentHabitGrowth.get(id);
    if (!current) return [];
    const { execution, naturalInitiation } = current;
    return [{ title: excerpt(title, 90), phase: current.phaseLabel, progress: current.progress,
      ...(current.trigger ? { trigger: excerpt(current.trigger, 60) } : {}),
      minimumAction: excerpt(current.minimumAction, 70),
      execution: { today: execution.today, completed: execution.completed, eligible: execution.eligible, recent: execution.recent },
      naturalInitiation: { evidenceDays: naturalInitiation.evidenceDays, directRatingDays: naturalInitiation.directRatingDays,
        inferredDays: naturalInitiation.inferredDays, freshness: current.freshness.status } }];
  }) : [];
  // A broad question needs the complete set of measured and unmeasured
  // abilities before spending the byte budget on any one detailed track.
  const abilityOverview = asksAllAbilities ? abilityRows.map(({ abilityCode, title, status, overallScore, subdimension,
    independentTaskCount, comparison, stale, updating, lastPerformanceOn, pendingPracticeContribution,
    weeklyPerformanceChange, weeklyTaskForms, weeklyDimensions }) => ({
    abilityCode, title, status, overallScore, subdimension, independentTaskCount, comparison, stale, updating, lastPerformanceOn,
    ...(pendingPracticeContribution ? { pendingPracticeContribution } : {}),
    ...(weeklyPerformanceChange.comparable ? { weeklyPerformanceChange, weeklyTaskForms, weeklyDimensions } : {})
  })).sort((a, b) => b.independentTaskCount - a.independentTaskCount) : [];
  const summary = {
    abilityOverview: asksAllAbilities ? [] as typeof abilityOverview : undefined,
    habitOverview: overview || profile ? { asOfLocalDay: habitExecutionCalendar(now.getTime(), body).today,
      totalActive: habits.length, items: [] as typeof overviewRows } : undefined,
    goals: [] as typeof goalRows,
    abilities: [] as typeof abilityRows,
    practices: [] as typeof feedbackRows,
    habits: [] as typeof habitRows,
    truncated: true as true | undefined
  };
  let truncated = ((overview || profile) && overviewRows.length < habits.length) || directlyNamedHabits.length > 2;
  if (Buffer.byteLength(JSON.stringify(summary), "utf8") > budget) {
    summary.habitOverview = undefined;
    summary.abilityOverview = undefined;
    truncated = true;
    if (Buffer.byteLength(JSON.stringify(summary), "utf8") > budget) return;
  }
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
  if (!asksAllAbilities) for (const row of abilityRows) {
    const { taskCoverageNote, ...compact } = row;
    retain(summary.abilities, row, taskCoverageNote ? compact : undefined);
  }
  for (const row of habitRows) retain(summary.habits, row, { ...row, closedForecastError: null, heldOutVerdicts: [] });
  // Named details come first. For a joint overview, neither a long habit list
  // nor a long score history should crowd the other domain out of the budget.
  const scores = profile ? abilityOverview.filter(row => row.overallScore !== null || row.subdimension !== null) : abilityOverview;
  for (let i = 0; i < Math.max(overviewRows.length, scores.length); i++) {
    const habit = overviewRows[i], ability = scores[i];
    if (habit && summary.habitOverview) retain(summary.habitOverview.items, habit);
    if (ability && summary.abilityOverview) retain(summary.abilityOverview, ability);
  }
  if (!pinnedPractices) for (const row of feedbackRows) retainFeedback(row);
  summary.truncated = truncated ? true : undefined;
  return summary.habitOverview || summary.abilityOverview || summary.goals.length || summary.abilities.length ||
    summary.practices.length || summary.habits.length || truncated ? summary : undefined;
}

export type PersonalGrowthSummary = NonNullable<Awaited<ReturnType<typeof readAssistantPersonalContext>>>;
