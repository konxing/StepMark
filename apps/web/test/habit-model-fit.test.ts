import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import { runHabitModelFit, type HabitRateProposal } from "../src/server/habit-model-fit-service";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";

type ReflectionRow = { id: string; initiationLevel: number; observedAt: Date };
type ParameterRow = {
  id: string;
  scopeId?: string;
  parameterKey: string;
  value: number;
  posteriorSd?: number;
  evidenceCount?: number;
  createdAt?: Date;
};
type ChatRow = {
  id: string;
  note: string;
  aiQuote: string;
  aiLevel: number;
  event: { occurredAt: Date; opportunityKey: string };
};

function reflections(days: number, spacing = DAY): ReflectionRow[] {
  const levels = [4, 3, 1, 2, 3, 4];
  return Array.from({ length: days }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    initiationLevel: levels[index % levels.length]!,
    observedAt: new Date((index + 1) * spacing)
  }));
}

function chatReflections(days: number): ChatRow[] {
  const samples = [
    { level: 4, note: "看到电脑就自然而然打开了笔记", quote: "自然而然打开了笔记" },
    { level: 3, note: "看到书就很自然地开始阅读", quote: "很自然地开始阅读" },
    { level: 1, note: "开始前我有些抗拒，提醒自己才打开", quote: "提醒自己才打开" },
    { level: 2, note: "有点费劲才打开练习", quote: "有点费劲才打开" }
  ];
  return Array.from({ length: days }, (_, index) => {
    const atMs = (index + 1) * DAY;
    const day = new Date(atMs).toISOString().slice(0, 10);
    const sample = samples[index % samples.length]!;
    return {
      id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      note: sample.note,
      aiQuote: sample.quote,
      aiLevel: sample.level,
      event: { occurredAt: new Date(atMs), opportunityKey: `daily:${day}` }
    };
  });
}

/**
 * In-memory Prisma boundary. No database connection or integration claim; only the
 * query shape, transaction ordering and writes issued by the service are asserted.
 */
function fakeDatabase(
  rows: ReflectionRow[],
  options: {
    owned?: boolean;
    active?: ParameterRow[];
    userEstimates?: Omit<ParameterRow, "id">[];
    previous?: { id: string; testThrough: Date } | null;
    chat?: ChatRow[];
    onReflectionRead?: (index: number, rows: ReflectionRow[]) => ReflectionRow[];
    job?: {
      id: string;
      status: string;
      leaseToken: string | null;
      attempts: number;
      claimExpiresAt: Date | null;
      cancelRequestedAt: Date | null;
    };
    validationHistory?: {
      id: string;
      testThrough: Date;
      decision: string;
      reason: string;
      metrics: unknown;
    }[];
  } = {}
) {
  const queries = { parameters: [] as any[], validations: [] as any[] };
  const writes = {
    parameters: [] as any[],
    validations: [] as any[],
    superseded: [] as any[],
    proposals: [] as any[],
    snapshots: { invalidated: 0, created: [] as any[] }
  };
  const jobState = options.job ? { ...options.job } : null;
  let reflectionReads = 0;
  const tx: any = {
    habit: {
      findFirst: async () => (options.owned === false ? null : { id: habitId })
    },
    modelFitJob: {
      findFirst: async ({ where }: any) => {
        if (!jobState) return null;
        const matches =
          jobState.id === where.id &&
          (where.userId === undefined || where.userId === userId) &&
          jobState.status === where.status &&
          (where.leaseToken === undefined || jobState.leaseToken === where.leaseToken) &&
          (where.attempts === undefined || jobState.attempts === where.attempts) &&
          (where.cancelRequestedAt !== null || jobState.cancelRequestedAt === null) &&
          (where.claimExpiresAt === undefined ||
            (jobState.claimExpiresAt !== null &&
              jobState.claimExpiresAt > where.claimExpiresAt.gt));
        return matches ? { id: jobState.id } : null;
      },
      updateMany: async ({ where, data }: any) => {
        if (
          !jobState ||
          jobState.id !== where.id ||
          jobState.status !== where.status ||
          jobState.leaseToken !== where.leaseToken ||
          jobState.attempts !== where.attempts
        )
          return { count: 0 };
        Object.assign(jobState, data);
        return { count: 1 };
      }
    },
    habitReflection: {
      findMany: async (query: any) => {
        if (query.where.aiStatus === "COMPLETED")
          return (options.chat ?? []).map((row) => ({ ...row }));
        if (query.where.eventId !== null) return [];
        const index = reflectionReads++;
        const current = options.onReflectionRead ? options.onReflectionRead(index, rows) : rows;
        return current.map((row) => ({ ...row }));
      }
    },
    personalModelParameter: {
      findMany: async (query: any) => {
        queries.parameters.push(query);
        if (query.where.scopeId?.not)
          return (options.userEstimates ?? []).map((row) => ({ ...row }));
        return (options.active ?? []).map((row) => ({ ...row }));
      },
      createMany: async ({ data }: any) => {
        writes.parameters.push(...data);
        return { count: data.length };
      },
      updateMany: async (query: any) => {
        writes.superseded.push(query);
        return { count: 1 };
      }
    },
    modelValidationRun: {
      findFirst: async (query: any) => {
        queries.validations.push(query);
        return options.previous ?? null;
      },
      findMany: async () => options.validationHistory ?? [],
      create: async ({ data }: any) => {
        writes.validations.push(data);
        return { id: "validation-1" };
      }
    },
    modelVersion: {
      upsert: async ({ create }: any) => ({
        id: `model-${create.code}-v${create.version}`,
        ...create
      })
    },
    modelFitProposal: {
      create: async ({ data }: any) => {
        writes.proposals.push(data);
        return { id: "proposal-1" };
      }
    },
    quantStateSnapshot: {
      updateMany: async () => {
        writes.snapshots.invalidated++;
        return { count: 1 };
      },
      create: async ({ data }: any) => {
        writes.snapshots.created.push(data);
        return { id: "snapshot-1" };
      }
    }
  };
  const db: any = {
    ...tx,
    $transaction: async (callback: (client: any) => Promise<unknown>) => callback(tx)
  };
  return { db: db as PrismaClient, writes, queries, jobState };
}

test("AI candidate values rather than the math fit are persisted", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  let proposedValue = 0;
  const result = await runHabitModelFit(db, { userId, habitId }, async (summary) => {
    const rate = summary.rates[0]!;
    proposedValue = Number(Math.min(0.35, rate.math + 0.02).toFixed(3));
    return { [rate.key]: proposedValue } as HabitRateProposal;
  });

  assert.equal(result.source, "ai");
  assert.equal(result.aiStatus, "proposed");
  assert.ok(proposedValue > 0);
  assert.ok(writes.parameters.length > 0);
  assert.ok(writes.parameters.every((row) => row.value === proposedValue));
  assert.ok(writes.parameters.every((row) => row.posteriorSd === null));
  assert.equal(writes.validations[0].metrics.source, "ai");
  assert.ok(
    writes.validations[0].metrics.estimates.every(
      (estimate: { value: number }) => estimate.value === proposedValue
    )
  );
});

test("active parameters and prior windows are scoped to the exact model version", async () => {
  const { db, queries } = fakeDatabase(reflections(40), {
    previous: { id: "previous-run", testThrough: new Date(0) }
  });
  await runHabitModelFit(db, { userId, habitId });

  assert.deepEqual(queries.parameters[0].where.modelVersion, {
    code: "habit-state-space-v1",
    version: "2"
  });
  assert.deepEqual(queries.parameters[0].orderBy, [{ parameterKey: "asc" }, { id: "asc" }]);
  assert.deepEqual(queries.validations[0].where.candidateModelVersion, {
    code: "habit-state-space-v1",
    version: "2"
  });
  assert.deepEqual(queries.validations[0].orderBy, [
    { testThrough: "desc" },
    { createdAt: "desc" },
    { id: "desc" }
  ]);
  assert.deepEqual(queries.validations[0].where.NOT, {
    reason: { startsWith: "shadow_chat_coded:" }
  });
});

test("unproven fits stay CANDIDATE without superseding active parameters or refreshing snapshots", async () => {
  const { db, writes } = fakeDatabase(reflections(40), {
    active: [{ id: "active-alpha", parameterKey: "alpha", value: 0.1 }]
  });
  const result = await runHabitModelFit(db, { userId, habitId });

  assert.equal(result.applied, false);
  assert.notEqual(result.decision, "ADOPT");
  assert.ok(writes.parameters.length > 0);
  assert.ok(
    writes.parameters.every(
      (row) => row.status === (result.decision === "REJECT" ? "REJECTED" : "CANDIDATE")
    )
  );
  assert.equal(writes.superseded.length, 0);
  assert.equal(writes.snapshots.invalidated, 0);
  assert.equal(writes.snapshots.created.length, 0);
  assert.equal(writes.validations.length, 1);
});

test("fewer than eight new holdout days neither calls AI nor consumes a validation window", async () => {
  const { db, writes } = fakeDatabase(reflections(10));
  let aiCalls = 0;
  const result = await runHabitModelFit(db, { userId, habitId }, async () => {
    aiCalls++;
    return { alpha: 0.2 };
  });

  assert.equal(aiCalls, 0);
  assert.equal(result.aiStatus, "insufficient_evidence");
  assert.equal(result.applied, false);
  assert.equal(writes.validations.length, 0);
});

test("eight records spread over fewer than eight days do not consume the holdout window", async () => {
  // 40 notes on 20 half-day slots: the trailing 12 records cover only six UTC days.
  const { db, writes } = fakeDatabase(reflections(40, DAY / 2));
  let aiCalls = 0;
  const result = await runHabitModelFit(db, { userId, habitId }, async () => {
    aiCalls++;
    return { alpha: 0.2 };
  });

  assert.equal(aiCalls, 0);
  assert.equal(result.aiStatus, "insufficient_evidence");
  assert.ok(result.scoredDays < 8);
  assert.equal(writes.validations.length, 0);
  assert.equal(writes.superseded.length, 0);
});

test("a transaction re-read that sees different inputs aborts instead of overwriting", async () => {
  const rows = reflections(40);
  const { db, writes } = fakeDatabase(rows, {
    // The first read is the planning read; the transaction re-read sees one fewer note.
    onReflectionRead: (index, current) => (index === 1 ? current.slice(0, -1) : current)
  });
  await assert.rejects(runHabitModelFit(db, { userId, habitId }), /FIT_INPUTS_CHANGED_RETRY/);
  assert.equal(writes.validations.length, 0);
  assert.equal(writes.parameters.length, 0);
});

test("an AI provider failure falls back to the real math evaluation", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  const result = await runHabitModelFit(db, { userId, habitId }, async () => {
    throw new Error("AI_CONNECTION_FAILED");
  });

  assert.equal(result.aiStatus, "unavailable");
  assert.equal(result.source, "math");
  assert.equal(writes.validations[0].metrics.source, "math");
});

test("grounded chat statements get a shadow validation run and never adopt parameters", async () => {
  const { db, writes } = fakeDatabase(reflections(40), { chat: chatReflections(40) });
  await runHabitModelFit(db, { userId, habitId });

  const shadow = writes.validations.find((row) => row.metrics.observationSource === "chat_coded");
  assert.ok(shadow, "a separate chat-coded shadow validation must be recorded");
  assert.equal(shadow.metrics.adoptionAllowed, false);
  assert.equal(shadow.decision, "INCONCLUSIVE");
  assert.ok(shadow.reason.startsWith("shadow_chat_coded:"));
  assert.ok(shadow.metrics.scoredDays >= 8);
  assert.equal(writes.validations.length, 2, "primary and shadow runs are recorded separately");
  // Parameter rows come only from the self-rating plan; the shadow run writes none.
  const directOnly = fakeDatabase(reflections(40));
  await runHabitModelFit(directOnly.db, { userId, habitId });
  assert.deepEqual(writes.parameters, directOnly.writes.parameters);
});

function adaptation(
  overrides: Partial<{
    refit: boolean;
    targetKeys: ("alpha" | "beta" | "rho")[];
    strategy: "coarse" | "fine";
    rates: Record<string, number>;
    priorLayer: "global" | "user" | "subject";
    evidenceWeight: "conservative" | "balanced" | "personal";
    candidateModelCode: string | null;
  }> = {}
) {
  return {
    rates: overrides.rates ?? {},
    verdict: {
      accepted: true,
      reasons: [] as string[],
      request: {
        refit: overrides.refit ?? true,
        targetKeys: overrides.targetKeys ?? ["alpha"],
        priorLayer: overrides.priorLayer ?? ("global" as const),
        evidenceWeight: overrides.evidenceWeight ?? ("balanced" as const),
        searchRadius: 0.03,
        strategy: overrides.strategy ?? ("coarse" as const),
        candidateModelCode: overrides.candidateModelCode ?? null,
        rationale: "fixture"
      }
    },
    modelId: "fixture-model",
    promptVersion: "habit-adaptation-v2",
    durationMs: 12
  };
}

test("an adaptation request restricts the proposal keys and is audited", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  const result = await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async ({ rates }) =>
        adaptation({
          rates: {
            alpha: rates.find(({ key }) => key === "alpha")!.math + 0.02,
            beta: rates.find(({ key }) => key === "beta")!.math + 0.02
          }
        })
    }
  );

  assert.equal(result.source, "ai");
  assert.ok(writes.parameters.length >= 1);
  assert.ok(writes.parameters.every((row) => row.parameterKey === "alpha"));
  assert.equal(writes.proposals.length, 1);
  assert.deepEqual(writes.proposals[0].request.targetKeys, ["alpha"]);
  assert.equal(writes.proposals[0].jobId, null);
  assert.equal(writes.proposals[0].accepted, true);
  assert.equal(writes.proposals[0].outcome.applied, result.applied);
});

test("altering the unseen ratings leaves the adaptation request unchanged", async () => {
  const original = reflections(40);
  const changed = original.map((row, index) =>
    index < 28 ? row : { ...row, initiationLevel: (row.initiationLevel + 2) % 5 }
  );
  const received: unknown[] = [];
  for (const rows of [original, changed]) {
    await runHabitModelFit(
      fakeDatabase(rows).db,
      { userId, habitId },
      {
        adapt: async (summary) => {
          received.push(summary);
          return adaptation({ refit: false });
        }
      }
    );
  }
  assert.equal(received.length, 2);
  assert.deepEqual(received[0], received[1]);
});

test("a refused refit request ignores proposed rates but keeps the audit", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  const result = await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async () => adaptation({ refit: false, rates: { alpha: 0.23 } })
    }
  );

  assert.equal(result.source, "math");
  assert.equal(writes.proposals.length, 1);
  assert.ok(writes.parameters.every((row) => row.parameterKey !== "alpha" || row.value !== 0.23));
});

test("an adaptation failure falls back to math and records a bounded audit", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  const result = await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async () => {
        throw new Error("AI_TIMEOUT");
      }
    }
  );

  assert.equal(result.aiStatus, "unavailable");
  assert.equal(result.source, "math");
  assert.equal(writes.proposals.length, 1);
  assert.equal(writes.proposals[0].outcome.reason, "ai_proposal_failed");
  assert.equal(writes.proposals[0].request.errorCode, "error");
});

test("the layers recorded for validation are the ones the AI-adjusted candidate used", async () => {
  const { db, writes } = fakeDatabase(reflections(40), {
    active: [
      {
        id: "active-alpha",
        parameterKey: "alpha",
        value: 0.2,
        posteriorSd: 0.02,
        evidenceCount: 40
      }
    ]
  });
  await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async () => adaptation({ priorLayer: "global" })
    }
  );

  const layers = writes.validations[0].metrics.layers;
  assert.ok(layers, "validation must record the layers actually used");
  assert.equal(
    layers.alpha.weights.subject,
    0,
    "a global-layer request must drop the subject layer"
  );
  const proposal = writes.proposals[0];
  assert.equal(proposal.request.priorLayer, "global");
  assert.ok(proposal.request.inputHash.length === 64);
  assert.deepEqual(proposal.request.requestedRates, {});
  assert.deepEqual(proposal.request.filteredReasons, []);
  assert.equal(proposal.request.candidateModelStatus, null);
});

test("an unevaluable candidate model is audited as not executed, not as a switch", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async () => adaptation({ candidateModelCode: "habit-evidence-baseline-v1" })
    }
  );
  assert.equal(writes.proposals[0].request.candidateModelStatus, "unsupported_not_executed");
});

test("the audit links its attempt, numeric suggestion and effective rates when leased", async () => {
  const { db, writes, jobState } = fakeDatabase(reflections(40), { job: leasedJob() });
  await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async ({ rates }) =>
        adaptation({
          rates: { alpha: rates.find(({ key }) => key === "alpha")!.math + 0.02 }
        })
    },
    { jobId: "job-1", leaseToken: "token-1", attempt: 1 }
  );

  const proposal = writes.proposals[0];
  assert.equal(proposal.jobId, "job-1");
  assert.equal(proposal.request.attempt, 1);
  assert.equal(typeof proposal.request.requestedRates.alpha, "number");
  assert.equal(typeof proposal.outcome.effectiveRates.alpha, "number");
  assert.equal(
    proposal.outcome.accepted,
    proposal.accepted,
    "accepted remains the clamp verdict, separate from adoption"
  );
  assert.equal(jobState!.status, "DONE");
});

test("the user's other habits feed the layered prior and are recorded per rate", async () => {
  const { resolveShrinkagePrior } = await import("@stepmark/core");
  const { db, writes } = fakeDatabase(reflections(40), {
    userEstimates: [
      {
        parameterKey: "alpha",
        value: 0.2,
        posteriorSd: 0.04,
        evidenceCount: 40,
        createdAt: new Date(0)
      },
      {
        parameterKey: "alpha",
        value: 0.3,
        posteriorSd: 0.04,
        evidenceCount: 40,
        createdAt: new Date(35 * DAY)
      }
    ]
  });
  await runHabitModelFit(db, { userId, habitId });

  const layers = writes.validations[0].metrics.layers;
  assert.ok(layers, "layer weights must be recorded with the validation run");
  assert.ok(layers.alpha.weights.user > 0);
  assert.equal(layers.alpha.weights.subject, 0, "no ACTIVE subject estimate yet");
  const expected = resolveShrinkagePrior({
    globalPrior: { mean: 0.1, sd: 0.15 },
    userEstimates: [{ mean: 0.2, sd: 0.04, count: 40 }],
    subjectEstimate: null
  });
  assert.deepEqual(layers.alpha, expected);
  const alphaRow = writes.parameters.find((row) => row.parameterKey === "alpha");
  if (alphaRow) {
    assert.ok(Math.abs(alphaRow.priorMean - expected.mean) < 1e-12);
    assert.ok(Math.abs(alphaRow.priorSd - expected.sd) < 1e-12);
  }
});

test("duplicate ACTIVE rows from one habit count once in the layered prior", async () => {
  const { resolveShrinkagePrior } = await import("@stepmark/core");
  const { db, writes } = fakeDatabase(reflections(40), {
    userEstimates: [
      {
        scopeId: "habit-b",
        parameterKey: "alpha",
        value: 0.2,
        posteriorSd: 0.04,
        evidenceCount: 40,
        createdAt: new Date(0)
      },
      {
        scopeId: "habit-b",
        parameterKey: "alpha",
        value: 0.3,
        posteriorSd: 0.04,
        evidenceCount: 40,
        createdAt: new Date(10 * DAY)
      }
    ]
  });
  await runHabitModelFit(db, { userId, habitId });

  const layers = writes.validations[0].metrics.layers;
  const expected = resolveShrinkagePrior({
    globalPrior: { mean: 0.1, sd: 0.15 },
    // Only the freshest row for that habit may inform the prior.
    userEstimates: [{ mean: 0.3, sd: 0.04, count: 40 }],
    subjectEstimate: null
  });
  assert.deepEqual(layers.alpha, expected);
});

test("closed validation history is fed back to the adaptation advisor without holdout labels", async () => {
  const { db } = fakeDatabase(reflections(40), {
    validationHistory: [
      {
        id: "v1",
        testThrough: new Date(30 * DAY),
        decision: "REJECT",
        reason: "not_better_than_last",
        metrics: {
          candidate: { ordinalLogLoss: 1.2 },
          baselines: { incumbent: { ordinalLogLoss: 1.1 }, last: { ordinalLogLoss: 1.0 } }
        }
      }
    ]
  });
  const received: unknown[] = [];
  await runHabitModelFit(
    db,
    { userId, habitId },
    {
      adapt: async (summary, feedback) => {
        received.push({ summary, feedback });
        return adaptation({ refit: false });
      }
    }
  );
  const [captured] = received as [{ summary: any; feedback: any }];
  assert.ok(captured.summary, "training summary still comes first");
  assert.equal(captured.feedback.recent.length, 1);
  assert.deepEqual(captured.feedback.recent[0], {
    decision: "REJECT",
    reason: "not_better_than_last",
    testThroughMs: 30 * DAY,
    candidateLoss: 1.2,
    incumbentLoss: 1.1,
    naiveLoss: 1.0
  });
  assert.ok(!JSON.stringify(captured.feedback).includes("predictions"));
});

test("an unrelated habit is rejected before any AI call", async () => {
  const { db, writes } = fakeDatabase(reflections(40), { owned: false });
  let aiCalls = 0;
  await assert.rejects(
    runHabitModelFit(db, { userId, habitId }, async () => {
      aiCalls++;
      return { alpha: 0.2 };
    }),
    /NOT_FOUND/
  );
  assert.equal(aiCalls, 0);
  assert.equal(writes.validations.length, 0);
});

function leasedJob(
  overrides: Partial<{
    leaseToken: string | null;
    claimExpiresAt: Date | null;
    cancelRequestedAt: Date | null;
    status: string;
    attempts: number;
  }> = {}
) {
  return {
    id: "job-1",
    status: "CLAIMED",
    leaseToken: "token-1",
    attempts: 1,
    claimExpiresAt: new Date(Date.now() + 60_000),
    cancelRequestedAt: null,
    ...overrides
  };
}

test("a fit commits parameters and completes its job atomically under a valid lease", async () => {
  const { db, writes, jobState } = fakeDatabase(reflections(40), { job: leasedJob() });
  const result = await runHabitModelFit(db, { userId, habitId }, undefined, {
    jobId: "job-1",
    leaseToken: "token-1",
    attempt: 1
  });

  assert.ok(writes.parameters.length > 0);
  assert.equal(writes.validations.length, 1);
  assert.equal(jobState!.status, "DONE");
  assert.equal(jobState!.leaseToken, null);
  assert.deepEqual(jobState!.result, result);
});

test("an expired or re-claimed attempt cannot write parameters", async () => {
  const { db, writes, jobState } = fakeDatabase(reflections(40), {
    job: leasedJob({ leaseToken: "newer-token" })
  });
  await assert.rejects(
    runHabitModelFit(db, { userId, habitId }, undefined, {
      jobId: "job-1",
      leaseToken: "stale-token",
      attempt: 1
    }),
    /JOB_LEASE_LOST/
  );
  assert.equal(writes.parameters.length, 0);
  assert.equal(writes.validations.length, 0);
  assert.equal(jobState!.status, "CLAIMED");
});

test("an expired lease window is rejected even with a matching token", async () => {
  const { db, writes } = fakeDatabase(reflections(40), {
    job: leasedJob({ claimExpiresAt: new Date(Date.now() - 1000) })
  });
  await assert.rejects(
    runHabitModelFit(db, { userId, habitId }, undefined, {
      jobId: "job-1",
      leaseToken: "token-1",
      attempt: 1
    }),
    /JOB_LEASE_LOST/
  );
  assert.equal(writes.parameters.length, 0);
});

test("owner cancellation between claim and commit blocks the parameter write", async () => {
  const { db, writes } = fakeDatabase(reflections(40), {
    job: leasedJob({ cancelRequestedAt: new Date() })
  });
  await assert.rejects(
    runHabitModelFit(db, { userId, habitId }, undefined, {
      jobId: "job-1",
      leaseToken: "token-1",
      attempt: 1
    }),
    /JOB_LEASE_LOST/
  );
  assert.equal(writes.parameters.length, 0);
});

test("a lease-held fit with insufficient evidence completes the job without consuming a holdout", async () => {
  const { db, writes, jobState } = fakeDatabase(reflections(10), { job: leasedJob() });
  const result = await runHabitModelFit(db, { userId, habitId }, undefined, {
    jobId: "job-1",
    leaseToken: "token-1",
    attempt: 1
  });
  assert.equal(result.aiStatus, "insufficient_evidence");
  assert.equal(writes.validations.length, 0);
  assert.deepEqual(jobState!.result, result);
});

test("an AI proposer failure is audited with bounded fields and falls back to math", async () => {
  const { db, writes } = fakeDatabase(reflections(40));
  const result = await runHabitModelFit(db, { userId, habitId }, async () => {
    throw Object.assign(new Error("provider timed out at 10.1.2.3"), { code: "ETIMEDOUT" });
  });
  assert.equal(result.aiStatus, "unavailable");
  assert.ok(writes.validations.length > 0, "math fallback still evaluates and persists");
  const failure = writes.proposals.find((row: any) => row.outcome?.reason === "ai_proposal_failed");
  assert.ok(failure, "an AI failure must leave an audit row");
  assert.equal(failure.accepted, false);
  assert.equal(failure.jobId, null);
  assert.equal(failure.request.errorCode, "timeout");
  assert.equal(failure.request.attempt, null);
  assert.ok(Number.isInteger(failure.durationMs) && failure.durationMs >= 0);
  assert.ok(!JSON.stringify(failure).includes("10.1.2.3"), "raw error text stays out");
  assert.ok(!JSON.stringify(failure).includes("provider timed out"));
});
