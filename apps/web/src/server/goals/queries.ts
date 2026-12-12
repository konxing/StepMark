import type { GoalStatus, Prisma } from "@/generated/prisma/client";
import { personalPlanningStats, stageProgress } from "@stepmark/core";
import { titleGrounded, type OwnedGoal } from "../assistant-goal-command";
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

export async function listAssistantGoals(
  db: Pick<GoalTx, "goal" | "goalProgressEvidence" | "goalStage">,
  userId: string,
  topic?: { message: string; previousTurn?: string | undefined; goalId?: string | undefined }
): Promise<OwnedGoal[]> {
  const rows = await db.goal.findMany({
    where: topic?.goalId
      ? { userId, id: topic.goalId }
      : { userId, status: { in: ["PENDING", "ACTIVE", "PAUSED"] } },
    orderBy: { updatedAt: "desc" },
    take: 12,
    select: {
      id: true,
      title: true,
      status: true,
      revision: true,
      planVersion: true,
      progressMode: true,
      quantityUnit: true,
      quantityTotal: true,
      derivedProgress: true
    }
  });
  if (rows.length === 0) return [];

  const named = topic ? rows.filter((g) => titleGrounded(g.title, topic.message)) : rows;
  const relevant =
    !topic || topic.goalId
      ? rows
      : named.length
        ? named
        : rows.filter((g) => titleGrounded(g.title, topic.previousTurn ?? ""));
  const minimal = rows.map(({ id, title, status, revision }) => ({ id, title, status, revision }));
  if (!relevant.length) return minimal;
  const goalIds = relevant.map((row) => row.id);
  const evidence = await db.goalProgressEvidence.findMany({
    where: { goalId: { in: goalIds }, reviewStatus: "active" },
    orderBy: { createdAt: "desc" },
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

  return relevant.map((row) => {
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

    return {
      id: row.id,
      title: row.title,
      status: row.status,
      revision: row.revision,
      progressMode: row.progressMode,
      quantityUnit: row.quantityUnit,
      quantityTotal: row.quantityTotal,
      percent: typeof snapshot?.percent === "number" ? snapshot.percent : null,
      completed: typeof snapshot?.completed === "number" ? snapshot.completed : null,
      stages: activeStages.map(({ stageKey, title, status }) => ({ stageKey, title, status })),
      recentAmounts: goalEvidence
        .flatMap(({ id, revision, progressValue, progressKind }) => progressValue != null && progressKind
          ? [{ id, revision, progressValue, progressKind }]
          : [])
        .slice(0, 5),
      currentStage:
        activeStages.find((stage) => stage.stageKey === staged.currentStageKey)?.title ?? null,
      openIssues,
      planningStats: personalPlanningStats(inputs)
    };
  });
}
