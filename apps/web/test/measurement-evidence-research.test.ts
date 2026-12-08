import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import type { Prisma } from "../src/generated/prisma/client";
import { getDb } from "../src/server/db";
import { issueSession } from "../src/server/security";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { rustEngineFixture } from "./fixtures/native-engines";
import {
  enqueueAbilityResearchCheck,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { runAbilityVolatilityResearch } from "../src/server/ability-research-service";
import { GET as measurementEvidence } from "../src/app/api/v1/measurement-evidence/route";
import {
  PATCH as correctEvidence,
  DELETE as deleteEvidence
} from "../src/app/api/v1/assistant/evidence/route";
import { groundedWorkEvidence } from "../src/server/work-evidence";
import { saveAssistantWorkEvidence } from "../src/server/work-evidence-store";

const db = getDb();
const { binaryPath, expectedSha256: binarySha256 } = rustEngineFixture();
const runtime = {
  native: new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const baseAsOf = Date.parse("2026-12-01T00:00:00.000Z");
const observedStart = Date.parse("2026-10-01T00:00:00.000Z");
const abilityCodes = ["thinking", "expression", "observation", "prediction"] as const;

type MeasurementBody = {
  abilities: { abilityCode: string; scale: string; overallScore: number | null; evidence: unknown[] }[];
  abilityModelVersion: string;
  abilityModelRevision: string;
  research?: {
    status: string;
    resultStatus?: string;
    modelCode?: string;
    adoptionAllowed?: boolean;
    output?: { abilities: ResearchAbility[] };
    trace?: Record<string, unknown>;
    lastError?: string;
  };
  contextResearch?: {
    abilityCode: string;
    research: { status: string; jobId: string | null; longTerm: unknown; forecast: unknown };
  }[];
  volatilityResearch?: {
    abilityCode: string;
    status: string;
    resultStatus?: string;
    modelCode?: string;
    adoptionAllowed?: boolean;
    output?: {
      lockedParameters?: { q?: number };
      distinctDays?: number;
      improvement?: [number, number];
    };
    trace?: Record<string, unknown>;
    lastError?: string;
  }[];
};
type ResearchAbility = {
  abilityCode: string;
  level: number | null;
  evidenceCount: number;
  assistedCount: number;
  independentTaskCount: number;
  dominantRubricVersion: string | null;
  mixedVersionCount: number;
  scale: {
    scaleVersion: string;
    calibrationStatus: string;
    interval95: [number, number] | null;
  };
  researchEstimate: { theta: number | null; calibrationStatus: string };
};

async function owner(t?: TestContext) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t?.after(async () => { await db.user.deleteMany({ where: { id: user.id } }); });
  return user;
}

async function token(userId: string) {
  return (await issueSession(userId, "WECHAT")).token;
}

function request(path: string, session: string, method = "GET", body?: object) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

async function projection(userId: string, atMs = baseAsOf) {
  const response = await measurementEvidence(request("/api/v1/measurement-evidence", await token(userId)));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes("requestText"), false);
  assert.equal(text.includes("responseText"), false);
  const body = JSON.parse(text) as MeasurementBody;
  assert.equal(JSON.stringify(body.research ?? {}).includes("private action"), false);
  return body;
}

async function makeTask(rubricVersion: string, suffix: string) {
  const construct = await db.construct.upsert({
    where: { code: `measurement-${rubricVersion}` },
    create: {
      code: `measurement-${rubricVersion}`,
      title: "B06 measurement integration",
      version: "1",
      metadata: {}
    },
    update: {}
  });
  return db.task.create({
    data: {
      constructCode: construct.code,
      version: suffix,
      rubricVersion,
      skillCode: "logic",
      content: { fixture: suffix },
      calibration: {
        calibrationVersion: `cal-${rubricVersion}`,
        rubricVersion,
        effectiveFrom: "2026-09-01T00:00:00.000Z"
      }
    },
    select: { id: true }
  });
}

async function addEvidence(input: {
  userId: string;
  taskId: string;
  abilityCode: string;
  index: number;
  level: number;
  assistanceLevel?: string;
}) {
  const occurred = new Date(observedStart + input.index * 86_400_000);
  return db.workEvidence.create({
    data: {
      userId: input.userId,
      domain: input.abilityCode,
      abilityCode: input.abilityCode,
      stage: 2,
      actionQuote: `private action ${randomUUID()}`,
      outcomeQuote: `private outcome ${randomUUID()}`,
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: occurred.toISOString().slice(0, 10),
      modelId: "b06-measurement-test",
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
      createdAt: new Date(occurred.getTime() + 60_000)
    },
    select: { id: true, revision: true }
  });
}

async function addThreeThinkingEvidence(userId: string, prefix: string) {
  for (let index = 0; index < 3; index++) {
    const task = await makeTask(`${prefix}-rubric-v2`, `${prefix}-${index}`);
    await addEvidence({ userId, taskId: task.id, abilityCode: "thinking", index, level: index + 1 });
  }
}

async function runMeasurement(userId: string, atMs = baseAsOf) {
  await enqueueAbilityResearchCheck(db, {
    userId,
    abilityCode: "all",
    mode: "measurement",
    source: "new_evidence"
  });
  const summary = await processModelFitJobs(db, {
    now: new Date(atMs),
    batchSize: 1,
    runResearch: (jobDb, input, fence) =>
      runAbilityVolatilityResearch(jobDb, input, runtime, fence)
  });
  const job = await db.modelFitJob.findFirstOrThrow({
    where: { userId, subjectType: "ability", subjectId: "all", jobType: "ability_measurement" }
  });
  assert.equal(summary.failed, 0, job.lastError ?? "native research failed");
  assert.equal(summary.completed, 1);
  assert.equal(
    job.status,
    "DONE",
    `${job.status}:${job.lastError ?? "none"}:attempts=${job.attempts}:notBefore=${job.notBefore?.toISOString() ?? "none"}`
  );
  return job;
}

function researchAbility(body: MeasurementBody, code: string) {
  const ability = body.research?.output?.abilities.find((row) => row.abilityCode === code);
  assert.ok(ability, `missing research ability ${code}`);
  return ability;
}

test("real Rust Worker persists four abilities and only the owner reads the projection", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const before = await projection(user.id);
  assert.equal(before.research?.status, "insufficient");
  assert.equal(before.research?.output, undefined);
  assert.equal(before.contextResearch?.length, 4);
  assert.ok(before.contextResearch?.every((item) =>
    item.research.status === "UNAVAILABLE" && item.research.jobId === null &&
    item.research.longTerm === null && item.research.forecast === null
  ));
  for (const [abilityIndex, abilityCode] of abilityCodes.entries()) {
    for (let index = 0; index < 3; index++) {
      const task = await makeTask(`rubric-${abilityCode}-v2`, `${abilityCode}-${index}`);
      await addEvidence({
        userId: user.id,
        taskId: task.id,
        abilityCode,
        index: abilityIndex * 10 + index,
        level: abilityIndex + index > 4 ? 4 : abilityIndex + index
      });
    }
  }
  const job = await runMeasurement(user.id);
  const body = await projection(user.id);
  assert.equal(body.abilityModelVersion, "ability-growth-index-v1");
  assert.equal(body.abilityModelRevision, "2", "the public growth revision separates assessor protocols from old mixed snapshots");
  assert.equal(body.abilities.length, 10);
  assert.ok(body.abilities.every((ability) => ability.scale === "0_100"));
  assert.equal(body.research?.status, "ready");
  assert.equal(body.research?.resultStatus, "OK");
  assert.equal(body.research?.modelCode, "ability-irt-research-v1");
  assert.equal(body.research?.adoptionAllowed, false);
  assert.equal(body.research?.output?.abilities.length, 4);
  assert.deepEqual(body.research?.output?.abilities.map((row) => row.abilityCode), [...abilityCodes]);
  for (const ability of body.research?.output?.abilities ?? []) {
    assert.equal(ability.independentTaskCount, 3);
    assert.equal(ability.evidenceCount, 3);
    assert.equal(ability.scale.scaleVersion, "behavior_ordinal_0_4");
    assert.equal(ability.scale.calibrationStatus, "uncalibrated");
    assert.equal(ability.researchEstimate.theta, null);
    assert.ok(ability.scale.interval95);
  }
  assert.equal(body.research?.trace?.engineSha256, binarySha256);
  assert.equal(body.research?.trace?.requestHash, job.requestHash);
  assert.equal(body.research?.trace?.responseHash, job.responseHash);
  const foreign = await projection(other.id);
  assert.equal(foreign.research?.status, "insufficient");
  assert.equal(foreign.research?.output, undefined);
  assert.ok(foreign.abilities.every((ability) => ability.overallScore === null && ability.evidence.length === 0));
  assert.equal(await db.modelFitJob.count({ where: { userId: other.id } }), 0);
});

test("the owner API and panel expose the real volatility result without sharing it", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const task = await makeTask("volatility-rubric-v2", "volatility-owner-read");
  for (let index = 0; index < 30; index++) {
    await addEvidence({
      userId: user.id,
      taskId: task.id,
      abilityCode: "thinking",
      index,
      level: index % 5
    });
  }
  await enqueueAbilityResearchCheck(db, {
    userId: user.id,
    abilityCode: "thinking",
    mode: "volatility",
    source: "new_evidence"
  });
  const summary = await processModelFitJobs(db, {
    now: new Date(baseAsOf),
    batchSize: 1,
    runResearch: (jobDb, input, fence) =>
      runAbilityVolatilityResearch(jobDb, input, runtime, fence)
  });
  assert.deepEqual(summary, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });

  const body = await projection(user.id);
  const thinking = body.volatilityResearch?.find((row) => row.abilityCode === "thinking");
  assert.equal(thinking?.status, "ready");
  assert.equal(thinking?.resultStatus, "OK");
  assert.equal(thinking?.modelCode, "ability-irt-research-v1");
  assert.equal(thinking?.adoptionAllowed, false);
  assert.equal(thinking?.output?.distinctDays, 30);
  assert.equal(typeof thinking?.output?.lockedParameters?.q, "number");
  assert.equal(thinking?.output?.improvement?.length, 2);
  assert.equal(thinking?.trace?.engineSha256, binarySha256);
  for (const code of ["expression", "observation", "prediction"]) {
    const missing = body.volatilityResearch?.find((row) => row.abilityCode === code);
    assert.equal(missing?.status, "insufficient");
    assert.equal(missing?.output, undefined);
  }

  const foreign = await projection(other.id);
  assert.equal(foreign.volatilityResearch?.some((row) => row.output !== undefined), false);
  assert.equal(await db.modelFitJob.count({ where: { userId: other.id } }), 0);
  const panel = readFileSync(
    resolve(import.meta.dirname, "../src/app/dashboard/measurement-evidence-panel.tsx"),
    "utf8"
  );
  assert.match(panel, /volatilityResearch/);
  assert.match(panel, /过程失败/);
  assert.match(panel, /contextResearch/);
  assert.match(panel, /长期校准/);
  assert.match(panel, /短期情境/);
  assert.match(panel, /没有能力校准/);
});

test("assisted-only and one-ability fixtures never lift the other abilities", async (t) => {
  const user = await owner(t);
  for (let index = 0; index < 3; index++) {
    const independentTask = await makeTask("single-rubric-v2", `thinking-${index}`);
    await addEvidence({
      userId: user.id,
      taskId: independentTask.id,
      abilityCode: "thinking",
      index,
      level: 2 + (index % 2)
    });
    const assistedTask = await makeTask("single-rubric-v2", `assisted-${index}`);
    await addEvidence({
      userId: user.id,
      taskId: assistedTask.id,
      abilityCode: "expression",
      index: index + 10,
      level: 4,
      assistanceLevel: "ai_assisted"
    });
  }
  await runMeasurement(user.id);
  const body = await projection(user.id);
  const thinking = researchAbility(body, "thinking");
  const expression = researchAbility(body, "expression");
  assert.equal(thinking.level, 2);
  assert.equal(thinking.independentTaskCount, 3);
  assert.equal(expression.level, null);
  assert.equal(expression.independentTaskCount, 0);
  assert.equal(expression.evidenceCount, 0);
  assert.equal(expression.assistedCount, 3);
  for (const code of ["observation", "prediction"]) {
    const missing = researchAbility(body, code);
    assert.equal(missing.level, null);
    assert.equal(missing.evidenceCount, 0);
    assert.equal(missing.independentTaskCount, 0);
    assert.equal(missing.scale.interval95, null);
  }
});

test("old/new rubrics, a new task, withdrawal and deletion reopen and replace research", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const session = await token(user.id);
  const otherSession = await token(other.id);
  const oldTask = await makeTask("history-rubric-v1", "old");
  const secondOldTask = await makeTask("history-rubric-v1", "old-second");
  const newRubricTask = await makeTask("history-rubric-v2", "new-rubric");
  const first = await addEvidence({
    userId: user.id,
    taskId: oldTask.id,
    abilityCode: "thinking",
    index: 0,
    level: 1
  });
  await addEvidence({
    userId: user.id,
    taskId: secondOldTask.id,
    abilityCode: "thinking",
    index: 1,
    level: 1
  });
  const differentRubric = await addEvidence({
    userId: user.id,
    taskId: newRubricTask.id,
    abilityCode: "thinking",
    index: 2,
    level: 4
  });
  await runMeasurement(user.id);
  const initial = await projection(user.id);
  assert.equal(researchAbility(initial, "thinking").dominantRubricVersion, "history-rubric-v1");
  assert.equal(researchAbility(initial, "thinking").mixedVersionCount, 1);

  const newTask = await makeTask("history-rubric-v1", "new-task");
  await addEvidence({
    userId: user.id,
    taskId: newTask.id,
    abilityCode: "thinking",
    index: 3,
    level: 3
  });
  await runMeasurement(user.id, baseAsOf + 86_400_000);
  const withNewTask = await projection(user.id);
  assert.equal(researchAbility(withNewTask, "thinking").independentTaskCount, 3);
  assert.equal(researchAbility(withNewTask, "prediction").independentTaskCount, 0);

  const foreign = await correctEvidence(
    request(`/api/v1/assistant/evidence?id=${first.id}`, otherSession, "PATCH", {
      expectedRevision: 0,
      behaviorLevel: 4
    })
  );
  assert.equal(foreign.status, 404);
  const foreignJob = await db.modelFitJob.findFirstOrThrow({
    where: { userId: user.id, jobType: "ability_measurement" }
  });
  assert.equal(foreignJob.status, "DONE");

  const denied = await correctEvidence(
    request(`/api/v1/assistant/evidence?id=${first.id}`, session, "PATCH", {
      expectedRevision: 0,
      behaviorLevel: 4,
      reviewStatus: "user_confirmed"
    })
  );
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "INDEPENDENT_EVIDENCE_REVIEW_REQUIRED");
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: foreignJob.id } })).status, "DONE");

  const corrected = await correctEvidence(
    request(`/api/v1/assistant/evidence?id=${first.id}`, session, "PATCH", {
      expectedRevision: 0, reviewStatus: "rejected"
    })
  );
  assert.equal(corrected.status, 200);
  const { evidence: withdrawn } = await corrected.json();
  assert.equal(withdrawn.revision, 1);
  assert.equal(withdrawn.behaviorLevel, 1);
  const reopened = await db.modelFitJob.findFirstOrThrow({
    where: { userId: user.id, jobType: "ability_measurement" }
  });
  assert.equal(reopened.status, "PENDING");
  assert.equal(reopened.result, null);
  assert.equal(await db.modelFitJob.count({ where: { userId: other.id } }), 0);
  await processModelFitJobs(db, {
    batchSize: 3,
    runResearch: (jobDb, input, fence) => runAbilityVolatilityResearch(jobDb, input, runtime, fence)
  });
  const afterCorrection = await projection(user.id);
  assert.equal(researchAbility(afterCorrection, "thinking").independentTaskCount, 2);
  assert.equal(researchAbility(afterCorrection, "thinking").level, 2);
  assert.equal(researchAbility(afterCorrection, "thinking").mixedVersionCount, 1);

  const removed = await deleteEvidence(
    request(`/api/v1/assistant/evidence?id=${differentRubric.id}`, session, "DELETE")
  );
  assert.equal(removed.status, 200);
  await processModelFitJobs(db, {
    batchSize: 3,
    runResearch: (jobDb, input, fence) => runAbilityVolatilityResearch(jobDb, input, runtime, fence)
  });
  const afterDeletion = await projection(user.id);
  assert.equal(researchAbility(afterDeletion, "thinking").independentTaskCount, 2);
  assert.equal(researchAbility(afterDeletion, "thinking").level, 2);
  assert.equal(researchAbility(afterDeletion, "thinking").mixedVersionCount, 0);
  assert.equal(researchAbility(afterDeletion, "prediction").level, null);
});

test("a saved chat self-report does not enqueue ability measurement or volatility", async (t) => {
  const user = await owner(t);
  const action = "我比较了两种不同的工作流程";
  const outcome = "结果发现第二种流程少返工一次";
  const evidence = groundedWorkEvidence(
    [{ domain: "thinking", actionQuote: action, outcomeQuote: outcome }],
    `${action}。${outcome}。`,
    user.id
  );
  const changed = await db.$transaction((tx) =>
    saveAssistantWorkEvidence(tx, user.id, "2026-12-01", "fixture-only", evidence)
  );
  assert.equal(changed, 1);
  assert.equal(await db.workEvidence.count({ where: { userId: user.id } }), 1);
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
});

test("the Worker rejects a measurement result that differs from its exact native response", async () => {
  const user = await owner();
  try {
    await addThreeThinkingEvidence(user.id, "worker-response-binding");
    await enqueueAbilityResearchCheck(db, {
      userId: user.id,
      abilityCode: "all",
      mode: "measurement",
      source: "new_evidence"
    });
    const tamperingRuntime = {
      native: {
        describe: () => runtime.native.describe(),
        run: (async (request, control) => {
          const executed = await runtime.native.run(request, control);
          const result = structuredClone(executed.result);
          const output = result.output as unknown as { abilities: { level: number | null }[] };
          output.abilities[0]!.level = 0;
          return { ...executed, result };
        }) satisfies RustResearchAdapter["run"]
      },
      control: runtime.control
    };
    const summary = await processModelFitJobs(db, {
      now: new Date(baseAsOf),
      batchSize: 1,
      runResearch: (jobDb, input, fence) =>
        runAbilityVolatilityResearch(jobDb, input, tamperingRuntime, fence)
    });
    const job = await db.modelFitJob.findFirstOrThrow({
      where: { userId: user.id, jobType: "ability_measurement" }
    });
    assert.equal(summary.completed, 0);
    assert.equal(summary.failed, 1);
    assert.equal(job.status, "PENDING");
    assert.equal(job.result, null);
    assert.equal(job.lastError, "NATIVE_RESEARCH_OUTCOME_INVALID");
  } finally {
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test("a protocol-valid persisted non-OK measurement result is failed, not pending", async () => {
  const user = await owner();
  try {
    await addThreeThinkingEvidence(user.id, "non-ok-measurement");
    const job = await runMeasurement(user.id);
    const result = structuredClone(job.result) as Record<string, unknown>;
    result.status = "INVALID";
    result.reasonCodes = ["INVALID_INPUT"];
    result.output = {};
    result.metrics = {};
    const envelope = JSON.parse(job.responseText!) as { result: unknown };
    envelope.result = result;
    const responseText = JSON.stringify(envelope);
    await db.modelFitJob.update({
      where: { id: job.id },
      data: {
        result: result as Prisma.InputJsonValue,
        responseText,
        responseHash: createHash("sha256").update(responseText).digest("hex")
      }
    });
    const body = await projection(user.id);
    assert.equal(body.research?.status, "failed");
    assert.equal(body.research?.resultStatus, "INVALID");
    assert.equal(body.research?.lastError, "INVALID_INPUT");
    const panel = readFileSync(
      resolve(import.meta.dirname, "../src/app/dashboard/measurement-evidence-panel.tsx"),
      "utf8"
    );
    assert.match(panel, /data\.research\.status === "ready" &&\s*data\.research\.output/);
  } finally {
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test("measurement reads reject altered results and stale response hashes", async () => {
  const alteredResultUser = await owner();
  const alteredHashUser = await owner();
  try {
    await addThreeThinkingEvidence(alteredResultUser.id, "altered-result");
    await addThreeThinkingEvidence(alteredHashUser.id, "altered-hash");
    const alteredResultJob = await runMeasurement(alteredResultUser.id);
    const alteredHashJob = await runMeasurement(alteredHashUser.id);
    const result = structuredClone(alteredResultJob.result) as { output: { abilities: { level: number }[] } };
    result.output.abilities[0]!.level = 0;
    await db.modelFitJob.update({
      where: { id: alteredResultJob.id },
      data: { result: result as unknown as Prisma.InputJsonValue }
    });
    await db.modelFitJob.update({
      where: { id: alteredHashJob.id },
      data: { responseText: `${alteredHashJob.responseText} ` }
    });
    const [alteredResult, alteredHash] = await Promise.all([
      projection(alteredResultUser.id),
      projection(alteredHashUser.id)
    ]);
    assert.equal(alteredResult.research?.status, "failed");
    assert.equal(alteredResult.research?.output, undefined);
    assert.equal(alteredHash.research?.status, "failed");
    assert.equal(alteredHash.research?.output, undefined);
  } finally {
    await db.user.deleteMany({ where: { id: { in: [alteredResultUser.id, alteredHashUser.id] } } });
  }
});

test("volatility reads reject a stored result that diverges from the exact response", async () => {
  const user = await owner();
  try {
    const task = await makeTask("volatility-trace-rubric-v2", "volatility-trace");
    for (let index = 0; index < 30; index++) {
      await addEvidence({
        userId: user.id,
        taskId: task.id,
        abilityCode: "thinking",
        index,
        level: index % 5
      });
    }
    await enqueueAbilityResearchCheck(db, {
      userId: user.id,
      abilityCode: "thinking",
      mode: "volatility",
      source: "new_evidence"
    });
    await processModelFitJobs(db, {
      now: new Date(baseAsOf),
      batchSize: 1,
      runResearch: (jobDb, input, fence) =>
        runAbilityVolatilityResearch(jobDb, input, runtime, fence)
    });
    const job = await db.modelFitJob.findFirstOrThrow({
      where: { userId: user.id, jobType: "ability_research" }
    });
    const result = structuredClone(job.result) as {
      output: { lockedParameters: { q: number } };
    };
    result.output.lockedParameters.q += 1;
    await db.modelFitJob.update({
      where: { id: job.id },
      data: { result: result as unknown as Prisma.InputJsonValue }
    });
    const body = await projection(user.id);
    const thinking = body.volatilityResearch?.find((row) => row.abilityCode === "thinking");
    assert.equal(thinking?.status, "failed");
    assert.equal(thinking?.output, undefined);
  } finally {
    await db.user.deleteMany({ where: { id: user.id } });
  }
});
