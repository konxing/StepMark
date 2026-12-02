import test, { beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { HabitStateParameters } from "@stepmark/core";
import { getDb } from "../src/server/db";
import { canonicalJsonText, sha256Text } from "../src/server/evidence-trace";
import type { HabitFitRuntime, HabitModelFitResult } from "../src/server/habit-model-fit-service";
import { enqueueHabitFitCheck, processModelFitJobs } from "../src/server/model-fit-queue";
import { CHabitFitAdapter } from "../src/server/native/c-habit-fit-adapter";
import { QUANT_MODELS } from "../src/server/quant-models";
import { readHabitObservationSnapshot } from "../src/server/quant-snapshots";
import { ABILITY_RESEARCH_CAPABILITIES } from "../src/server/research/research-capabilities";

if (!process.env.STEPMARK_ISOLATED_SCRATCH_ROOT) {
  throw new Error("MODEL_REPLACEMENT_REQUIRES_ISOLATED_POSTGRES_WRAPPER");
}
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert.equal(databaseUrl.hostname, "127.0.0.1");
assert.equal(databaseUrl.username, "stepmark");

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const nativeEngineVersion = "stepmark-habit-fit-c17-v1";
const tsEngineVersion = "ts-habit-state-space-v1";
const binaryPath = resolve(
  coreRoot,
  "native/bin",
  process.platform === "win32" ? `${nativeEngineVersion}.exe` : nativeEngineVersion
);
const manifest = JSON.parse(readFileSync(`${binaryPath}.manifest.json`, "utf8")) as {
  binarySha256: string;
};
const control = { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 128 };
const nativeRuntime = {
  native: new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 }),
  control
} satisfies HabitFitRuntime;
const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
const baseline = QUANT_MODELS.find((model) => model.code === "habit-evidence-baseline-v1");
assert.ok(definition);
assert.ok(baseline);
const prior = definition.config as unknown as HabitStateParameters;
const registeredModelsAtLoad = QUANT_MODELS.map((model) => ({
  code: model.code,
  version: model.version,
  status: model.status
}));
const completed = { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 };
const failed = { recovered: 0, claimed: 1, completed: 0, failed: 1, skipped: 0 };

beforeEach(async () => {
  // The wrapper database is shared when several test files are selected. Match
  // the existing PostgreSQL queue suite and quarantine earlier files' due work.
  await db.modelFitJob.updateMany({
    where: { status: { in: ["PENDING", "CLAIMED"] } },
    data: {
      status: "CANCELLED",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: "model_replacement_test_isolation"
    }
  });
});

type Owner = { userId: string; habitId: string };

async function createOwner(t: TestContext, label: string): Promise<Owner> {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => {
    await db.user.deleteMany({ where: { id: user.id } });
  });
  const habit = await db.habit.create({
    data: { userId: user.id, title: label, action: "verify real model replacement" },
    select: { id: true }
  });
  return { userId: user.id, habitId: habit.id };
}

async function addEvidence(owner: Owner, count = 40) {
  const start = Date.parse("2026-10-01T12:00:00Z");
  await db.habitReflection.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      habitId: owner.habitId,
      initiationLevel: [4, 3, 1, 2, 3, 4][index % 6],
      observedAt: new Date(start + index * 86_400_000),
      timePrecision: "day",
      aiConsent: false
    }))
  });
}

async function enqueue(owner: Owner, dayKey: string) {
  const receipt = await enqueueHabitFitCheck(db, {
    ...owner,
    source: "new_evidence",
    scope: "model-replacement-acceptance",
    dayKey
  });
  assert.ok(receipt);
  return receipt;
}

async function processOne(runtime: HabitFitRuntime | undefined, now: Date) {
  const options = {
    now,
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000
  };
  // The reference path deliberately omits habitFitRuntime. No runFit override is
  // used for either engine, so claiming, validation and persistence stay shared.
  return runtime
    ? processModelFitJobs(db, { ...options, habitFitRuntime: runtime })
    : processModelFitJobs(db, options);
}

async function readJob(jobId: string) {
  return db.modelFitJob.findUniqueOrThrow({ where: { id: jobId } });
}

function jobResult(job: Awaited<ReturnType<typeof readJob>>): HabitModelFitResult {
  assert.ok(job.result && typeof job.result === "object" && !Array.isArray(job.result));
  return job.result as unknown as HabitModelFitResult;
}

function assertDoneJob(job: Awaited<ReturnType<typeof readJob>>, engineVersion: string) {
  assert.equal(job.status, "DONE");
  assert.equal(job.lastError, null);
  assert.equal(job.modelVersion, "habit-state-space-v1@2");
  assert.equal(job.engineVersion, engineVersion);
  assert.match(job.parameterVersion ?? "", /^sha256:[a-f0-9]{64}$/);
  assert.ok(job.inputRevisionText);
  assert.equal(job.evidenceRevisionHash, sha256Text(job.inputRevisionText!));
}

function assertNativeJob(job: Awaited<ReturnType<typeof readJob>>) {
  assertDoneJob(job, nativeEngineVersion);
  assert.equal(job.engineSha256, manifest.binarySha256);
  assert.equal(job.protocolVersion, 1);
  assert.equal(job.schemaVersion, 1);
  assert.ok(job.requestText && job.responseText);
  assert.equal(job.requestHash, sha256Text(job.requestText!));
  assert.equal(job.responseHash, sha256Text(job.responseText!));
  const request = JSON.parse(job.requestText!) as {
    operation?: string;
    request?: { observations?: unknown[]; maxThreads?: number };
  };
  assert.equal(request.operation, "personal-fit");
  assert.equal(request.request?.observations?.length, 40);
  assert.equal(request.request?.maxThreads, 1);
  assert.equal(jobResult(job).nativeTraceCount, 2);
}

function assertTypeScriptJob(job: Awaited<ReturnType<typeof readJob>>) {
  assertDoneJob(job, tsEngineVersion);
  assert.equal(job.engineSha256, null);
  assert.equal(job.protocolVersion, null);
  assert.equal(job.schemaVersion, null);
  assert.equal(job.requestText, null);
  assert.equal(job.responseText, null);
  assert.equal(job.requestHash, null);
  assert.equal(job.responseHash, null);
  assert.equal("nativeTraceCount" in jobResult(job), false);
}

async function readParameters(owner: Owner) {
  const rows = await db.personalModelParameter.findMany({
    where: { userId: owner.userId, scopeType: "habit", scopeId: owner.habitId },
    orderBy: [{ parameterKey: "asc" }, { id: "asc" }],
    include: {
      modelVersion: { select: { code: true, version: true, status: true } }
    }
  });
  assert.ok(rows.length > 0);
  return rows.map((row) => ({
    parameterKey: row.parameterKey,
    value: row.value,
    priorMean: row.priorMean,
    priorSd: row.priorSd,
    posteriorSd: row.posteriorSd,
    evidenceCount: row.evidenceCount,
    fittedThrough: row.fittedThrough?.toISOString() ?? null,
    status: row.status,
    reason: row.reason,
    modelCode: row.modelVersion.code,
    modelVersion: row.modelVersion.version,
    modelStatus: row.modelVersion.status
  }));
}

function completeParameters(rows: Awaited<ReturnType<typeof readParameters>>): HabitStateParameters {
  const parameters: HabitStateParameters = { ...prior, thresholds: [...prior.thresholds] };
  for (const row of rows) {
    if (row.parameterKey === "alpha" || row.parameterKey === "beta" || row.parameterKey === "rho") {
      parameters[row.parameterKey] = row.value;
    }
  }
  return parameters;
}

function parameterVersion(parameters: HabitStateParameters) {
  return `sha256:${sha256Text(canonicalJsonText(parameters))}`;
}

async function readOnlyValidation(owner: Owner) {
  const rows = await db.modelValidationRun.findMany({
    where: { userId: owner.userId, subjectType: "habit", subjectId: owner.habitId },
    include: { candidateModelVersion: true, baselineModelVersion: true }
  });
  assert.equal(rows.length, 1);
  return rows[0]!;
}

// The existing contract records fitted training rows (28 for this 40-row fixture)
// in inputRevision; the exact 40-row manifest remains in inputRevisionText.
async function readPredictions(owner: Owner, jobId: string, evidenceCount = 28) {
  const job = await readJob(jobId);
  const rows = await db.predictionRecord.findMany({
    where: {
      userId: owner.userId,
      subjectType: "habit",
      subjectId: owner.habitId,
      jobId
    },
    orderBy: { predictionRole: "asc" }
  });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.predictionRole), ["CANDIDATE", "INCUMBENT"]);
  for (const row of rows) {
    assert.equal(row.modelCode, "habit-state-space-v1");
    assert.equal(row.modelVersion, definition.version);
    // forecastHabitNextDay is intentionally still the TS signing path. The C17
    // traces belong to fitting, not a fabricated native forecast on these rows.
    assert.equal(row.engineVersion, tsEngineVersion);
    assert.equal(row.configHash, sha256Text(canonicalJsonText(definition.config)));
    assert.equal(row.inputRevision, evidenceCount);
    assert.equal(row.inputRevisionText, job.inputRevisionText);
    assert.equal(row.inputHash, job.evidenceRevisionHash);
    assert.equal(row.status, "PENDING");
    assert.match(row.issuanceKey ?? "", /^[a-f0-9]{64}$/);
    assert.ok(row.predictedAt < row.targetFrom);
    assert.ok(row.targetFrom <= row.targetThrough);
    assert.ok(Array.isArray(row.distribution));
    assert.equal(row.distribution.length, 5);
    assert.ok(row.distribution.every((value) => typeof value === "number" && Number.isFinite(value)));
  }
  assert.equal(rows[0]!.parameterVersion, job.parameterVersion);
  assert.equal(rows[1]!.parameterVersion, parameterVersion(prior));
  return rows;
}

function assertClose(actual: unknown, expected: unknown, path = "result") {
  if (typeof expected === "number") {
    assert.equal(typeof actual, "number", path);
    assert.ok(Number.isFinite(actual), `${path}: non-finite number`);
    assert.ok(
      Math.abs((actual as number) - expected) <= 1e-12,
      `${path}: ${String(actual)} != ${expected} (absolute tolerance 1e-12)`
    );
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), path);
    assert.equal(actual.length, expected.length, path);
    expected.forEach((entry, index) => assertClose(actual[index], entry, `${path}[${index}]`));
    return;
  }
  if (expected !== null && typeof expected === "object") {
    assert.ok(actual !== null && typeof actual === "object" && !Array.isArray(actual), path);
    const actualObject = actual as Record<string, unknown>;
    const expectedObject = expected as Record<string, unknown>;
    assert.deepEqual(Object.keys(actualObject).sort(), Object.keys(expectedObject).sort(), path);
    for (const [key, value] of Object.entries(expectedObject)) {
      assertClose(actualObject[key], value, `${path}.${key}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, path);
}

function assertResearchAndRegistryUnchanged() {
  assert.ok(ABILITY_RESEARCH_CAPABILITIES.length > 0);
  assert.ok(ABILITY_RESEARCH_CAPABILITIES.every((capability) =>
    capability.role === "research" &&
    capability.status === "RESEARCH" &&
    capability.adoptionAllowed === false
  ));
  assert.deepEqual(QUANT_MODELS.map((model) => ({
    code: model.code,
    version: model.version,
    status: model.status
  })), registeredModelsAtLoad);
  assert.equal(definition.status, "SHADOW");
  assert.equal(baseline.status, "ACTIVE");
}

async function persistenceSnapshot(owner: Owner) {
  const [parameters, predictions, validations, snapshots, models] = await Promise.all([
    db.personalModelParameter.findMany({
      where: { userId: owner.userId },
      orderBy: { id: "asc" },
      include: { modelVersion: true }
    }),
    db.predictionRecord.findMany({ where: { userId: owner.userId }, orderBy: { id: "asc" } }),
    db.modelValidationRun.findMany({ where: { userId: owner.userId }, orderBy: { id: "asc" } }),
    db.quantStateSnapshot.findMany({ where: { userId: owner.userId }, orderBy: { id: "asc" } }),
    db.modelVersion.findMany({
      where: { code: { in: [definition.code, baseline.code] } },
      orderBy: [{ code: "asc" }, { version: "asc" }]
    })
  ]);
  return JSON.stringify({ parameters, predictions, validations, snapshots, models });
}

test("real TS and C17 executors share one queue and validation chain without promotion", async (t) => {
  assertResearchAndRegistryUnchanged();
  const tsOwner = await createOwner(t, "TS reference replacement candidate");
  const nativeOwner = await createOwner(t, "C17 native replacement candidate");
  await Promise.all([addEvidence(tsOwner), addEvidence(nativeOwner)]);
  const [tsSnapshot, nativeSnapshot] = await Promise.all([
    readHabitObservationSnapshot(db, tsOwner.userId, tsOwner.habitId, 500),
    readHabitObservationSnapshot(db, nativeOwner.userId, nativeOwner.habitId, 500)
  ]);
  const observations = (snapshot: typeof tsSnapshot) => snapshot.observations.self_rating.map((row) => ({
    atMs: row.atMs,
    level: row.level,
    transition: row.transition
  }));
  assert.equal(observations(tsSnapshot).length, 40);
  assert.deepEqual(observations(tsSnapshot), observations(nativeSnapshot));

  const tsReceipt = await enqueue(tsOwner, "2026-12-01");
  assert.deepEqual(await processOne(undefined, new Date()), completed);
  const tsJob = await readJob(tsReceipt.jobId);
  assertTypeScriptJob(tsJob);
  assert.equal(tsJob.inputRevisionText, canonicalJsonText(tsSnapshot.evidence));

  const nativeReceipt = await enqueue(nativeOwner, "2026-12-01");
  assert.deepEqual(await processOne(nativeRuntime, new Date()), completed);
  const nativeJob = await readJob(nativeReceipt.jobId);
  assertNativeJob(nativeJob);
  assert.equal(nativeJob.inputRevisionText, canonicalJsonText(nativeSnapshot.evidence));

  const [tsValidation, nativeValidation, tsParameters, nativeParameters] = await Promise.all([
    readOnlyValidation(tsOwner),
    readOnlyValidation(nativeOwner),
    readParameters(tsOwner),
    readParameters(nativeOwner)
  ]);
  assert.deepEqual(
    { decision: tsValidation.decision, reason: tsValidation.reason },
    { decision: nativeValidation.decision, reason: nativeValidation.reason }
  );
  assertClose(tsValidation.metrics, nativeValidation.metrics, "validation.metrics");
  assertClose(tsParameters, nativeParameters, "personalParameters");
  assert.equal(tsValidation.candidateModelVersion.code, definition.code);
  assert.equal(nativeValidation.candidateModelVersion.code, definition.code);
  assert.equal(tsValidation.candidateModelVersion.version, definition.version);
  assert.equal(nativeValidation.candidateModelVersion.version, definition.version);
  assert.equal(tsValidation.candidateModelVersion.status, "SHADOW");
  assert.equal(nativeValidation.candidateModelVersion.status, "SHADOW");

  const tsResult = jobResult(tsJob);
  const nativeResult = jobResult(nativeJob);
  assert.equal(tsResult.decision, tsValidation.decision);
  assert.equal(tsResult.reason, tsValidation.reason);
  assert.equal(nativeResult.decision, nativeValidation.decision);
  assert.equal(nativeResult.reason, nativeValidation.reason);
  const { nativeTraceCount: _tsTraceCount, ...tsBusiness } = tsResult;
  const { nativeTraceCount: _nativeTraceCount, ...nativeBusiness } = nativeResult;
  assert.deepEqual(tsBusiness, nativeBusiness);

  const tsCompleteParameters = completeParameters(tsParameters);
  const nativeCompleteParameters = completeParameters(nativeParameters);
  assert.equal(tsJob.parameterVersion, parameterVersion(tsCompleteParameters));
  assert.equal(nativeJob.parameterVersion, parameterVersion(nativeCompleteParameters));
  if (canonicalJsonText(tsCompleteParameters) === canonicalJsonText(nativeCompleteParameters)) {
    assert.equal(tsJob.parameterVersion, nativeJob.parameterVersion);
  }

  const [tsPredictions, nativePredictions] = await Promise.all([
    readPredictions(tsOwner, tsReceipt.jobId),
    readPredictions(nativeOwner, nativeReceipt.jobId)
  ]);
  assertClose(
    tsPredictions.map((row) => ({ role: row.predictionRole, distribution: row.distribution })),
    nativePredictions.map((row) => ({ role: row.predictionRole, distribution: row.distribution })),
    "forwardPredictions"
  );
  const modelRows = await db.modelVersion.findMany({
    where: { code: { in: [definition.code, baseline.code] } }
  });
  assert.equal(modelRows.find((row) => row.code === definition.code)?.status, "SHADOW");
  assert.equal(modelRows.find((row) => row.code === baseline.code)?.status, "ACTIVE");
  assertResearchAndRegistryUnchanged();
});

test("invalid native pins fail closed and an explicit TS rollback preserves C17 history", async (t) => {
  const owner = await createOwner(t, "native failure and explicit TS rollback");
  await addEvidence(owner);
  const queueNow = new Date();

  const initialReceipt = await enqueue(owner, "2026-12-01");
  assert.deepEqual(await processOne(nativeRuntime, queueNow), completed);
  const initialJob = await readJob(initialReceipt.jobId);
  assertNativeJob(initialJob);
  await readPredictions(owner, initialReceipt.jobId);
  const lastValid = await persistenceSnapshot(owner);

  const missingReceipt = await enqueue(owner, "2026-12-02");
  const missingRuntime = {
    native: new CHabitFitAdapter({
      binaryPath: resolve(coreRoot, "native/bin/model-replacement-not-present.exe"),
      expectedSha256: manifest.binarySha256
    }),
    control
  } satisfies HabitFitRuntime;
  assert.deepEqual(await processOne(missingRuntime, queueNow), failed);
  const missingJob = await readJob(missingReceipt.jobId);
  assert.equal(missingJob.status, "PENDING");
  assert.equal(missingJob.attempts, 1);
  assert.equal(missingJob.lastError, "NATIVE_BINARY_UNAVAILABLE");
  assert.equal(missingJob.engineVersion, null);
  assert.equal(missingJob.requestText, null);
  assert.equal(missingJob.responseText, null);
  assert.equal(missingJob.parameterVersion, null);
  assert.ok(missingJob.notBefore && missingJob.notBefore > queueNow);
  assert.equal(await persistenceSnapshot(owner), lastValid);

  const wrongHashReceipt = await enqueue(owner, "2026-12-03");
  const wrongHashRuntime = {
    native: new CHabitFitAdapter({ binaryPath, expectedSha256: "0".repeat(64) }),
    control
  } satisfies HabitFitRuntime;
  assert.deepEqual(await processOne(wrongHashRuntime, queueNow), failed);
  const wrongHashJob = await readJob(wrongHashReceipt.jobId);
  assert.equal(wrongHashJob.status, "PENDING");
  assert.equal(wrongHashJob.attempts, 1);
  assert.equal(wrongHashJob.lastError, "NATIVE_BINARY_HASH_MISMATCH");
  assert.equal(wrongHashJob.engineVersion, null);
  assert.equal(wrongHashJob.requestText, null);
  assert.equal(wrongHashJob.responseText, null);
  assert.equal(wrongHashJob.parameterVersion, null);
  assert.ok(wrongHashJob.notBefore && wrongHashJob.notBefore > queueNow);
  assert.equal(await persistenceSnapshot(owner), lastValid);

  const rollbackReceipt = await enqueue(owner, "2026-12-04");
  assert.deepEqual(await processOne(undefined, queueNow), completed);
  const rollbackJob = await readJob(rollbackReceipt.jobId);
  assertTypeScriptJob(rollbackJob);
  assert.equal(rollbackJob.modelVersion, initialJob.modelVersion);
  assert.equal(jobResult(rollbackJob).decision, "INCONCLUSIVE");
  assert.equal(jobResult(rollbackJob).reason, "no_unused_holdout");
  assert.equal(jobResult(rollbackJob).applied, false);

  // A separate rollback job leaves the previous C17 DONE record and all atomic
  // persistence outputs untouched; neither failed pin silently ran TypeScript.
  assert.deepEqual(await readJob(initialReceipt.jobId), initialJob);
  assert.equal(await persistenceSnapshot(owner), lastValid);
  assert.equal((await readJob(missingReceipt.jobId)).lastError, "NATIVE_BINARY_UNAVAILABLE");
  assert.equal((await readJob(wrongHashReceipt.jobId)).lastError, "NATIVE_BINARY_HASH_MISMATCH");
  const historicalPredictions = await readPredictions(owner, initialReceipt.jobId);
  assert.ok(historicalPredictions.every((row) => row.jobId === initialReceipt.jobId));
  assert.equal(await db.predictionRecord.count({ where: { jobId: rollbackReceipt.jobId } }), 0);
  const jobs = await db.modelFitJob.findMany({ where: { userId: owner.userId } });
  assert.equal(jobs.filter((job) => job.status === "DONE").length, 2);
  assert.deepEqual(
    new Set(jobs.filter((job) => job.status === "DONE").map((job) => job.engineVersion)),
    new Set([nativeEngineVersion, tsEngineVersion])
  );
  assertResearchAndRegistryUnchanged();
});
