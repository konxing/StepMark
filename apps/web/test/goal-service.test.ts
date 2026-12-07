import test from "node:test";
import assert from "node:assert/strict";
import type {
  AuditLog, Goal, GoalLink, GoalPlanRevision, GoalProgressEvidence, GoalStage, Prisma
} from "../src/generated/prisma/client.ts";
import {
  changeGoalStatus,
  correctGoalEvidence,
  createGoal,
  addGoalLink,
  listAssistantGoals,
  recordGoalProgress,
  recalculateGoal,
  updateGoalPlan,
  type GoalTx
} from "../src/server/goal-service.ts";

type CreateValues<Row, RequiredKeys extends keyof Row> = {
  data: Partial<Row> & Pick<Row, RequiredKeys>;
};
type UpdateValues<Row, Counters extends keyof Row> = {
  where: { id: string };
  data: Omit<Partial<Row>, Counters> & { [Key in Counters]?: { increment: number } };
};

function makeMockTx({ failEvidenceWrite = false } = {}) {
  const state = {
    goals: [] as Goal[],
    stages: [] as GoalStage[],
    evidence: [] as GoalProgressEvidence[],
    revisions: [] as GoalPlanRevision[],
    links: [] as GoalLink[],
    audits: [] as AuditLog[],
    seq: 0
  };
  const id = () => `id-${++state.seq}`;
  const now = () => new Date(state.seq);
  const matches = (row: object, where: object = {}): boolean => {
    const columns: Record<string, unknown> = { ...row };
    return Object.entries(where).every(([key, value]: [string, unknown]) => {
      const actual = columns[key];
      if (value instanceof Date) return actual instanceof Date && actual.getTime() === value.getTime();
      if (key === "OR" && Array.isArray(value)) return value.some((part) => matches(row, part));
      if (value && typeof value === "object" && "notIn" in value && Array.isArray(value.notIn))
        return !value.notIn.includes(actual);
      if (value && typeof value === "object" && "in" in value && Array.isArray(value.in))
        return value.in.includes(actual);
      return actual === value;
    });
  };
  const tx = {
    async $queryRaw(_template: TemplateStringsArray, goalId: string, userId: string) {
      return state.goals.filter((goal) => goal.id === goalId && goal.userId === userId);
    },
    goal: {
      async findFirst({ where }: Prisma.GoalFindFirstArgs) {
        return state.goals.find((goal) => matches(goal, where)) ?? null;
      },
      async findMany({ where }: Prisma.GoalFindManyArgs) {
        return state.goals.filter((goal) => matches(goal, where));
      },
      async create({ data }: CreateValues<Goal, "userId" | "title" | "goalType" | "progressMode">) {
        const row: Goal = {
          id: id(),
          description: null,
          completionCriterion: null,
          quantityTotal: null,
          quantityUnit: null,
          dueDate: null,
          planVersion: 1,
          revision: 0,
          status: "PENDING",
          derivedProgress: null,
          currentStageId: null,
          nextAction: null,
          archivedAt: null,
          createdAt: now(),
          updatedAt: now(),
          ...data
        };
        state.goals.push(row);
        return row;
      },
      async update({ where, data }: UpdateValues<Goal, "revision" | "planVersion">) {
        const row = state.goals.find((goal) => goal.id === where.id);
        assert.ok(row);
        const { revision, planVersion, ...columns } = data;
        Object.assign(row, columns);
        row.revision += revision?.increment ?? 0;
        row.planVersion += planVersion?.increment ?? 0;
        return row;
      }
    },
    goalStage: {
      async findMany({ where }: Prisma.GoalStageFindManyArgs) {
        return state.stages.filter((stage) => matches(stage, where));
      },
      async create({ data }: CreateValues<GoalStage, "goalId" | "stageKey" | "title" | "orderIndex" | "planVersion">) {
        const row: GoalStage = {
          id: id(), objective: null, content: null, completionCriterion: null, dependsOn: [],
          estimatedMinutes: null, weight: null, revision: 0, status: "PENDING",
          createdAt: now(), updatedAt: now(), ...data
        };
        state.stages.push(row);
        return row;
      },
      async update({ where, data }: UpdateValues<GoalStage, "revision">) {
        const row = state.stages.find((stage) => stage.id === where.id);
        assert.ok(row);
        const { revision, ...columns } = data;
        Object.assign(row, columns);
        row.revision += revision?.increment ?? 0;
        return row;
      }
    },
    goalProgressEvidence: {
      async findFirst({ where }: Prisma.GoalProgressEvidenceFindFirstArgs) {
        return state.evidence.find((row) => matches(row, where)) ?? null;
      },
      async findMany({ where }: Prisma.GoalProgressEvidenceFindManyArgs) {
        return state.evidence.filter((row) => matches(row, where));
      },
      async create({ data }: CreateValues<GoalProgressEvidence,
        "goalId" | "userId" | "requestId" | "messageDigest" | "kind" | "quote" | "source"
      >) {
        if (failEvidenceWrite) throw new Error("DB_DOWN");
        const row: GoalProgressEvidence = {
          id: id(), stageId: null, content: null, progressValue: null, progressKind: null,
          understandingLevel: null, issueText: null, occurredAt: null, timePrecision: "unknown",
          aiSummary: null, modelId: null, supersedesId: null, revision: 0, reviewStatus: "active",
          createdAt: now(), ...data
        };
        state.evidence.push(row);
        return row;
      },
      async update({ where, data }: UpdateValues<GoalProgressEvidence, "revision">) {
        const row = state.evidence.find((item) => item.id === where.id);
        assert.ok(row);
        const { revision, ...columns } = data;
        Object.assign(row, columns);
        row.revision += revision?.increment ?? 0;
        return row;
      }
    },
    goalPlanRevision: {
      async create({ data }: CreateValues<GoalPlanRevision, "goalId" | "version" | "reason" | "before" | "after" | "changedBy">) {
        const row: GoalPlanRevision = { id: id(), createdAt: now(), ...data };
        state.revisions.push(row);
        return row;
      },
      async findMany({ where }: Prisma.GoalPlanRevisionFindManyArgs) {
        return state.revisions.filter((row) => matches(row, where));
      }
    },
    goalLink: {
      async findFirst({ where }: Prisma.GoalLinkFindFirstArgs) {
        return state.links.find((row) => matches(row, where)) ?? null;
      },
      async create({ data }: CreateValues<GoalLink, "goalId" | "targetType" | "targetId">) {
        const row: GoalLink = { id: id(), role: "supports", createdAt: now(), ...data };
        state.links.push(row);
        return row;
      }
    },
    auditLog: {
      async create({ data }: CreateValues<AuditLog, "action">) {
        const row: AuditLog = { id: id(), userId: null, subject: null, details: null, createdAt: now(), ...data };
        state.audits.push(row);
        return row;
      }
    },
    habit: { async findFirst() { return null; } },
    workEvidence: { async findFirst() { return null; } },
    abilityEstimate: { async findFirst() { return null; } }
  };
  // The in-memory fixture supplies typed rows and native promises for the exercised operations.
  // Prisma's deferred promises and generic projection machinery are only present on real delegates.
  return Object.assign(tx as unknown as GoalTx, { state });
}

function derivedProgress(goal: Goal | undefined) {
  const value = goal?.derivedProgress;
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value;
}

const baseGoal = {
  title: "读完《心理学导论》",
  goalType: "simple",
  progressMode: "quantity",
  quantityTotal: 500,
  quantityUnit: "页"
};

test("creating a duplicate active goal conflicts without writing twice", async () => {
  const tx = makeMockTx();
  const first = await createGoal(tx, "user-1", baseGoal, "assistant");
  assert.equal(tx.state.goals.length, 1);
  await assert.rejects(
    () => createGoal(tx, "user-1", baseGoal, "assistant"),
    /GOAL_ALREADY_EXISTS/
  );
  assert.equal(tx.state.goals.length, 1);
  assert.equal(first.title, baseGoal.title);
});

test("progress replay by request id never double-counts and quantity recalculates from evidence", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  const input = {
    goalId: goal.id,
    requestId: "550e8400-e29b-41d4-a716-446655440000",
    messageDigest: "a".repeat(64),
    kind: "completed_content",
    quote: "已经看到第210页",
    progressValue: 210,
    progressKind: "absolute" as const,
    source: "assistant"
  };
  const first = await recordGoalProgress(tx, "user-1", input);
  const replay = await recordGoalProgress(tx, "user-1", input);
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(replay.replayed, true);
  assert.equal(first.evidenceId, replay.evidenceId);
  const summary = derivedProgress(tx.state.goals[0]);
  assert.equal(summary.percent, 42);
  assert.equal(summary.completed, 210);
});

test("plan updates preserve evidenced stages and expanded scope keeps finished work", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(
    tx,
    "user-1",
    {
      title: "学习 Linux 内核",
      goalType: "learning",
      progressMode: "staged",
      stages: [
        {
          stageKey: "basics",
          title: "进程基础",
          completionCriterion: "能解释进程与线程",
          weight: 1
        },
        { stageKey: "sched", title: "调度", completionCriterion: "能说明时间片调度", weight: 1 }
      ]
    },
    "assistant"
  );
  const basics = tx.state.stages.find((stage) => stage.stageKey === "basics");
  assert.ok(basics);
  const completion = await recordGoalProgress(tx, "user-1", {
    goalId: goal.id,
    stageId: basics.id,
    requestId: "550e8400-e29b-41d4-a716-446655440001",
    messageDigest: "b".repeat(64),
    kind: "stage_complete",
    quote: "进程基础学完了",
    progressValue: 1,
    progressKind: "absolute",
    source: "assistant"
  });
  await assert.rejects(
    () => correctGoalEvidence(tx, "user-1", goal.id, completion.evidenceId, {
      expectedRevision: 0,
      progressValue: 2
    }),
    /GOAL_STAGE_RATIO_INVALID/
  );
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(tx.state.evidence[0]?.reviewStatus, "active");
  await assert.rejects(
    () =>
      updateGoalPlan(
        tx,
        "user-1",
        goal.id,
        [{ stageKey: "sched", title: "调度", completionCriterion: "能说明时间片调度", weight: 1 }],
        "删除基础阶段",
        "AI"
      ),
    /GOAL_PLAN_REMOVES_EVIDENCED_STAGE/
  );
  const updated = await updateGoalPlan(
    tx,
    "user-1",
    goal.id,
    [
      { stageKey: "basics", title: "进程基础", completionCriterion: "能解释进程与线程", weight: 1 },
      { stageKey: "sched", title: "调度", completionCriterion: "能说明时间片调度", weight: 1 },
      { stageKey: "ipc", title: "进程间通信", completionCriterion: "能实现管道通信", weight: 1 },
      { stageKey: "net", title: "网络栈", completionCriterion: "能描述网络收发流程", weight: 1 }
    ],
    "调度太难，先补 IPC 和网络基础",
    "AI"
  );
  assert.equal(updated.planVersion, 2);
  const summary = derivedProgress(tx.state.goals[0]);
  assert.equal(summary.percent, 25);
  assert.equal(summary.completedStages, 1);
  assert.equal(tx.state.revisions.length, 2);
  assert.equal(tx.state.revisions[1]?.reason, "调度太难，先补 IPC 和网络基础");
});

test("correcting evidence recalculates progress and keeps history", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  const progress = await recordGoalProgress(tx, "user-1", {
    goalId: goal.id,
    requestId: "550e8400-e29b-41d4-a716-446655440002",
    messageDigest: "c".repeat(64),
    kind: "completed_content",
    quote: "已经看到第400页",
    progressValue: 400,
    progressKind: "absolute",
    source: "assistant"
  });
  assert.equal(derivedProgress(tx.state.goals[0]).percent, 80);
  const corrected = await correctGoalEvidence(tx, "user-1", goal.id, progress.evidenceId, {
    expectedRevision: 0,
    progressValue: 210
  });
  assert.equal(tx.state.evidence.length, 2);
  assert.equal(tx.state.evidence[0]?.reviewStatus, "corrected");
  assert.equal(corrected.supersedesId, progress.evidenceId);
  assert.equal(derivedProgress(tx.state.goals[0]).percent, 42);
  await correctGoalEvidence(tx, "user-1", goal.id, corrected.id, {
    expectedRevision: 0,
    withdraw: true
  });
  assert.equal(derivedProgress(tx.state.goals[0]).percent, null);
});

test("pause and resume keep history and never fabricate failure records", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  await changeGoalStatus(tx, "user-1", goal.id, "PAUSED", "assistant");
  assert.equal(tx.state.goals[0]?.status, "PAUSED");
  assert.equal(
    tx.state.evidence.every(
      (row) => row.kind !== "difficulty" || row.issueText !== " abandoned"
    ),
    true
  );
  await changeGoalStatus(tx, "user-1", goal.id, "ACTIVE", "assistant");
  const active = tx.state.goals[0];
  assert.ok(active);
  assert.equal(active.status, "ACTIVE");
  assert.equal(active.archivedAt, null);
  assert.equal(tx.state.evidence.filter((row) => row.kind === "status_change").length, 2);
  assert.equal(tx.state.audits.length, 2);
});

test("withdrawing the only stage completion restores its pending progress", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(
    tx,
    "user-1",
    {
      title: "练习网页开发",
      goalType: "project",
      progressMode: "staged",
      stages: [{ stageKey: "html", title: "结构", completionCriterion: "页面能打开", weight: 1 }]
    },
    "user"
  );
  const [stage] = tx.state.stages;
  assert.ok(stage);
  const entry = await recordGoalProgress(tx, "user-1", {
    goalId: goal.id,
    stageId: stage.id,
    requestId: "goal-progress",
    messageDigest: "9".repeat(64),
    kind: "stage_complete",
    quote: "页面已能正常打开",
    source: "user"
  });
  assert.equal(derivedProgress(tx.state.goals[0]).completedStages, 1);
  await correctGoalEvidence(tx, "user-1", goal.id, entry.id, {
    expectedRevision: 0,
    withdraw: true
  });
  assert.equal(derivedProgress(tx.state.goals[0]).completedStages, 0);
  assert.equal(derivedProgress(tx.state.goals[0]).currentStageKey, "html");
});

test("foreign goals are rejected and write failures never report success", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  await assert.rejects(
    () =>
      recordGoalProgress(tx, "user-2", {
        goalId: goal.id,
        requestId: "550e8400-e29b-41d4-a716-446655440003",
        messageDigest: "d".repeat(64),
        kind: "completed_content",
        quote: "看了一页",
        source: "assistant"
      }),
    /GOAL_NOT_FOUND/
  );
  const failing = makeMockTx({ failEvidenceWrite: true });
  const other = await createGoal(failing, "user-1", baseGoal, "assistant");
  await assert.rejects(
    () =>
      recordGoalProgress(failing, "user-1", {
        goalId: other.id,
        requestId: "550e8400-e29b-41d4-a716-446655440004",
        messageDigest: "e".repeat(64),
        kind: "completed_content",
        quote: "看了一页",
        source: "assistant"
      }),
    /DB_DOWN/
  );
});

test("assistant goal context includes bounded planning statistics and unresolved issues", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  for (let index = 0; index < 3; index += 1) {
    await recordGoalProgress(tx, "user-1", {
      goalId: goal.id,
      requestId: `660e8400-e29b-41d4-a716-00000000000${index}`,
      messageDigest: String(index).repeat(64),
      kind: index === 0 ? "completed_content" : "learning_progress",
      quote: `第${index + 1}次进展`,
      progressValue: 10,
      progressKind: "delta",
      issueText: index === 0 ? "时间不够" : null,
      occurredAt: new Date(Date.UTC(2026, 10, 1 + index)),
      source: "assistant"
    });
  }
  const context = await listAssistantGoals(tx, "user-1");
  assert.equal(context.length, 1);
  assert.deepEqual(context[0]?.openIssues, ["时间不够"]);
  assert.equal(context[0]?.planningStats?.avgDelta, 10);
  assert.equal(context[0]?.planningStats?.avgIntervalDays, 1);
});

test("recalculate without any evidence leaves percent null instead of zero", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  await recalculateGoal(tx, goal.id);
  assert.equal(derivedProgress(tx.state.goals[0]).percent, null);
});

test("plan revisions retain completed evidence from older stage versions", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(
    tx,
    "user-1",
    {
      title: "学习 Linux 内核",
      goalType: "learning",
      progressMode: "staged",
      stages: [
        {
          stageKey: "basics",
          title: "进程基础",
          completionCriterion: "能解释进程与线程",
          weight: 1
        },
        { stageKey: "sched", title: "调度", completionCriterion: "能说明时间片调度", weight: 1 }
      ]
    },
    "assistant"
  );
  const oldBasics = tx.state.stages.find((stage) => stage.stageKey === "basics");
  assert.ok(oldBasics);
  await recordGoalProgress(tx, "user-1", {
    goalId: goal.id,
    stageId: oldBasics.id,
    requestId: "550e8400-e29b-41d4-a716-446655440010",
    messageDigest: "1".repeat(64),
    kind: "learning_progress",
    quote: "进程基础已经全部掌握",
    progressValue: 1,
    progressKind: "absolute",
    source: "assistant"
  });
  await updateGoalPlan(
    tx,
    "user-1",
    goal.id,
    [
      { stageKey: "basics", title: "进程基础", completionCriterion: "能解释进程与线程", weight: 1 },
      { stageKey: "sched", title: "调度", completionCriterion: "能说明时间片调度", weight: 1 },
      { stageKey: "ipc", title: "进程间通信", completionCriterion: "能实现管道通信", weight: 1 }
    ],
    "补充必要前置知识",
    "AI"
  );
  assert.equal(derivedProgress(tx.state.goals[0]).completedStages, 1);
  await assert.rejects(
    () =>
      updateGoalPlan(
        tx,
        "user-1",
        goal.id,
        [
          { stageKey: "sched", title: "调度", completionCriterion: "能说明时间片调度", weight: 1 },
          { stageKey: "ipc", title: "进程间通信", completionCriterion: "能实现管道通信", weight: 1 }
        ],
        "删除已有证据的阶段",
        "AI"
      ),
    /GOAL_PLAN_REMOVES_EVIDENCED_STAGE/
  );
});

test("plan updates reject stale revisions and duplicate stage keys", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(
    tx,
    "user-1",
    {
      title: "开发个人网站",
      goalType: "project",
      progressMode: "staged",
      stages: [{ stageKey: "ui", title: "页面", completionCriterion: "页面可浏览", weight: 1 }]
    },
    "assistant"
  );
  await assert.rejects(
    () =>
      updateGoalPlan(
        tx,
        "user-1",
        goal.id,
        [{ stageKey: "ui", title: "页面", completionCriterion: "页面可浏览", weight: 1 }],
        "重复阶段",
        "USER",
        99
      ),
    /GOAL_STALE/
  );
  await assert.rejects(
    () =>
      updateGoalPlan(
        tx,
        "user-1",
        goal.id,
        [
          { stageKey: "ui", title: "页面", completionCriterion: "页面可浏览", weight: 1 },
          { stageKey: "ui", title: "页面副本", completionCriterion: "页面可浏览", weight: 1 }
        ],
        "重复键",
        "USER",
        0
      ),
    /GOAL_DUPLICATE_STAGE_KEY/
  );
});

test("progress values and kinds stay paired during writes and corrections", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  await assert.rejects(
    () =>
      recordGoalProgress(tx, "user-1", {
        goalId: goal.id,
        requestId: "550e8400-e29b-41d4-a716-446655440030",
        messageDigest: "4".repeat(64),
        kind: "completed_content",
        quote: "看到第210页",
        progressValue: 210,
        source: "assistant"
      }),
    /GOAL_PROGRESS_KIND_REQUIRED/
  );
  const progress = await recordGoalProgress(tx, "user-1", {
    goalId: goal.id,
    requestId: "550e8400-e29b-41d4-a716-446655440031",
    messageDigest: "5".repeat(64),
    kind: "completed_content",
    quote: "看到第210页",
    progressValue: 210,
    progressKind: "absolute",
    source: "assistant"
  });
  await assert.rejects(
    () =>
      correctGoalEvidence(tx, "user-1", goal.id, progress.evidenceId, {
        expectedRevision: 0,
        progressKind: null
      }),
    /GOAL_PROGRESS_KIND_REQUIRED/
  );
});

test("ability links require an ability owned by the same user", async () => {
  const tx = makeMockTx();
  const goal = await createGoal(tx, "user-1", baseGoal, "assistant");
  await assert.rejects(
    () =>
      addGoalLink(
        tx,
        "user-1",
        goal.id,
        "ability",
        "550e8400-e29b-41d4-a716-446655440099",
        "supports"
      ),
    /GOAL_LINK_TARGET_NOT_FOUND/
  );
  assert.equal(tx.state.links.length, 0);
});
