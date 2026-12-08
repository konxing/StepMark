import test from "node:test";
import assert from "node:assert/strict";
import type { HabitStateParameters, PersonalHabitFit, ValidationMetrics } from "@stepmark/core";
import { QUANT_MODELS } from "../src/server/quant-models";
import {
  planHabitFitPersistence,
  writeHabitFit,
  type HabitFitAiStatus
} from "../src/server/habit-model-fit-persistence";
import { issueHabitPredictions } from "../src/server/prediction-record-service";
import { sha256Text } from "../src/server/evidence-trace";
import { HABIT_SOURCE_POLICY_VERSION, usableHabitParameter } from "../src/server/habit-source-policy";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";
const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1")!;
const baseline = QUANT_MODELS.find((model) => model.code === "habit-evidence-baseline-v1")!;
const prior = definition.config as unknown as HabitStateParameters;

const metrics: ValidationMetrics = {
  ordinalLogLoss: 1,
  mae: 1,
  rmse: 1,
  weightedKappa: null,
  intervalCoverage: null,
  intervalWidth: null
};

/** Hand-built fit result: the promotion decision itself is covered by core tests. */
function fitResult(overrides: {
  decision: "ADOPT" | "REJECT" | "INCONCLUSIVE";
  parameters?: Partial<HabitStateParameters>;
  scoredDays?: number;
}): PersonalHabitFit {
  const scoredDays = overrides.scoredDays ?? 12;
  return {
    fit: {
      fitted: true,
      reason: "grid_posterior_estimated",
      parameters: prior,
      fittedKeys: ["alpha", "beta", "rho"],
      posteriorSd: { alpha: 0.01, beta: 0.01, rho: 0.01 },
      evidenceCount: 28,
      distinctDays: 28
    },
    source: "ai",
    candidateKeys: ["alpha", "beta", "rho"],
    parameters: { ...prior, alpha: 0.2, beta: 0.12, rho: 0.2, ...overrides.parameters },
    candidate: metrics,
    baselines: {
      last: metrics,
      median: null,
      mean: null,
      ewma: null,
      incumbent: metrics,
      math: null
    },
    validation: { decision: overrides.decision, reason: "fixture" },
    holdoutCount: 12,
    window: {
      trainFrom: 0,
      trainThrough: 27 * DAY,
      testFrom: 28 * DAY,
      testThrough: (28 + scoredDays - 1) * DAY
    },
    predictions: Array.from({ length: scoredDays }, (_, index) => ({
      atMs: (28 + index) * DAY,
      actual: 3,
      probabilities: [0, 0, 0.2, 0.6, 0.2]
    }))
  };
}

function fakeTx() {
  const writes = {
    superseded: [] as any[],
    parameters: [] as any[],
    validations: [] as any[],
    predictions: [] as any[],
    invalidated: 0,
    created: [] as any[]
  };
  const tx: any = {
    personalModelParameter: {
      findMany: async () => [],
      updateMany: async (query: any) => {
        writes.superseded.push(query);
        return { count: 1 };
      },
      createMany: async ({ data }: any) => {
        writes.parameters.push(...data);
        return { count: data.length };
      }
    },
    modelValidationRun: {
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
    quantStateSnapshot: {
      updateMany: async () => {
        writes.invalidated++;
        return { count: 1 };
      },
      create: async ({ data }: any) => {
        writes.created.push(data);
        return { id: "snapshot-1" };
      }
    },
    habitReflection: { findMany: async () => [] },
    predictionRecord: {
      createMany: async ({ data }: any) => {
        writes.predictions.push(...data);
        return { count: data.length };
      },
      findMany: async ({ where }: any) => writes.predictions
        .filter((row) => where.issuanceKey.in.includes(row.issuanceKey))
        .map((row) => ({
          issuanceKey: row.issuanceKey,
          distribution: row.distribution,
          configHash: row.configHash,
          engineVersion: row.engineVersion
        }))
    }
  };
  return { tx, writes };
}

function write(
  tx: any,
  result: PersonalHabitFit,
  aiStatus: HabitFitAiStatus = "proposed"
) {
  const plan = planHabitFitPersistence(result, prior);
  assert.ok(plan.persist, "fixture must produce a persistence plan");
  return writeHabitFit(tx, {
    userId,
    habitId,
    definition,
    baseline,
    result,
    plan: plan.persist!,
    scoredDays: plan.scoredDays,
    aiStatus,
    incumbent: prior
  });
}

test("adoption supersedes exactly the keys that moved and refreshes the shadow snapshot", async () => {
  // beta stays within 0.005 of the incumbent, so it must not be adopted or superseded.
  const result = fitResult({ decision: "ADOPT", parameters: { beta: 0.08 } });
  const plan = planHabitFitPersistence(result, prior);
  assert.equal(plan.persist?.applied, true);
  assert.deepEqual(plan.persist?.changedKeys, ["alpha", "rho"]);

  const { tx, writes } = fakeTx();
  await write(tx, result);

  assert.equal(writes.superseded.length, 1);
  assert.deepEqual(writes.superseded[0].where.parameterKey.in, ["alpha", "rho"]);
  assert.equal(writes.superseded[0].where.status, "ACTIVE");
  assert.equal(writes.superseded[0].data.status, "SUPERSEDED");
  assert.deepEqual(
    writes.parameters.map((row) => row.parameterKey),
    ["alpha", "rho"]
  );
  assert.ok(writes.parameters.every((row) => row.status === "ACTIVE"));
  assert.ok(writes.parameters.every((row) => usableHabitParameter(row, true)));
  assert.equal(writes.invalidated, 1);
  assert.equal(writes.validations.length, 1);
  assert.equal(writes.validations[0].decision, "ADOPT");
  assert.equal(writes.validations[0].metrics.fitterVersion, "sparse-ordinal-v6");
  assert.equal(writes.validations[0].metrics.scoredDays, 12);
  assert.equal(writes.validations[0].metrics.aiStatus, "proposed");
  assert.equal(writes.validations[0].metrics.sourcePolicyVersion, HABIT_SOURCE_POLICY_VERSION);
});

test("rejected candidates persist as REJECTED without superseding or refreshing", async () => {
  const result = fitResult({ decision: "REJECT" });
  const { tx, writes } = fakeTx();
  await write(tx, result);

  assert.equal(writes.superseded.length, 0);
  assert.equal(writes.invalidated, 0);
  assert.deepEqual(
    writes.parameters.map((row) => row.status),
    ["REJECTED", "REJECTED", "REJECTED"]
  );
});

test("unproven candidates persist as CANDIDATE without superseding or refreshing", async () => {
  const result = fitResult({ decision: "INCONCLUSIVE" });
  const { tx, writes } = fakeTx();
  await write(tx, result);

  assert.equal(writes.superseded.length, 0);
  assert.equal(writes.invalidated, 0);
  assert.ok(writes.parameters.every((row) => row.status === "CANDIDATE"));
});

test("a forward prediction is stored with its target window and trace versions", async () => {
  const { tx, writes } = fakeTx();
  const distribution = [0.1, 0.2, 0.4, 0.2, 0.1];
  const targetAtMs = 40 * DAY;
  const inputRevisionText = JSON.stringify([{ id: "evidence-1", revision: 3 }]);
  await issueHabitPredictions(tx, {
    userId,
    habitId,
    predictedAt: new Date(targetAtMs - 1000),
    targetAtMs,
    inputRevision: 28,
    inputRevisionText,
    inputHash: sha256Text(inputRevisionText),
    predictions: [{
      predictionRole: "CANDIDATE",
      modelCode: definition.code,
      modelVersion: definition.version,
      parameterVersion: `sha256:${"b".repeat(64)}`,
      configHash: "c".repeat(64),
      engineVersion: "ts-habit-state-space-v1",
      distribution
    }]
  });

  assert.equal(writes.predictions.length, 1);
  const [row] = writes.predictions;
  assert.equal(row.userId, userId);
  assert.equal(row.subjectType, "habit");
  assert.equal(row.subjectId, habitId);
  assert.equal(row.targetDefinition, "habit_initiation_next_day_ordinal");
  assert.equal(row.parameterVersion, `sha256:${"b".repeat(64)}`);
  assert.equal(row.modelVersion, definition.version);
  assert.equal(row.inputRevision, 28);
  assert.equal(row.inputRevisionText, inputRevisionText);
  assert.deepEqual(row.distribution, distribution);
  assert.equal(row.status, "PENDING");
  assert.ok(row.predictedAt < row.targetFrom);
  assert.equal(new Date(row.targetFrom).getTime(), targetAtMs);
  assert.equal(new Date(row.targetThrough).getTime(), 41 * DAY - 1);
});

test("fewer than eight scored holdout days yield no persistence plan", () => {
  const plan = planHabitFitPersistence(fitResult({ decision: "ADOPT", scoredDays: 7 }), prior);
  assert.equal(plan.scoredDays, 7);
  assert.equal(plan.persist, null);
});

test("the validation record carries a same-window competition verdict when baselines are present", async () => {
  const result = fitResult({ decision: "ADOPT" });
  // Tie every model to the candidate's own forecasts: equal loss, no fabricated gain.
  const rows = result.predictions.map((row) => ({ ...row }));
  result.baselinePredictions = { last: rows, incumbent: rows };
  const { tx, writes } = fakeTx();
  await write(tx, result);

  assert.equal(writes.validations.length, 1);
  const competition = writes.validations[0].metrics.competition;
  assert.ok(competition);
  assert.equal(competition.usable, true);
  assert.equal(competition.windowRole, "selection");
  assert.equal(competition.windowDays, 12);
  assert.equal(competition.improvesIncumbent, false);
  assert.deepEqual(
    competition.perModel.map((row: { id: string }) => row.id),
    ["candidate", "last", "incumbent"]
  );
});
