import test from "node:test";
import assert from "node:assert/strict";
import { resolveResearchEngine, resolveRuntimePaths } from "@stepmark/core/node/runtime-paths";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RunResult } from "@stepmark/core/ai-native";
import { getDb } from "../src/server/db";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import {
  persistDualHabitResearchOutcome,
  runDualHabitResearch,
  type DualHabitResearchOutcome
} from "../src/server/research/dual-habit-research-service";
import { readDualHabitEvidenceSnapshot } from "../src/server/research/dual-habit-research-repository";

const db = getDb();
const { binaryPath, expectedSha256 } = resolveResearchEngine(resolveRuntimePaths(import.meta.url));
assert.equal(createHash("sha256").update(readFileSync(binaryPath)).digest("hex"), expectedSha256);
const runtime = {
  native: new RustResearchAdapter({ binaryPath, expectedSha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const DAY = 86_400_000;
const start = Date.parse("2026-09-01T12:00:00.000Z");
const asOfMs = Date.parse("2026-10-15T00:00:00.000Z");

function execution(outcome: DualHabitResearchOutcome, purpose: string) {
  const found = outcome.executions.find((entry) => entry.purpose === purpose);
  assert.ok(found, `missing ${purpose} execution`);
  return found;
}

function dimensions(result: RunResult) {
  return result.output.dimensions as Record<string, Record<string, unknown>>;
}

async function owner() {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "dual research", action: "keep the dimensions separate" },
    select: { id: true }
  });
  return { userId: user.id, habitId: habit.id };
}

async function addLinkedRating(input: {
  userId: string;
  habitId: string;
  index: number;
  initiation: number | null;
  execution?: number | null;
  note?: string;
}) {
  const occurredAt = new Date(start + input.index * DAY);
  const event = await db.habitEvent.create({
    data: {
      habitId: input.habitId,
      opportunityKey: `dual-${input.index}-${randomUUID()}`,
      eligible: true,
      completed: true,
      outcomeState: "DONE",
      occurredAt,
      createdAt: occurredAt,
      source: "integration_test"
    },
    select: { id: true }
  });
  return db.habitReflection.create({
    data: {
      habitId: input.habitId,
      eventId: event.id,
      initiationLevel: input.initiation,
      executionLevel: input.execution ?? null,
      note: input.note ?? null,
      reviewStatus: "user_confirmed",
      confidence: 1,
      createdAt: new Date(occurredAt.getTime() + 60_000)
    },
    select: { id: true, revision: true }
  });
}

async function addStandaloneRating(input: {
  habitId: string;
  index: number;
  initiation: number | null;
  execution?: number | null;
  hour?: number;
  createdAt?: Date;
  note?: string;
}) {
  const observedAt = new Date(start + input.index * DAY + ((input.hour ?? 18) - 12) * 3_600_000);
  return db.habitReflection.create({
    data: {
      habitId: input.habitId,
      initiationLevel: input.initiation,
      executionLevel: input.execution ?? null,
      observedAt,
      timePrecision: "exact",
      note: input.note ?? null,
      reviewStatus: "user_confirmed",
      confidence: 1,
      createdAt: input.createdAt ?? new Date(observedAt.getTime() + 60_000)
    },
    select: { id: true }
  });
}

async function claimedJob(userId: string, habitId: string) {
  return db.modelFitJob.create({
    data: {
      userId,
      subjectType: "habit",
      subjectId: habitId,
      modelCode: "habit-dual-v1",
      requestSource: "new_evidence",
      jobType: "dual_habit_research",
      dedupeKey: `dual-test-${randomUUID()}`,
      status: "CLAIMED",
      attempts: 1,
      requestedRevision: 3,
      leaseToken: "current-dual-lease",
      claimExpiresAt: new Date(asOfMs + 600_000)
    },
    select: { id: true }
  });
}

test("service runs real Rust select/predict/score and fences the complete isolated-DB result", async (t) => {
  const ownerFixture = await owner();
  const other = await owner();
  t.after(() => db.user.deleteMany({ where: { id: { in: [ownerFixture.userId, other.userId] } } }));
  for (let index = 0; index < 30; index++) {
    await addLinkedRating({
      userId: ownerFixture.userId,
      habitId: ownerFixture.habitId,
      index,
      initiation: index % 5,
      note: `private dual note ${randomUUID()}`
    });
  }
  await addStandaloneRating({ habitId: ownerFixture.habitId, index: 3, initiation: 4, hour: 20 });
  await addStandaloneRating({ habitId: ownerFixture.habitId, index: 4, initiation: 1, hour: 20 });
  await addStandaloneRating({
    habitId: ownerFixture.habitId,
    index: 5,
    initiation: 4,
    createdAt: new Date(asOfMs + DAY)
  });
  await addStandaloneRating({ habitId: other.habitId, index: 0, initiation: 4, execution: 4 });

  const snapshot = await readDualHabitEvidenceSnapshot(db, {
    userId: ownerFixture.userId,
    habitId: ownerFixture.habitId,
    asOfMs
  });
  assert.equal(snapshot.ratings.length, 32);
  assert.ok(snapshot.ratings.every((row) => row.target === "initiation"));
  assert.equal(snapshot.inputRevisionText.includes("private dual note"), false);
  assert.equal(snapshot.inputRevisionText.includes(ownerFixture.userId), false);
  assert.equal(snapshot.inputRevisionText.includes(other.habitId), false);

  const job = await claimedJob(ownerFixture.userId, ownerFixture.habitId);
  const outcome = await runDualHabitResearch(db, {
    userId: ownerFixture.userId,
    habitId: ownerFixture.habitId,
    jobId: job.id,
    asOfMs,
    backtestDays: 8,
    dataOrigin: "synthetic"
  }, runtime);
  assert.equal(outcome.modelCode, "habit-dual-v1");
  assert.equal(outcome.mode, "dual");
  assert.equal(outcome.adoptionAllowed, false);
  const selected = execution(outcome, "select");
  assert.equal(selected.result.status, "OK");
  assert.equal(dimensions(selected.result).initiation?.status, "OK");
  assert.equal(dimensions(selected.result).initiation?.evidenceDays, 30);
  assert.equal(dimensions(selected.result).execution?.status, "INSUFFICIENT");
  assert.equal(dimensions(selected.result).execution?.locked, null);
  const predicted = execution(outcome, "forecast");
  const forecast = predicted.result.output.predictions as Record<string, Record<string, unknown>>;
  assert.equal(forecast.initiation?.status, "OK");
  assert.equal(forecast.execution?.status, "INSUFFICIENT");
  assert.equal(forecast.execution?.distribution, null);
  assert.equal(execution(outcome, "score").result.status, "OK");
  assert.equal(outcome.executions.filter((entry) => entry.purpose === "backtest").length, 8);
  assert.equal(outcome.executions.length, 11);
  assert.ok(outcome.executions.every((entry) => entry.result.adoptionAllowed === false));
  assert.ok(outcome.executions.every((entry) => entry.trace.resourceUsage !== undefined));

  const fence = { jobId: job.id, leaseToken: "current-dual-lease", attempt: 1, requestedRevision: 3 };
  for (const staleFence of [
    { ...fence, leaseToken: "stale-dual-lease" },
    { ...fence, attempt: 2 },
    { ...fence, requestedRevision: 4 }
  ]) {
    assert.deepEqual(await persistDualHabitResearchOutcome(db, {
      userId: ownerFixture.userId,
      habitId: ownerFixture.habitId,
      fence: staleFence
    }, outcome), { persisted: false });
  }
  assert.deepEqual(await persistDualHabitResearchOutcome(db, {
    userId: other.userId,
    habitId: ownerFixture.habitId,
    fence
  }, outcome), { persisted: false });
  const otherJob = await claimedJob(ownerFixture.userId, ownerFixture.habitId);
  await assert.rejects(persistDualHabitResearchOutcome(db, {
    userId: ownerFixture.userId,
    habitId: ownerFixture.habitId,
    fence: { ...fence, jobId: otherJob.id }
  }, outcome), /NATIVE_RESEARCH_OUTCOME_INVALID/);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: otherJob.id } })).result, null);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } })).result, null);
  assert.deepEqual(await persistDualHabitResearchOutcome(db, {
    userId: ownerFixture.userId,
    habitId: ownerFixture.habitId,
    fence
  }, outcome), { persisted: true });

  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } });
  const persisted = stored.result as unknown as DualHabitResearchOutcome;
  assert.equal(stored.status, "DONE");
  assert.equal(stored.leaseToken, null);
  assert.equal(stored.modelVersion, "habit-dual-v1@0.1.0");
  assert.equal(stored.engineSha256, expectedSha256);
  assert.equal(stored.inputRevisionText, outcome.inputRevisionText);
  assert.equal(stored.evidenceRevisionHash, createHash("sha256").update(outcome.inputRevisionText).digest("hex"));
  assert.equal(persisted.executions.length, 11);
  assert.equal(stored.requestText, selected.trace.requestText);
  assert.equal(stored.responseText, selected.trace.responseText);
  for (const entry of persisted.executions) {
    assert.equal(entry.trace.requestHash, createHash("sha256").update(entry.trace.requestText).digest("hex"));
    assert.equal(entry.trace.responseHash, createHash("sha256").update(entry.trace.responseText).digest("hex"));
    assert.equal(entry.trace.requestText.includes("private dual note"), false);
  }
  assert.equal(await db.personalModelParameter.count({ where: { userId: ownerFixture.userId } }), 0);
  assert.equal(await db.modelFitJob.count({ where: { userId: other.userId } }), 0);
});

test("late evidence is snapshot-excluded and deletion changes a real dual result", async () => {
  const fixture = await owner();
  for (let index = 0; index < 18; index++) {
    await addStandaloneRating({
      habitId: fixture.habitId,
      index,
      initiation: index % 5,
      execution: 4 - (index % 5)
    });
  }
  const late = await addStandaloneRating({
    habitId: fixture.habitId,
    index: 2,
    initiation: 0,
    execution: 0,
    hour: 22,
    createdAt: new Date(asOfMs + DAY)
  });
  const before = await readDualHabitEvidenceSnapshot(db, { ...fixture, asOfMs });
  const stillBefore = await readDualHabitEvidenceSnapshot(db, { ...fixture, asOfMs });
  assert.equal(stillBefore.inputRevision, before.inputRevision);
  assert.equal(stillBefore.ratings.length, 36);
  const sameEvidenceLater = await readDualHabitEvidenceSnapshot(db, {
    ...fixture,
    asOfMs: asOfMs + 1_000
  });
  assert.deepEqual(sameEvidenceLater.ratings, before.ratings);
  assert.equal(JSON.parse(sameEvidenceLater.inputRevisionText).asOfMs, asOfMs + 1_000);
  assert.notEqual(sameEvidenceLater.inputRevision, before.inputRevision);
  const later = await readDualHabitEvidenceSnapshot(db, { ...fixture, asOfMs: asOfMs + 2 * DAY });
  assert.equal(later.ratings.length, 38);
  assert.notEqual(later.inputRevision, before.inputRevision);

  const first = await runDualHabitResearch(db, {
    ...fixture,
    jobId: randomUUID(),
    asOfMs,
    backtestDays: 0,
    dataOrigin: "synthetic"
  }, runtime);
  const selected = dimensions(execution(first, "select").result);
  assert.equal(selected.initiation?.status, "OK");
  assert.equal(selected.execution?.status, "OK");
  assert.equal(selected.initiation?.evidenceDays, 18);
  assert.equal(selected.execution?.evidenceDays, 18);

  const removed = await db.habitReflection.findFirstOrThrow({
    where: { habitId: fixture.habitId, eventId: null, createdAt: { lte: new Date(asOfMs) } },
    orderBy: { createdAt: "asc" },
    select: { id: true }
  });
  await db.habitReflection.delete({ where: { id: removed.id } });
  await db.habitReflection.delete({ where: { id: late.id } });
  const afterDeletion = await runDualHabitResearch(db, {
    ...fixture,
    jobId: randomUUID(),
    asOfMs,
    backtestDays: 0,
    dataOrigin: "synthetic"
  }, runtime);
  const changed = dimensions(execution(afterDeletion, "select").result);
  assert.equal(changed.initiation?.evidenceDays, 17);
  assert.equal(changed.execution?.evidenceDays, 17);
  assert.notEqual(afterDeletion.inputRevision, first.inputRevision);
  assert.equal(afterDeletion.adoptionAllowed, false);
});

test("the application refuses to predict from a selected dual config without its SHA-256", async () => {
  const fixture = await owner();
  for (let index = 0; index < 18; index++) {
    await addStandaloneRating({
      habitId: fixture.habitId,
      index,
      initiation: index % 5,
      execution: 4 - (index % 5)
    });
  }
  const runs: string[] = [];
  const native = {
    describe: () => runtime.native.describe(),
    run: async (request: any, control: any) => {
      runs.push(request.stage);
      const executed = await runtime.native.run(request, control);
      if (request.stage !== "select") return executed;
      const result = structuredClone(executed.result);
      const dimensions = result.output.dimensions as Record<string, Record<string, unknown>>;
      delete dimensions.initiation!.configHash;
      return { ...executed, result };
    }
  };
  await assert.rejects(runDualHabitResearch(db, {
    ...fixture,
    jobId: randomUUID(),
    asOfMs,
    backtestDays: 0,
    dataOrigin: "synthetic"
  }, { native, control: runtime.control }), /NATIVE_INVALID_RESPONSE/);
  assert.deepEqual(runs, ["select"]);
});

test("another owner cannot execute or persist a dual habit job", async (t) => {
  const fixture = await owner();
  const other = await owner();
  t.after(() => db.user.deleteMany({ where: { id: { in: [fixture.userId, other.userId] } } }));
  await assert.rejects(
    runDualHabitResearch(db, {
      userId: other.userId,
      habitId: fixture.habitId,
      jobId: randomUUID(),
      asOfMs,
      dataOrigin: "synthetic"
    }, runtime),
    /RESEARCH_HABIT_NOT_FOUND/
  );
  const job = await claimedJob(fixture.userId, fixture.habitId);
  const outcome: DualHabitResearchOutcome = {
    kind: "native_research_batch",
    modelCode: "habit-dual-v1",
    modelVersion: "0.1.0",
    mode: "dual",
    inputRevision: "sha256:invalid",
    inputRevisionText: "{}",
    inputRevisionHash: "invalid",
    adoptionAllowed: false,
    executions: []
  };
  await assert.rejects(
    persistDualHabitResearchOutcome(db, {
      userId: other.userId,
      habitId: fixture.habitId,
      fence: { jobId: job.id, leaseToken: "current-dual-lease", attempt: 1, requestedRevision: 3 }
    }, outcome),
    /NATIVE_RESEARCH_OUTCOME_INVALID/
  );
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } })).result, null);
});

test("growth panel exposes only the approved dual research explanation", () => {
  const source = readFileSync(
    resolve(import.meta.dirname, "../src/app/dashboard/habit-growth-panel.tsx"),
    "utf8"
  );
  assert.match(source, /启动与执行分别估计；缺少证据的一维保持空缺。研究结果不会直接替换当前参数。/u);
  assert.match(source, /research\?\.dual/u);
  assert.match(source, /native_research_batch/u);
  assert.match(source, /\/api\/v1\/quant\/habits\/.*\/fit/u);
  assert.doesNotMatch(source, /采用双维研究参数|应用双维参数/u);
});
