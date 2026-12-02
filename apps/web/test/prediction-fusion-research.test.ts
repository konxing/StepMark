import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "../src/server/db";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import {
  persistPredictionFusionOutcome,
  runPredictionFusionResearch,
  runPredictionFusionSnapshot,
  type PredictionFusionOutcome
} from "../src/server/research/prediction-fusion-service";
import {
  createPredictionFusionSnapshot,
  readPredictionFusionSnapshot,
  type FusionCandidateDto,
  type FusionTargetDto
} from "../src/server/research/prediction-fusion-repository";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const expectedSha256 = "ddea94a3022dbd53e88474d2ddc470220004b7bab5b5115fb828d1789fcf8042";
assert.equal(createHash("sha256").update(readFileSync(binaryPath)).digest("hex"), expectedSha256);
const runtime = {
  native: new RustResearchAdapter({ binaryPath, expectedSha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const DAY = 86_400_000;
const asOfMs = 30 * DAY;

function distribution(actual: number, perfect: boolean): number[] {
  if (!perfect) return [0.2, 0.2, 0.2, 0.2, 0.2];
  return Array.from({ length: 5 }, (_, index) => index === actual ? 1 : 0);
}

function makeTargets(count = 20, mode: "positive" | "negative" = "positive"): FusionTargetDto[] {
  return Array.from({ length: count }, (_, index) => {
    const targetFromMs = (index + 1) * DAY;
    const actual = index % 5;
    const training = index < Math.floor(count / 2);
    const candidates: FusionCandidateDto[] = [
      {
        candidateId: "challenger",
        candidateVersion: "challenger-v1",
        generatedAtMs: targetFromMs - 1_000,
        probabilities: distribution(actual, mode === "positive" || training)
      },
      {
        candidateId: "incumbent",
        candidateVersion: "incumbent-v1",
        generatedAtMs: targetFromMs - 1_000,
        probabilities: distribution(actual, mode === "negative" && !training)
      }
    ];
    return {
      targetKey: `target-${index}`,
      predictAtMs: targetFromMs - 1_000,
      targetFromMs,
      targetThroughMs: targetFromMs + DAY - 1,
      scale: "ordinal_0_4",
      actual,
      labelAvailableAtMs: targetFromMs + DAY,
      candidates
    };
  });
}

function stage(outcome: PredictionFusionOutcome, purpose: "select" | "predict" | "score") {
  const found = outcome.executions.find((entry) => entry.purpose === purpose);
  assert.ok(found);
  assert.equal(found.result.stage, purpose);
  return found;
}

async function seedSnapshot(userId: string, habitId: string, targets: readonly FusionTargetDto[]) {
  const rows = targets.flatMap((target) => target.candidates.map((candidate) => ({
    id: randomUUID(),
    userId,
    subjectType: "habit",
    subjectId: habitId,
    targetDefinition: "habit_initiation_next_day_ordinal",
    modelCode: candidate.candidateId,
    parameterVersion: `${candidate.candidateVersion}-parameters`,
    modelVersion: candidate.candidateVersion,
    engineVersion: "fixture-c17-v1",
    predictionRole: candidate.candidateId === "incumbent" ? "INCUMBENT" : "CANDIDATE",
    issuanceKey: createHash("sha256").update(`${habitId}:${target.targetKey}:${candidate.candidateId}`).digest("hex"),
    inputHash: createHash("sha256").update("frozen-input").digest("hex"),
    configHash: "b".repeat(64),
    inputRevisionText: "frozen-input",
    inputRevision: 1,
    predictedAt: new Date(target.predictAtMs),
    targetFrom: new Date(target.targetFromMs),
    targetThrough: new Date(target.targetThroughMs),
    distribution: candidate.probabilities,
    status: "SCORED",
    resolvedAt: new Date(target.labelAvailableAtMs),
    realizedLevel: target.actual,
    ordinalLogLoss: 0.5,
    outcomeEvidenceId: `evidence-${target.targetKey}`,
    outcomeEvidenceRevision: 1,
    createdAt: new Date(target.predictAtMs)
  })));
  await db.predictionRecord.createMany({ data: rows });
}

test("frozen out-of-sample DB candidates retain negative fusion gain and all real Rust traces", async () => {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "fusion research", action: "compare frozen candidates" },
    select: { id: true }
  });
  const targets = makeTargets(20, "negative");
  await seedSnapshot(user.id, habit.id, targets);
  const job = await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "habit",
      subjectId: habit.id,
      modelCode: "stacking-time-v1",
      requestSource: "new_evidence",
      jobType: "prediction_fusion",
      dedupeKey: `fusion-test-${randomUUID()}`,
      status: "CLAIMED",
      attempts: 2,
      requestedRevision: 4,
      leaseToken: "fusion-current-lease",
      claimExpiresAt: new Date(asOfMs + 600_000)
    },
    select: { id: true }
  });
  const outcome = await runPredictionFusionResearch(db, {
    userId: user.id,
    habitId: habit.id,
    jobId: job.id,
    asOfMs,
    dataOrigin: "synthetic"
  }, runtime);
  assert.equal(outcome.modelCode, "stacking-time-v1");
  assert.equal(outcome.mode, "fusion");
  assert.equal(outcome.adoptionAllowed, false);
  assert.equal(outcome.executions.length, 3);
  const selected = stage(outcome, "select");
  const predicted = stage(outcome, "predict");
  const scored = stage(outcome, "score");
  assert.equal(selected.result.status, "OK");
  assert.equal((predicted.result.output.predictions as unknown[]).length, 20);
  assert.equal(scored.result.output.weightsFrozen, true);
  assert.ok((scored.result.output.improvementOverIncumbent as number) < 0);
  assert.equal(scored.result.output.improvesIncumbent, false);
  assert.ok(outcome.executions.every((entry) => entry.trace.resourceUsage !== undefined));

  assert.deepEqual(await persistPredictionFusionOutcome(db, {
    userId: user.id,
    habitId: habit.id,
    fence: {
      jobId: job.id,
      leaseToken: "fusion-current-lease",
      attempt: 2,
      requestedRevision: 4
    }
  }, outcome), { persisted: true });
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } });
  const persisted = stored.result as unknown as PredictionFusionOutcome;
  assert.equal(stored.status, "DONE");
  assert.equal(stored.modelVersion, "stacking-time-v1@0.1.0");
  assert.equal(stored.engineSha256, expectedSha256);
  assert.equal(persisted.executions.length, 3);
  assert.ok((persisted.executions[2]!.result.output.improvementOverIncumbent as number) < 0);
  for (const entry of persisted.executions) {
    assert.equal(entry.trace.requestHash, createHash("sha256").update(entry.trace.requestText).digest("hex"));
    assert.equal(entry.trace.responseHash, createHash("sha256").update(entry.trace.responseText).digest("hex"));
    assert.equal(entry.result.adoptionAllowed, false);
  }
  assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 40);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
});

test("future-label perturbation cannot change selection but is retained in outer scoring", async () => {
  const originalTargets = makeTargets();
  const alteredTargets = originalTargets.map((target, index) => index < 10 ? target : {
    ...target,
    actual: (target.actual + 1) % 5
  });
  const original = await runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(originalTargets, "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    runtime
  );
  const altered = await runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(alteredTargets, "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    runtime
  );
  const originalLocked = stage(original, "select").result.output.locked as Record<string, unknown>;
  const alteredLocked = stage(altered, "select").result.output.locked as Record<string, unknown>;
  assert.equal(originalLocked.configHash, alteredLocked.configHash);
  assert.deepEqual(originalLocked.weights, alteredLocked.weights);
  assert.notEqual(
    stage(original, "score").result.output.improvementOverIncumbent,
    stage(altered, "score").result.output.improvementOverIncumbent
  );
  assert.equal(altered.adoptionAllowed, false);
});

test("the application refuses to predict or score from a fusion config without its SHA-256", async () => {
  const runs: string[] = [];
  const native = {
    describe: () => runtime.native.describe(),
    run: async (request: any, control: any) => {
      runs.push(request.stage);
      const executed = await runtime.native.run(request, control);
      if (request.stage !== "select") return executed;
      const result = structuredClone(executed.result);
      delete (result.output.locked as Record<string, unknown>).configHash;
      return { ...executed, result };
    }
  };
  await assert.rejects(runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(makeTargets(), "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    { native, control: runtime.control }
  ), /NATIVE_INVALID_RESPONSE/);
  assert.deepEqual(runs, ["select"]);
});

test("duplicate targets, misaligned layouts and insufficient windows fail closed", async () => {
  const base = makeTargets();
  const duplicate = [...base, { ...base[0]! }];
  await assert.rejects(
    runPredictionFusionSnapshot(createPredictionFusionSnapshot(duplicate, "incumbent"), {
      jobId: randomUUID(), asOfMs, dataOrigin: "synthetic"
    }, runtime),
    /NATIVE_INVALID_REQUEST|NATIVE_RESEARCH_DUPLICATE_TARGET/
  );

  const misaligned = base.map((target, index) => index === 0
    ? { ...target, candidates: [target.candidates[0]!] }
    : target);
  await assert.rejects(
    runPredictionFusionSnapshot(createPredictionFusionSnapshot(misaligned, "incumbent"), {
      jobId: randomUUID(), asOfMs, dataOrigin: "synthetic"
    }, runtime),
    /NATIVE_INVALID_REQUEST|NATIVE_RESEARCH_CANDIDATE_SET_MISMATCH/
  );

  const wrongVersion = base.map((target, index) => index === 1
    ? {
        ...target,
        candidates: target.candidates.map((candidate) => candidate.candidateId === "challenger"
          ? { ...candidate, candidateVersion: "unexpected-version" }
          : candidate)
      }
    : target);
  await assert.rejects(
    runPredictionFusionSnapshot(createPredictionFusionSnapshot(wrongVersion, "incumbent"), {
      jobId: randomUUID(), asOfMs, dataOrigin: "synthetic"
    }, runtime),
    /NATIVE_INVALID_REQUEST|NATIVE_RESEARCH_CANDIDATE_VERSION_MISMATCH/
  );

  const futureCandidate = base.map((target, index) => index === 0
    ? {
        ...target,
        candidates: target.candidates.map((candidate) => ({
          ...candidate,
          generatedAtMs: target.predictAtMs + 1
        }))
      }
    : target);
  await assert.rejects(
    runPredictionFusionSnapshot(createPredictionFusionSnapshot(futureCandidate, "incumbent"), {
      jobId: randomUUID(), asOfMs, dataOrigin: "synthetic"
    }, runtime),
    /NATIVE_INVALID_REQUEST|NATIVE_RESEARCH_FUTURE_CANDIDATE/
  );

  const wrongScale = base.map((target, index) => index === 0
    ? {
        ...target,
        scale: "binary" as const,
        actual: target.actual % 2,
        candidates: target.candidates.map((candidate) => ({
          ...candidate,
          probabilities: [0.5, 0.5]
        }))
      }
    : target);
  const wrongScaleOutcome = await runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(wrongScale, "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    runtime
  );
  assert.equal(stage(wrongScaleOutcome, "select").result.status, "INVALID");
  assert.deepEqual(stage(wrongScaleOutcome, "select").result.reasonCodes, ["SCALE_MISMATCH"]);
  assert.equal(wrongScaleOutcome.executions.length, 1);

  const insufficient = await runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(makeTargets(8), "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    runtime
  );
  assert.equal(stage(insufficient, "select").result.status, "INSUFFICIENT");
  assert.deepEqual(stage(insufficient, "select").result.reasonCodes, ["INSUFFICIENT_TARGETS"]);
  assert.equal(insufficient.executions.length, 1);
});

test("backfilled or incompletely traced prediction rows are not fusion candidates", async () => {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "frozen fusion inputs", action: "reject backfilled candidates" },
    select: { id: true }
  });
  await seedSnapshot(user.id, habit.id, makeTargets());
  await db.predictionRecord.updateMany({
    where: { userId: user.id },
    data: { configHash: null }
  });
  const missingTrace = await readPredictionFusionSnapshot(db, {
    userId: user.id,
    habitId: habit.id,
    asOfMs
  });
  assert.equal(missingTrace.targets.length, 0);

  await db.predictionRecord.updateMany({
    where: { userId: user.id },
    data: {
      configHash: "b".repeat(64),
      createdAt: new Date(25 * DAY)
    }
  });
  const backfilled = await readPredictionFusionSnapshot(db, {
    userId: user.id,
    habitId: habit.id,
    asOfMs
  });
  assert.equal(backfilled.targets.length, 0);
});

test("fusion panel uses only the approved non-adoption explanation", () => {
  const source = readFileSync(
    resolve(import.meta.dirname, "../src/app/dashboard/habit-model-fit-panel.tsx"),
    "utf8"
  );
  assert.match(source, /融合结果仅作研究对照，不会自动晋级或替换正式模型。/u);
  assert.match(source, /improvementOverIncumbent/u);
  assert.match(source, /native_research_batch/u);
  assert.match(source, /executions/u);
  assert.doesNotMatch(source, /采用融合|应用融合|替换正式模型参数/u);
});

test("fusion panel preserves select-only INSUFFICIENT and existing score metrics", async () => {
  const insufficient = await runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(makeTargets(8), "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    runtime
  );
  const source = readFileSync(
    resolve(import.meta.dirname, "../src/app/dashboard/habit-model-fit-panel.tsx"),
    "utf8"
  );
  assert.match(source, /融合研究证据不足/u);
  assert.match(source, /reasonCodes/u);
  assert.match(source, /融合研究处理失败/u);

  const { fusionResearchFromJobResult } = await import("../src/app/dashboard/habit-model-fit-panel");
  assert.deepEqual(fusionResearchFromJobResult(insufficient), {
    modelCode: "stacking-time-v1",
    status: "INSUFFICIENT",
    adoptionAllowed: false,
    futureTargets: null,
    improvementOverIncumbent: null,
    improvementInterval95: null,
    reasonCodes: ["INSUFFICIENT_TARGETS"]
  });

  const completed = await runPredictionFusionSnapshot(
    createPredictionFusionSnapshot(makeTargets(20), "incumbent"),
    { jobId: randomUUID(), asOfMs, dataOrigin: "synthetic" },
    runtime
  );
  const score = stage(completed, "score").result;
  const projected = fusionResearchFromJobResult(completed);
  assert.equal(projected?.status, "OK");
  assert.equal(projected?.futureTargets, 10);
  assert.equal(projected?.improvementOverIncumbent, score.output.improvementOverIncumbent);
  assert.deepEqual(projected?.improvementInterval95, score.output.improvementInterval95);
  assert.deepEqual(projected?.reasonCodes, []);
});
