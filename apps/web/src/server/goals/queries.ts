import type { GoalStatus, Prisma } from "@/generated/prisma/client";
import { personalPlanningStats, stageProgress } from "@stepmark/core";
import { titleGrounded, type OwnedGoal } from "../assistant-goal-command";
import { reportedGoalUnit } from "./grounding";
import { requireOwnedGoal, toEvidenceInput, toStageInput } from "./shared";
import type { GoalTx } from "./types";

export async function listGoals(
  db: { goal: Pick<GoalTx["goal"], "findMany">; goalStage: Pick<GoalTx["goalStage"], "findMany"> },
  userId: string,
  options: { status?: GoalStatus | undefined; offset: number }
) {
  const where: Prisma.GoalWhereInput = { userId };
  if (options.status) where.status = options.status;

  const rows = await db.goal.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    skip: options.offset,
    take: 51
  });

  const page = rows.slice(0, 50);
  const ids = page.flatMap(row => row.currentStageId ? [row.currentStageId] : []);
  const stages = ids.length ? await db.goalStage.findMany({
    where: { id: { in: ids }, goal: { userId } },
    select: { id: true, goalId: true, planVersion: true, title: true }
  }) : [];
  return {
    items: page.map(row => ({ ...row, currentStageTitle: stages.find(stage =>
      stage.id === row.currentStageId && stage.goalId === row.id && stage.planVersion === row.planVersion)?.title ?? null })),
    nextOffset: rows.length > 50 ? options.offset + 50 : null
  };
}

export async function getGoalDetail(
  db: Pick<GoalTx, "goal" | "goalStage" | "goalProgressEvidence" | "goalPlanRevision" | "goalLink" | "habit">,
  userId: string,
  goalId: string
) {
  const goal = await requireOwnedGoal(db, userId, goalId);
  const stages = await db.goalStage.findMany({
    where: { goalId, planVersion: goal.planVersion },
    orderBy: { orderIndex: "asc" }
  });
  const evidence = await db.goalProgressEvidence.findMany({
    where: { goalId },
    orderBy: { createdAt: "desc" },
    take: 50
  });
  const planRevisions = await db.goalPlanRevision.findMany({
    where: { goalId },
    orderBy: { version: "desc" },
    take: 50
  });

  const links = await db.goalLink.findMany({ where: { goalId, targetType: "habit" }, take: 50,
    select: { targetId: true } });
  const linkedHabits = links.length ? await db.habit.findMany({
    where: { userId, id: { in: links.map(link => link.targetId) } }, select: { id: true, title: true }
  }) : [];
  return { goal, stages, evidence, planRevisions, linkedHabits };
}

type AssistantGoalDb = Pick<GoalTx, "goal" | "goalProgressEvidence" | "goalStage">;
type Topic = { message: string; previousTurn?: string | undefined; goalId?: string | undefined; overview?: boolean;
  continuation?: { verb: string; unit: string } | undefined };
export type AssistantGoalSelection = {
  goals: OwnedGoal[];
  scope: "selected" | "named" | "overview" | "titles" | "missing" | "conflict" | "disabled" | "unavailable";
  truncated: boolean;
};

export async function listAssistantGoals(db: AssistantGoalDb, userId: string, topic?: Topic): Promise<OwnedGoal[]> {
  return (await selectAssistantGoals(db, userId, topic)).goals;
}

const fields = { id: true, title: true, status: true, revision: true, planVersion: true, progressMode: true,
  quantityUnit: true, quantityTotal: true, derivedProgress: true, nextAction: true, dueDate: true } as const;
const overview = /我的目标|目前的?目标|当前的?目标|哪些目标|目标.{0,8}(?:进展|进度|还有|怎么样|情况|阶段|下一步|列表|有哪些)|(?:今天|现在|接下来|下一步).{0,6}(?:做什么|做啥|先做|该做|要做|到哪|安排|进度)|(?:what|show|list).{0,16}my goals/iu;

/** Resolve a target in the account before limiting what the provider sees.
 * A client selection never substitutes for a missing or conflicting owner row. */
export async function selectAssistantGoals(db: AssistantGoalDb, userId: string, topic?: Topic): Promise<AssistantGoalSelection> {
  const active: Prisma.GoalWhereInput = { userId, status: { in: ["PENDING", "ACTIVE", "PAUSED"] } };
  const orderBy = [{ updatedAt: "desc" }, { id: "desc" }] satisfies Prisma.GoalOrderByWithRelationInput[];
  const pool = await db.goal.findMany({ where: active, orderBy, take: 51, select: fields });
  if (topic?.continuation) {
    const { verb, unit } = topic.continuation;
    const prior = pool.find(g => g.id === topic.goalId);
    if (!prior || prior.status === "PAUSED" || !prior.title.includes(verb) || (prior.quantityUnit && prior.quantityUnit !== unit))
      return { scope: "titles", goals: [], truncated: false };
    // Never infer uniqueness from a capped page or when the same activity
    // could reasonably refer to a second goal.
    if (pool.length >= 51 || pool.some(g => g.id !== prior.id &&
        (g.title.includes(verb) || g.quantityUnit === unit || (verb === "读" && /书|看完/u.test(g.title)))))
      return { scope: "conflict", goals: [], truncated: pool.length >= 51 };
  }
  const limit = 12;
  const goalId = topic?.goalId;
  // A quoted exact title can address an older goal outside the recent page.
  const titles = [...(topic?.message ?? "").matchAll(/[「“《"]([^」”》"\r\n]{2,180})[」”》"]/gu)]
    .map(match => match[1]!).slice(0, 4);
  if (titles.length && pool.length >= 51) {
    const extra = await db.goal.findMany({ where: { ...active, title: { in: titles } }, orderBy, take: limit + 1, select: fields });
    pool.push(...extra.filter(g => !pool.some(item => item.id === g.id)));
  }
  const named = topic ? pool.filter(g => titleGrounded(g.title, topic.message)) : pool;
  const broad = topic && (topic.overview || overview.test(topic.message));
  let matches = named.length || broad ? named : pool.filter(g => titleGrounded(g.title, topic?.previousTurn ?? ""));
  if (goalId) {
    const selected = pool.find(g => g.id === goalId) ??
      (await db.goal.findMany({ where: { userId, id: goalId }, take: 1, select: fields }))[0];
    if (!selected || selected.id !== goalId) return { goals: [], scope: "missing", truncated: false };
    if (named.some(g => g.id !== goalId)) return { goals: [], scope: "conflict", truncated: false };
    matches = [selected];
  }
  const scope = goalId ? "selected" : matches.length ? "named" : broad ? "overview" : "titles";
  const candidates = matches.length ? matches : pool;
  const truncated = candidates.length > limit;
  const relevant = candidates.slice(0, limit);
  if (!relevant.length || scope === "titles") return { scope, truncated,
    goals: relevant.map(({ id, title, status, revision }) => ({ id, title, status, revision })) };
  const goalIds = relevant.map((row) => row.id);
  const evidence = scope === "overview" ? [] : await db.goalProgressEvidence.findMany({
    where: { userId, goalId: { in: goalIds }, reviewStatus: "active" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 300
  });
  const stages = await db.goalStage.findMany({
    where: { OR: relevant.map((goal) => ({ goalId: goal.id, planVersion: goal.planVersion })) },
    orderBy: { orderIndex: "asc" },
    select: {
      goalId: true,
      planVersion: true,
      stageKey: true,
      title: true,
      status: true,
      orderIndex: true
    }
  });

  const goals = relevant.map((row) => {
    const goalEvidence = evidence.filter((item) => item.goalId === row.id).slice(0, 30);
    const inputs = goalEvidence.map(toEvidenceInput);
    const activeStages = stages.filter(
      (stage) => stage.goalId === row.id && stage.planVersion === row.planVersion
    );
    const staged = stageProgress(activeStages.map(toStageInput), new Map());
    const openIssues = [
      ...new Set(goalEvidence.map((item) => item.issueText?.trim()).filter((issue): issue is string => Boolean(issue)))
    ].slice(0, 5);
    const progress = row.derivedProgress;
    const snapshot = progress && typeof progress === "object" && !Array.isArray(progress) ? progress : null;

    const summary = {
      id: row.id,
      title: row.title,
      status: row.status,
      revision: row.revision,
      progressMode: row.progressMode,
      quantityUnit: row.quantityUnit,
      quantityTotal: row.quantityTotal,
      dueDate: row.dueDate?.toISOString().slice(0, 10) ?? null,
      nextAction: row.nextAction ?? null,
      currentStage: activeStages.find(stage => stage.stageKey === staged.currentStageKey)?.title ?? null,
      percent: typeof snapshot?.percent === "number" ? snapshot.percent : null,
      completed: typeof snapshot?.completed === "number" ? snapshot.completed : null
    };
    if (scope === "overview") return summary;
    return {
      ...summary,
      stages: activeStages.map(({ stageKey, title, status }) => ({ stageKey, title, status })),
      recentAmounts: goalEvidence
        .flatMap(({ id, revision, progressValue, progressKind, quote }) => progressValue != null &&
          (progressKind === "absolute" || progressKind === "delta")
          ? [{ id, revision, progressValue, progressKind,
              reportedUnit: row.quantityUnit ?? reportedGoalUnit(quote, progressValue) }]
          : [])
        .slice(0, 5),
      openIssues,
      planningStats: personalPlanningStats(inputs)
    };
  });
  return { goals, scope, truncated };
}
