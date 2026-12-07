import assert from "node:assert/strict";
import type {
  AuditLog, Goal, GoalLink, GoalPlanRevision, GoalProgressEvidence, GoalStage, Prisma
} from "../../src/generated/prisma/client.ts";
import type { GoalTx } from "../../src/server/goals/types.ts";

type CreateValues<Row, RequiredKeys extends keyof Row> = {
  data: Partial<Row> & Pick<Row, RequiredKeys>;
};
type UpdateValues<Row, Counters extends keyof Row> = {
  where: { id: string };
  data: Omit<Partial<Row>, Counters> & { [Key in Counters]?: { increment: number } };
};

export function makeMockTx({ failEvidenceWrite = false } = {}) {
  const state = {
    goals: [] as Goal[],
    stages: [] as GoalStage[],
    evidence: [] as GoalProgressEvidence[],
    revisions: [] as GoalPlanRevision[],
    links: [] as GoalLink[],
    audits: [] as AuditLog[],
    seq: 0
  };
  const id = () => `550e8400-e29b-41d4-a716-${String(++state.seq).padStart(12, "0")}`;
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

export function derivedProgress(goal: Goal | undefined) {
  const value = goal?.derivedProgress;
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value;
}
