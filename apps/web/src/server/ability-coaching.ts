import { calculateHabitProgress } from "@stepmark/core";
import type { CoachingForm, CoachingOverview, LogicSkill } from "@/lib/ability-coaching";
import { isAiProviderConfigured } from "./ai-gateway";
import { getLogicFormOverview, RETEST_WAIT_DAYS } from "./assessment-forms";
import { getDb } from "./db";
import {
  MAX_ACTIVE_HABITS,
  readHabitOpportunityCounts
} from "./habit-service";
import { readHabitEstimateEvidence } from "./habit-estimate-evidence";
import {
  logicTrainingConstruct, readHabitAbilityLinks, readLogicTrainingCounts, replaceHabitAbilityLinks
} from "./habit-training-evidence";
import { ApiError } from "./security";

const constructCode = logicTrainingConstruct;
type LogicOverview = Awaited<ReturnType<typeof getLogicFormOverview>>;
type LogicForm = LogicOverview["forms"][number];

function verified(form: LogicForm): boolean {
  return form.status === "completed" && form.integrityStatus === "verified";
}

function summarize(form: LogicForm): CoachingForm {
  const isVerified = verified(form);
  return {
    status: form.status,
    integrityStatus: form.integrityStatus,
    correct: isVerified ? form.correct : null,
    total: form.total,
    completedAt: isVerified ? form.completedAt : null,
    availableAt: form.availableAt,
    skills: form.dimensions.map(({ attempted: _attempted, ...skill }) => ({
      ...skill,
      correct: isVerified ? skill.correct : null
    }))
  };
}

export async function readCoachingBaseline(userId: string, focus: LogicSkill) {
  const overview = await getLogicFormOverview(userId);
  const baseline = overview.forms[0]!;
  if (!verified(baseline)) return { focus, correct: null, total: null };
  const skill = baseline.dimensions.find((row) => row.code === focus)!;
  return { focus, correct: skill.correct!, total: skill.total };
}

async function linkedProgress(
  userId: string,
  now: Date,
  baselineAt: string | null,
  retestStartedAt: string | null
): Promise<CoachingOverview["linkedHabits"]> {
  const db = getDb();
  const habits = await db.habit.findMany({
    where: { userId, archivedAt: null, associations: { some: { constructCode } } },
    select: { id: true, title: true, reviewEnabled: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_ACTIVE_HABITS
  });
  const habitIds = habits.map((habit) => habit.id);
  const [counts, trainingCounts, evidence] = await Promise.all([
    readHabitOpportunityCounts(db, habitIds),
    readLogicTrainingCounts(habitIds, baselineAt, retestStartedAt ? new Date(retestStartedAt) : now),
    readHabitEstimateEvidence(db, userId, habitIds, now.getTime())
  ]);
  return habits.map((habit) => {
    const { eligible, completed, lastCompletedAtMs, recentOpportunities } = counts.get(habit.id)!;
    const progress = calculateHabitProgress({
      completedRepetitions: completed,
      eligibleOpportunities: eligible,
      completedOpportunities: completed,
      observations: evidence.get(habit.id) ?? [],
      recentOpportunities,
      lastCompletedAtMs,
      nowMs: now.getTime(),
      seed: habit.id,
      reviewEnabled: habit.reviewEnabled
    });
    return {
      id: habit.id,
      title: habit.title,
      progress: { score: progress.progress, completed, eligible, ratings: progress.directRatingDays,
        inferredDays: progress.inferredDays },
      recordedTrainingBetweenTests: trainingCounts.get(habit.id) ?? null
    };
  });
}

export async function getCoachingOverview(userId: string): Promise<CoachingOverview> {
  const now = new Date();
  const overview = await getLogicFormOverview(userId, now);
  const [baseline, retest] = overview.forms;
  const before = summarize(baseline!);
  const after = summarize(retest!);
  const hasVerifiedBaseline = verified(baseline!);
  // Each signed form has the same number of items per skill. Ties use the form's order.
  const recommendedFocus = hasVerifiedBaseline
    ? [...before.skills].sort((a, b) => a.correct! - b.correct!)[0]!.code
    : null;
  const validRetest = before.completedAt && retest!.startedAt && verified(retest!) &&
    Date.parse(retest!.startedAt) - Date.parse(before.completedAt) >= RETEST_WAIT_DAYS * 86_400_000;
  const linkedHabits = await linkedProgress(userId, now, before.completedAt, retest!.startedAt);
  return {
    aiConfigured: isAiProviderConfigured("assistant"),
    legacyHistory: overview.forms.some((form) => form.attempted > 0) || linkedHabits.length > 0,
    canCoach: true,
    baseline: before,
    retest: after,
    recommendedFocus,
    linkedHabits,
    rawDifferencePoints: validRetest ? overview.measurementEvidence.rawComparison?.rawDifferencePoints ?? null : null
  };
}

export async function saveCoachingHabit(
  userId: string,
  { focus, title, action, cue }: { focus: LogicSkill; title: string; action: string; cue: string }
) {
  const previousBaseline = await readCoachingBaseline(userId, focus);
  const subdimension = focus === "evidence" ? "hypothesis_testing" : "logical_reasoning";
  const reason = {
    conditional: "在实际材料中核对条件、结论和反例。",
    evidence: "在实际任务中比较解释并找能区分它们的证据。",
    quantitative: "按实际任务的分母和约束核对数量结论。"
  }[focus];
  return getDb().$transaction(async (tx) => {
    // Serialize double-clicks and retries for this owner. Preserve the association's first timestamp.
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
    const cueValue = cue || null;
    const existing = await tx.habit.findFirst({
      where: { userId, archivedAt: null, title, action, cue: cueValue },
      select: { id: true, title: true }
    });
    if (!existing && await tx.habit.count({ where: { userId, archivedAt: null } }) >= MAX_ACTIVE_HABITS) {
      throw new ApiError(409, "HABIT_QUOTA_EXCEEDED");
    }
    const habit = existing ?? await tx.habit.create({
      data: { userId, title, action, cue: cueValue },
      select: { id: true, title: true }
    });
    const links = existing ? await readHabitAbilityLinks(tx, userId, habit.id) : [];
    if (links.length < 2 && !links.some((link) => link.abilityCode === "thinking" && link.subdimension === subdimension)) {
      await replaceHabitAbilityLinks(tx, userId, habit.id, [
        ...links, { abilityCode: "thinking", subdimension, referenceScope: "problem_solving", reason }
      ]);
    }
    const construct = previousBaseline.correct !== null
      ? await tx.construct.findUnique({ where: { code: constructCode }, select: { code: true } }) : null;
    if (construct) {
      await tx.habitAssociation.createMany({
        data: [{ habitId: habit.id, constructCode, hypothesis: `Logic training focus: ${focus}`, evidenceLevel: "user_selected" }],
        skipDuplicates: true
      });
    }
    return habit;
  });
}
