import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RunResult } from "@stepmark/core/ai-native";
import { getDb } from "../src/server/db";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import {
  enqueueAbilityResearchCheck,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { readAbilityEvidenceSnapshot } from "../src/server/research/ability-research-repository";
import {
  executableResearchCapabilities,
  validateResearchPlan
} from "../src/server/research/research-capabilities";
import { deterministicResearchPlan } from "../src/server/research/research-planner";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const control = { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 };
const native = new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 });
const runtime = { native, control };
const asOf = new Date("2026-12-01T00:00:00.000Z");
const observedStart = Date.parse("2026-10-01T00:00:00.000Z");

async function owner() {
  return db.user.create({ data: {}, select: { id: true } });
}

async function calibratedTask(rubricVersion = "rubric-v2", calibration: unknown = undefined) {
  const construct = await db.construct.upsert({
    where: { code: `research-${rubricVersion}` },
    create: {
      code: `research-${rubricVersion}`,
      title: "B06 integration",
      version: "1",
      metadata: {}
    },
    update: {}
  });
  return db.task.create({
    data: {
      constructCode: construct.code,
      version: "1",
      rubricVersion,
      skillCode: "logic",
      content: { fixture: true },
      calibration: calibration === undefined ? {
        calibrationVersion: "cal-2026-10",
        rubricVersion,
        effectiveFrom: "2026-09-01T00:00:00.000Z"
      } : calibration
    },
    select: { id: true }
  });
}

async function addEvidence(input: {
  userId: string;
  taskId: string;
  abilityCode?: string;
  index: number;
  level: number;
  assistanceLevel?: string;
  createdAt?: Date;
}) {
  const occurred = new Date(observedStart + input.index * 86_400_000);
  return db.workEvidence.create({
    data: {
      userId: input.userId,
      domain: input.abilityCode ?? "thinking",
      abilityCode: input.abilityCode ?? "thinking",
      stage: 2,
      actionQuote: `private action ${randomUUID()}`,
      outcomeQuote: `private outcome ${randomUUID()}`,
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: occurred.toISOString().slice(0, 10),
      modelId: "b06-test",
      rubric: "work-evidence-v2",
      taskId: input.taskId,
      observedOn: occurred,
      subdimension: "logic",
      behaviorLevel: input.level,
      assistanceLevel: input.assistanceLevel ?? "independent",
      independentContribution: true,
      taskDifficulty: "moderate",
      reviewStatus: "system_verified",
      confidence: 1,
      timePrecision: "day",
      createdAt: input.createdAt ?? new Date(occurred.getTime() + 60_000)
    },
    select: { id: true, revision: true }
  });
}

test("describe intersection and the deterministic planner expose only real B06 capabilities", async () => {
  const capabilities = executableResearchCapabilities(await native.describe());
  assert.deepEqual(
    capabilities.map((capability) => [capability.modelCode, capability.mode, capability.stages]),
    [
      ["ability-irt-research-v1", "volatility", ["select", "predict", "score"]],
      ["ability-irt-research-v1", "measurement", ["select"]]
    ]
  );
  for (const capability of capabilities) {
    assert.equal(capability.localModelCode, "ability-dynamic-irt-v1");
    assert.equal(capability.modelVersion, "0.1.0");
    assert.equal(capability.role, "research");
    assert.equal(capability.status, "RESEARCH");
    assert.equal(capability.engine, "rust");
    assert.equal(capability.protocolVersion, 1);
    assert.equal(capability.schemaVersion, 2);
    assert.equal(capability.adoptionAllowed, false);
  }
  const plan = deterministicResearchPlan({
    jobType: "ability_measurement",
    modelCode: "ability-dynamic-irt-v1",
    abilityCode: "all",
    capabilities
  });
  assert.deepEqual(
    { modelCode: plan.modelCode, mode: plan.mode, stage: plan.stage },
    { modelCode: "ability-irt-research-v1", mode: "measurement", stage: "select" }
  );
  assert.match(plan.rationale, /deterministic.*no AI provider/i);
  assert.throws(
    () => validateResearchPlan(
      { ...plan, mode: "volatility" },
      {
        jobType: "ability_measurement",
        modelCode: "ability-dynamic-irt-v1",
        abilityCode: "all",
        capabilities
      }
    ),
    /RESEARCH_PLAN_MISMATCH/
  );
  assert.throws(
    () => validateResearchPlan(
      { ...plan, modelCode: "ability-context-v1" },
      {
        jobType: "ability_measurement",
        modelCode: "ability-dynamic-irt-v1",
        abilityCode: "all",
        capabilities
      }
    ),
    /RESEARCH_PLAN_MISMATCH/
  );
});

test("repository emits owner-scoped revisions without raw notes and excludes future evidence", async () => {
  const user = await owner();
  const other = await owner();
  const task = await calibratedTask();
  const old = await addEvidence({ userId: user.id, taskId: task.id, index: 0, level: 2 });
  await addEvidence({ userId: other.id, taskId: task.id, index: 1, level: 4 });
  await addEvidence({
    userId: user.id,
    taskId: task.id,
    index: 200,
    level: 4,
    createdAt: new Date("2027-01-01T00:00:00.000Z")
  });
  const snapshot = await readAbilityEvidenceSnapshot(db, {
    userId: user.id,
    asOfMs: asOf.getTime()
  });
  const thinking = snapshot.abilities.find((ability) => ability.abilityCode === "thinking")!;
  assert.equal(thinking.evidence.length, 1);
  assert.equal(thinking.evidence[0]!.evidenceId, old.id);
  assert.equal(thinking.evidence[0]!.revision, 1);
  assert.equal(snapshot.abilities.length, 4);
  assert.ok(snapshot.abilities.filter((ability) => ability.abilityCode !== "thinking").every(
    (ability) => ability.evidence.length === 0
  ));
  assert.equal(snapshot.inputRevision, `sha256:${snapshot.evidenceRevisionHash}`);
  assert.equal(snapshot.inputRevisionText.includes("private action"), false);
  assert.equal(snapshot.inputRevisionText.includes("private outcome"), false);
  assert.equal(snapshot.inputRevisionText.includes(other.id), false);
  const before = snapshot.inputRevision;
  await db.workEvidence.update({ where: { id: old.id }, data: { behaviorLevel: 4, revision: 1 } });
  const corrected = await readAbilityEvidenceSnapshot(db, {
    userId: user.id,
    asOfMs: asOf.getTime()
  });
  assert.equal(corrected.abilities[0]!.evidence[0]!.revision, 2);
  assert.notEqual(corrected.inputRevision, before);
  await db.workEvidence.delete({ where: { id: old.id } });
  const deleted = await readAbilityEvidenceSnapshot(db, {
    userId: user.id,
    asOfMs: asOf.getTime()
  });
  assert.equal(deleted.abilities[0]!.evidence.length, 0);
  assert.notEqual(deleted.inputRevision, corrected.inputRevision);
});

test("real Worker persists an AI-planned volatility RunResult and exact native/input trace", async () => {
  const user = await owner();
  const task = await calibratedTask();
  for (let index = 0; index < 30; index++) {
    await addEvidence({ userId: user.id, taskId: task.id, index, level: index % 5 });
  }
  assert.equal(await enqueueAbilityResearchCheck(db, {
    userId: user.id,
    abilityCode: "thinking",
    scope: "real-rust-volatility"
  }), true);
  let plannerCalls = 0;
  const aiPlannedRuntime = {
    ...runtime,
    planner: async (plannerInput: Parameters<typeof deterministicResearchPlan>[0]) => {
      plannerCalls++;
      assert.ok(plannerInput.capabilities.some((capability) => capability.mode === "volatility"));
      return {
        modelCode: "ability-irt-research-v1",
        mode: "volatility" as const,
        stage: "select" as const,
        rationale: "AI test planner selected a capability returned by the real describe call."
      };
    }
  };
  const summary = await processModelFitJobs(db, {
    now: asOf,
    batchSize: 1,
    runResearch: (jobDb, input, fence) =>
      import("../src/server/ability-research-service").then(({ runAbilityVolatilityResearch }) =>
        runAbilityVolatilityResearch(jobDb, input, aiPlannedRuntime, fence)
      )
  });
  assert.equal(plannerCalls, 1);
  const job = await db.modelFitJob.findFirstOrThrow({
    where: { userId: user.id, subjectType: "ability", subjectId: "thinking" }
  });
  assert.deepEqual(
    { summary, lastError: job.lastError },
    { summary: { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 }, lastError: null }
  );
  const result = job.result as unknown as RunResult;
  assert.equal(job.status, "DONE");
  assert.equal(result.modelCode, "ability-irt-research-v1");
  assert.equal(result.mode, "volatility");
  assert.equal(result.stage, "select");
  assert.equal(result.status, "OK");
  assert.equal(result.adoptionAllowed, false);
  assert.equal(job.modelVersion, "ability-irt-research-v1@0.1.0");
  assert.equal(job.engineVersion, "0.1.0");
  assert.equal(job.engineSha256, binarySha256);
  assert.equal(job.protocolVersion, 1);
  assert.equal(job.schemaVersion, 2);
  assert.ok(job.requestText && job.responseText && job.inputRevisionText);
  assert.equal(job.requestHash, createHash("sha256").update(job.requestText!).digest("hex"));
  assert.equal(job.responseHash, createHash("sha256").update(job.responseText!).digest("hex"));
  assert.equal(job.evidenceRevisionHash, createHash("sha256").update(job.inputRevisionText!).digest("hex"));
  assert.equal(result.inputRevision, `sha256:${job.evidenceRevisionHash}`);
  const request = JSON.parse(job.requestText!) as { payload: { input: Record<string, unknown> } };
  assert.equal(JSON.stringify(request).includes("private action"), false);
  assert.equal(JSON.stringify(request).includes("private outcome"), false);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
});

test("missing calibration is a real Rust INSUFFICIENT result, not TS theta", async () => {
  const user = await owner();
  const task = await calibratedTask("rubric-without-calibration", null);
  for (let index = 0; index < 3; index++) {
    await addEvidence({ userId: user.id, taskId: task.id, index, level: 3 });
  }
  await enqueueAbilityResearchCheck(db, { userId: user.id, abilityCode: "thinking" });
  await processModelFitJobs(db, {
    now: asOf,
    batchSize: 1,
    runResearch: (jobDb, input, fence) =>
      import("../src/server/ability-research-service").then(({ runAbilityVolatilityResearch }) =>
        runAbilityVolatilityResearch(jobDb, input, runtime, fence)
      )
  });
  const job = await db.modelFitJob.findFirstOrThrow({ where: { userId: user.id } });
  const result = job.result as unknown as RunResult;
  assert.equal(job.status, "DONE");
  assert.equal(result.status, "INSUFFICIENT");
  assert.ok(result.reasonCodes.includes("CALIBRATION_INACTIVE"));
  assert.equal(result.output.theta, undefined);
  assert.equal(job.engineVersion, "0.1.0");
});

test("native failure stays retryable with lastError and no fabricated result", async () => {
  const user = await owner();
  const task = await calibratedTask();
  await addEvidence({ userId: user.id, taskId: task.id, index: 0, level: 3 });
  await enqueueAbilityResearchCheck(db, {
    userId: user.id,
    abilityCode: "all",
    mode: "measurement"
  });
  const missing = new RustResearchAdapter({
    binaryPath: resolve(coreRoot, "native-research/target/release/not-present.exe"),
    expectedSha256: binarySha256
  });
  const summary = await processModelFitJobs(db, {
    now: asOf,
    batchSize: 1,
    runResearch: (jobDb, input, fence) =>
      import("../src/server/ability-research-service").then(({ runAbilityVolatilityResearch }) =>
        runAbilityVolatilityResearch(jobDb, input, { native: missing, control }, fence)
      )
  });
  assert.equal(summary.failed, 1);
  const job = await db.modelFitJob.findFirstOrThrow({ where: { userId: user.id } });
  assert.equal(job.status, "PENDING");
  assert.equal(job.lastError, "NATIVE_BINARY_UNAVAILABLE");
  assert.equal(job.result, null);
  assert.equal(job.requestText, null);
  assert.equal(job.responseText, null);
  assert.equal(job.engineVersion, null);
  await db.user.delete({ where: { id: user.id } });
});
