import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { resolveResearchEngine, resolveRuntimePaths } from "@stepmark/core/node/runtime-paths";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import type { ResearchPayload } from "@stepmark/core/ai-native";
import { getDb } from "../src/server/db";
import { issueSession } from "../src/server/security";
import { GET as habitAbilityRoute } from "../src/app/api/v1/research/habit-ability/route";
import {
  PATCH as correctWorkEvidence,
  DELETE as deleteWorkEvidence
} from "../src/app/api/v1/assistant/evidence/route";
import { canonicalJsonText, sha256Text } from "../src/server/evidence-trace";
import { enqueueHabitAbilityResearch, processModelFitJobs } from "../src/server/model-fit-queue";
import { createResearchRunner } from "../src/server/research/research-runner";
import { groundedWorkEvidence } from "../src/server/work-evidence";
import { saveAssistantWorkEvidence } from "../src/server/work-evidence-store";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import {
  readHabitAbilityResearchSnapshot,
  type HabitAbilityResearchSnapshot,
  type LaggedHabitObservation,
  type LaggedTargetObservation
} from "../src/server/research/habit-ability-research-repository";
import {
  persistHabitAbilityResearch,
  runHabitAbilityLaggedStages,
  runHabitAbilityResearch,
  type HabitAbilityResearchEnvelope
} from "../src/server/research/habit-ability-research-service";
import {
  presentHabitAbilityResearchEnvelope,
  readLatestHabitAbilityResearch
} from "../src/server/research/habit-ability-research-read";

const db = getDb();
const DAY_MS = 86_400_000;
const asOfMs = Date.parse("2026-12-01T00:00:00.000Z");
const startMs = Date.parse("2026-09-01T00:00:00.000Z");
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const { binaryPath, expectedSha256: binarySha256 } = resolveResearchEngine(resolveRuntimePaths(import.meta.url));
assert.equal(createHash("sha256").update(readFileSync(binaryPath)).digest("hex"), binarySha256);
const native = new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 });
const runtime = { native, control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 } };

function fixtureSnapshot(variant: "base" | "constant" | "future-noise" = "base") {
  const fixture = JSON.parse(readFileSync(
    resolve(coreRoot, "src/ai-native-research/fixtures/lagged-select.json"),
    "utf8"
  )) as { payload: ResearchPayload };
  const payload = structuredClone(fixture.payload);
  if (variant === "constant") {
    for (const row of payload.input.habit as { value: number }[]) row.value = 2;
  }
  if (variant === "future-noise") {
    for (const [index, row] of (payload.input.habit as { occurredAtMs: number; value: number }[]).entries()) {
      if (row.occurredAtMs > 2_592_000_000) row.value = (index * 7 + 3) % 5;
    }
  }
  const observations = payload.input.observations as unknown as LaggedTargetObservation[];
  const habitRows = (payload.input.habit as unknown as Omit<LaggedHabitObservation, "habitId">[])
    .map((row) => ({ ...row, habitId: "synthetic-habit", source: row.source ?? "habit_reflection" }));
  const revision = {
    format: "stepmark-habit-ability-lagged-snapshot-v1",
    participantKey: "synthetic-fixture",
    habitId: "synthetic-habit",
    abilityCode: "thinking",
    habitIndicator: "initiation",
    asOfMs: payload.asOfMs,
    windowStartMs: 0,
    windowEndMs: payload.asOfMs,
    observations,
    habit: habitRows
  } as const;
  const inputRevisionText = canonicalJsonText(revision);
  const inputRevisionHash = sha256Text(inputRevisionText);
  const snapshot: HabitAbilityResearchSnapshot = {
    ...revision,
    inputRevisionText,
    inputRevisionHash,
    inputRevision: `sha256:${inputRevisionHash}`
  };
  return snapshot;
}

async function owner(t: TestContext) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => { await db.user.deleteMany({ where: { id: user.id } }); });
  return user;
}

async function habit(userId: string) {
  return db.habit.create({
    data: { userId, title: "B10 isolated fixture", action: "practice without causal claims" },
    select: { id: true }
  });
}

async function target(input: {
  userId: string;
  taskId: string;
  occurredAtMs: number;
  createdAtMs?: number;
  level?: number;
  abilityCode?: string;
  quote?: string;
}) {
  const occurred = new Date(input.occurredAtMs);
  return db.workEvidence.create({
    data: {
      userId: input.userId,
      domain: input.abilityCode ?? "thinking",
      abilityCode: input.abilityCode ?? "thinking",
      stage: 2,
      actionQuote: input.quote ?? `private action ${randomUUID()}`,
      outcomeQuote: `private outcome ${randomUUID()}`,
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: occurred.toISOString().slice(0, 10),
      modelId: "b10-test",
      rubric: "work-evidence-v2",
      taskId: input.taskId,
      observedOn: occurred,
      behaviorLevel: input.level ?? 2,
      assistanceLevel: "independent",
      independentContribution: true,
      taskDifficulty: "moderate",
      reviewStatus: "system_verified",
      timePrecision: "day",
      createdAt: new Date(input.createdAtMs ?? input.occurredAtMs + 60_000)
    },
    select: { id: true }
  });
}

async function event(input: {
  habitId: string;
  occurredAtMs: number;
  createdAtMs?: number;
  completed?: boolean;
}) {
  return db.habitEvent.create({
    data: {
      habitId: input.habitId,
      opportunityKey: `b10:${randomUUID()}`,
      eligible: true,
      completed: input.completed ?? true,
      occurredAt: new Date(input.occurredAtMs),
      source: "b10_test",
      createdAt: new Date(input.createdAtMs ?? input.occurredAtMs + 60_000)
    },
    select: { id: true }
  });
}

function read(userId: string, habitId: string, habitIndicator: "initiation" | "practice_volume") {
  return readHabitAbilityResearchSnapshot(db, {
    userId,
    habitId,
    abilityCode: "thinking",
    habitIndicator,
    asOfMs,
    windowStartMs: startMs,
    windowEndMs: asOfMs
  });
}

test("repository keeps one owner, excludes future rows and never selects raw notes", async (t) => {
  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  const targetAt = startMs + 20 * DAY_MS;
  const ownedTarget = await target({
    userId: user.id,
    taskId: "owned-target-task",
    occurredAtMs: targetAt,
    level: 3,
    quote: "owned private action must stay in PostgreSQL"
  });
  const ownedEvent = await event({ habitId: ownedHabit.id, occurredAtMs: targetAt - 2 * DAY_MS });
  await db.habitReflection.create({
    data: {
      habitId: ownedHabit.id,
      eventId: ownedEvent.id,
      note: "owned private reflection must stay in PostgreSQL",
      sourceQuote: "owned private source quote",
      initiationLevel: 4,
      observedAt: new Date(targetAt - 2 * DAY_MS),
      reviewStatus: "user_confirmed",
      createdAt: new Date(targetAt - 2 * DAY_MS + 60_000)
    }
  });

  const before = await read(user.id, ownedHabit.id, "initiation");
  const beforePractice = await read(user.id, ownedHabit.id, "practice_volume");
  assert.equal(before.observations.length, 1);
  assert.deepEqual(before.observations[0], {
    participantKey: user.id,
    targetKey: `work-evidence:${ownedTarget.id}`,
    taskId: "owned-target-task",
    occurredAtMs: targetAt,
    availableAtMs: targetAt + 60_000,
    abilityLevel: 3,
    difficulty: "moderate",
    assistance: "independent",
    independentContribution: true,
    reviewStatus: "system_verified",
    targetScale: "ordinal_0_4"
  });
  assert.deepEqual(before.habit, [{
    participantKey: user.id,
    habitId: ownedHabit.id,
    occurredAtMs: targetAt - 2 * DAY_MS,
    availableAtMs: targetAt - 2 * DAY_MS + 60_000,
    value: 4,
    taskId: ownedEvent.id,
    source: "habit_reflection"
  }]);
  assert.equal(beforePractice.habit.length, 1);
  assert.equal(beforePractice.habit[0]!.taskId, ownedEvent.id);
  assert.equal(beforePractice.habit[0]!.value, 1);
  assert.equal(before.inputRevision, `sha256:${before.inputRevisionHash}`);

  const other = await owner(t);
  const foreignHabit = await habit(other.id);
  await target({
    userId: other.id,
    taskId: "owned-target-task",
    occurredAtMs: targetAt,
    level: 0,
    quote: "foreign private action must never be paired"
  });
  const foreignEvent = await event({ habitId: foreignHabit.id, occurredAtMs: targetAt - 2 * DAY_MS });
  await db.habitReflection.create({
    data: {
      habitId: foreignHabit.id,
      eventId: foreignEvent.id,
      note: "foreign private note",
      initiationLevel: 0,
      observedAt: new Date(targetAt - 2 * DAY_MS),
      createdAt: new Date(targetAt - 2 * DAY_MS + 60_000)
    }
  });
  await target({
    userId: user.id,
    taskId: "future-availability",
    occurredAtMs: targetAt + DAY_MS,
    createdAtMs: asOfMs + DAY_MS,
    level: 0
  });
  const futureEvent = await event({
    habitId: ownedHabit.id,
    occurredAtMs: targetAt,
    createdAtMs: asOfMs + DAY_MS,
    completed: false
  });
  await db.habitReflection.create({
    data: {
      habitId: ownedHabit.id,
      eventId: futureEvent.id,
      note: "future private note",
      initiationLevel: 0,
      observedAt: new Date(targetAt),
      createdAt: new Date(asOfMs + DAY_MS)
    }
  });

  const after = await read(user.id, ownedHabit.id, "initiation");
  const afterPractice = await read(user.id, ownedHabit.id, "practice_volume");
  assert.equal(after.inputRevisionText, before.inputRevisionText);
  assert.equal(afterPractice.inputRevisionText, beforePractice.inputRevisionText);
  for (const serialized of [after.inputRevisionText, afterPractice.inputRevisionText]) {
    assert.equal(serialized.includes("private action"), false);
    assert.equal(serialized.includes("private outcome"), false);
    assert.equal(serialized.includes("private reflection"), false);
    assert.equal(serialized.includes("private note"), false);
    assert.equal(serialized.includes(other.id), false);
  }
  const foreign = await read(other.id, foreignHabit.id, "initiation");
  assert.equal(foreign.observations[0]!.participantKey, other.id);
  assert.equal(foreign.habit[0]!.participantKey, other.id);
  assert.equal(foreign.inputRevisionText.includes(user.id), false);
  await assert.rejects(read(user.id, foreignHabit.id, "initiation"), /RESEARCH_HABIT_NOT_FOUND/);

  const outsideWindow = await readHabitAbilityResearchSnapshot(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    habitIndicator: "initiation",
    asOfMs,
    windowStartMs: targetAt + DAY_MS,
    windowEndMs: asOfMs
  });
  assert.equal(outsideWindow.observations.length, 0);
  assert.equal(outsideWindow.habit.length, 0);
});

test("real Rust select passes its exact locked config and hash into score", async () => {
  assert.match(process.env.RESEARCH_NATIVE_SHA256 ?? "", /^[a-f0-9]{64}$/u);
  assert.equal(binarySha256, process.env.RESEARCH_NATIVE_SHA256);
  const outcome = await runHabitAbilityLaggedStages(fixtureSnapshot(), runtime, {
    jobId: "synthetic-lagged-job",
    minimumTestTargets: 8,
    minimumParticipants: 5,
    dataOrigin: "synthetic"
  });
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.select.status, "OK");
  assert.equal(outcome.select.stage, "select");
  assert.ok(outcome.score);
  assert.equal(outcome.score.stage, "score");
  assert.equal(outcome.score.status, "OK");
  assert.equal(outcome.select.modelCode, "habit-ability-lag-v1");
  assert.equal(outcome.select.mode, "lagged");
  assert.equal(outcome.score.inputRevision, outcome.select.inputRevision);
  assert.equal(outcome.score.jobKey, outcome.select.jobKey);
  assert.equal(outcome.select.adoptionAllowed, false);
  assert.equal(outcome.score.adoptionAllowed, false);
  assert.equal(outcome.score.output.associationOnly, true);
  assert.equal(outcome.score.output.causalClaim, false);

  const locked = outcome.select.output.locked as Record<string, unknown>;
  assert.equal(typeof locked.configHash, "string");
  assert.equal(outcome.configHash, locked.configHash);
  assert.equal(outcome.score.output.pairedTargets, 38);
  assert.equal(outcome.score.output.pairedParticipants, 5);
  const scoreRequest = JSON.parse(outcome.traces.score!.requestText) as {
    payload: { input: { locked: Record<string, unknown>; habit: Record<string, unknown>[]; observations: Record<string, unknown>[] } };
  };
  assert.deepEqual(scoreRequest.payload.input.locked, locked);
  assert.equal(scoreRequest.payload.input.locked.configHash, outcome.configHash);
  assert.equal(scoreRequest.payload.input.habit.some((row) => Object.hasOwn(row, "habitId")), false);
  assert.equal(scoreRequest.payload.input.observations.every((row) => typeof row.taskId === "string"), true);
  for (const trace of [outcome.traces.select, outcome.traces.score!]) {
    assert.equal(trace.requestHash, createHash("sha256").update(trace.requestText).digest("hex"));
    assert.equal(trace.responseHash, createHash("sha256").update(trace.responseText).digest("hex"));
    assert.equal(trace.engineSha256, binarySha256);
    assert.equal(trace.engineVersion, "0.1.0");
    assert.equal(trace.protocolVersion, 1);
    assert.equal(trace.schemaVersion, 2);
    assert.ok(trace.resourceUsage);
  }
});

test("real Rust reports an interval crossing zero and a negative improvement without reinterpretation", async () => {
  const crossing = await runHabitAbilityLaggedStages(fixtureSnapshot("constant"), runtime, {
    jobId: "synthetic-crossing-zero",
    minimumTestTargets: 8,
    minimumParticipants: 5,
    dataOrigin: "synthetic"
  });
  assert.ok(crossing.score);
  const crossingInterval = crossing.score.output.improvementInterval95 as [number, number];
  assert.equal(crossing.score.output.interpretation, "no_clear_gain");
  assert.ok(crossingInterval[0] < 0 && crossingInterval[1] > 0);

  const negative = await runHabitAbilityLaggedStages(fixtureSnapshot("future-noise"), runtime, {
    jobId: "synthetic-negative-improvement",
    minimumTestTargets: 8,
    minimumParticipants: 5,
    dataOrigin: "synthetic"
  });
  assert.ok(negative.score);
  assert.ok((negative.score.output.improvement as number) < 0);
  assert.ok((negative.score.output.enhancedMetrics as { rmse: number }).rmse >
    (negative.score.output.baselineMetrics as { rmse: number }).rmse);
  assert.equal(negative.score.output.causalClaim, false);
});

test("Rust target self-exclusion makes a same-task practice row unable to change scoring", async () => {
  const baseSnapshot = fixtureSnapshot();
  const base = await runHabitAbilityLaggedStages(baseSnapshot, runtime, {
    jobId: "self-exclusion-base",
    minimumTestTargets: 8,
    minimumParticipants: 5,
    dataOrigin: "synthetic"
  });
  const locked = base.select.output.locked as { lagDays: number; windowDays: number; trainEndMs: number };
  const targetRow = [...baseSnapshot.observations]
    .sort((a, b) => b.occurredAtMs - a.occurredAtMs)
    .find((candidate) =>
      candidate.occurredAtMs > locked.trainEndMs + (locked.lagDays + 2) * DAY_MS &&
      baseSnapshot.habit.some((row) =>
        row.participantKey === candidate.participantKey &&
        row.availableAtMs < candidate.occurredAtMs &&
        row.occurredAtMs >= candidate.occurredAtMs - (locked.lagDays + locked.windowDays) * DAY_MS &&
        row.occurredAtMs < candidate.occurredAtMs - locked.lagDays * DAY_MS
      )
    );
  assert.ok(targetRow);
  const occurredAtMs = targetRow.occurredAtMs - locked.lagDays * DAY_MS - 1000;
  const alteredSnapshot: HabitAbilityResearchSnapshot = {
    ...baseSnapshot,
    habit: [...baseSnapshot.habit, {
      participantKey: targetRow.participantKey,
      habitId: "synthetic-habit",
      occurredAtMs,
      availableAtMs: occurredAtMs + 1000,
      value: 4,
      taskId: targetRow.taskId,
      source: "habit_reflection"
    }]
  };
  const altered = await runHabitAbilityLaggedStages(alteredSnapshot, runtime, {
    jobId: "self-exclusion-altered",
    minimumTestTargets: 8,
    minimumParticipants: 5,
    dataOrigin: "synthetic"
  });
  assert.deepEqual(altered.select.output, base.select.output);
  assert.ok(altered.score && base.score);
  const { improvementInterval95: _baseInterval, ...baseComparable } = base.score.output;
  const { improvementInterval95: _alteredInterval, ...alteredComparable } = altered.score.output;
  assert.deepEqual(alteredComparable, baseComparable);
  const request = JSON.parse(altered.traces.score!.requestText) as {
    payload: { input: { habit: { taskId?: string }[] } };
  };
  assert.equal(request.payload.input.habit.some((row) => row.taskId === targetRow.taskId), true);
});

test("no-pair direct application research persists nothing and returns real Rust INSUFFICIENT", async (t) => {
  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  await target({
    userId: user.id,
    taskId: "only-target-without-habit",
    occurredAtMs: startMs + 10 * DAY_MS
  });
  const outcome = await runHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    habitIndicator: "practice_volume",
    asOfMs,
    windowStartMs: 0
  }, runtime);
  assert.equal(outcome.status, "insufficient");
  assert.equal(outcome.select.status, "INSUFFICIENT");
  assert.equal(outcome.score, null);
  assert.equal(outcome.traces.score, null);
  assert.equal(outcome.select.adoptionAllowed, false);
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
});

async function addSeries(userId: string, habitId: string, count: number, offset = 0) {
  await db.workEvidence.createMany({
    data: Array.from({ length: count }, (_, index) => {
      const occurred = new Date(startMs + index * DAY_MS);
      return {
        userId,
        domain: "thinking",
        abilityCode: "thinking",
        stage: 2,
        actionQuote: `series private action ${randomUUID()}`,
        outcomeQuote: `series private outcome ${randomUUID()}`,
        digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
        reportDay: occurred.toISOString().slice(0, 10),
        modelId: "b10-series",
        rubric: "work-evidence-v2",
        taskId: `series-target-${userId}-${index}`,
        observedOn: occurred,
        behaviorLevel: (index + offset) % 5,
        assistanceLevel: "independent",
        independentContribution: true,
        taskDifficulty: "moderate",
        reviewStatus: "system_verified",
        timePrecision: "day",
        createdAt: new Date(occurred.getTime() + 60_000)
      };
    })
  });
  await db.habitEvent.createMany({
    data: Array.from({ length: count }, (_, index) => {
      const occurredMs = startMs + index * DAY_MS - 2 * DAY_MS - 1000;
      return {
        habitId,
        opportunityKey: `b10-series-${randomUUID()}`,
        eligible: true,
        completed: (index + offset) % 2 === 0,
        occurredAt: new Date(occurredMs),
        source: "b10_test",
        createdAt: new Date(occurredMs + 60_000)
      };
    })
  });
}

test("single-owner real select/score is fenced transactionally and foreign/future rows cannot alter it", async (t) => {
  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  await addSeries(user.id, ownedHabit.id, 34);
  const leaseToken = randomUUID().replaceAll("-", "");
  const job = await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "habit",
      subjectId: ownedHabit.id,
      modelCode: "habit-ability-lag-v1",
      requestSource: "new_evidence",
      jobType: "habit_ability_research",
      dedupeKey: `b10:${randomUUID()}`,
      status: "CLAIMED",
      attempts: 3,
      requestedRevision: 7,
      leaseToken,
      claimExpiresAt: new Date(Date.now() + 60_000)
    },
    select: { id: true }
  });
  const input = {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking" as const,
    habitIndicator: "practice_volume" as const,
    asOfMs,
    windowStartMs: 0,
    jobId: job.id
  };
  const outcome = await runHabitAbilityResearch(db, input, runtime);
  assert.equal(outcome.status, "ready");
  assert.equal(outcome.select.status, "OK");
  assert.ok(outcome.score);
  assert.equal(outcome.score.status, "OK");
  assert.equal(outcome.score.output.pairedParticipants, 1);
  assert.equal(outcome.score.reasonCodes.includes("INSUFFICIENT_PARTICIPANTS"), false);
  assert.equal(outcome.score.adoptionAllowed, false);
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 1);

  const fence = { jobId: job.id, leaseToken, attempt: 3, requestedRevision: 7 };
  const persistInput = { userId: user.id, habitId: ownedHabit.id, abilityCode: "thinking" as const };
  const assertNoWrite = async () => {
    const current = await db.modelFitJob.findUniqueOrThrow({
      where: { id: job.id },
      select: { result: true, requestText: true, responseText: true, requestHash: true, responseHash: true }
    });
    assert.equal(current.result, null);
    assert.equal(current.requestText, null);
    assert.equal(current.responseText, null);
    assert.equal(current.requestHash, null);
    assert.equal(current.responseHash, null);
  };
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, { ...fence, leaseToken: "stale" }), "stale");
  await assertNoWrite();
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, { ...fence, attempt: 2 }), "stale");
  await assertNoWrite();
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, { ...fence, requestedRevision: 6 }), "stale");
  await assertNoWrite();
  assert.equal(await persistHabitAbilityResearch(db, { ...persistInput, userId: randomUUID() }, outcome, fence), "stale");
  await assertNoWrite();

  await db.modelFitJob.update({ where: { id: job.id }, data: { claimExpiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, fence), "stale");
  await assertNoWrite();
  await db.modelFitJob.update({ where: { id: job.id }, data: { claimExpiresAt: new Date(Date.now() + 60_000) } });
  await db.modelFitJob.update({ where: { id: job.id }, data: { cancelRequestedAt: new Date() } });
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, fence), "stale");
  await assertNoWrite();
  await db.modelFitJob.update({ where: { id: job.id }, data: { cancelRequestedAt: null } });
  await db.modelFitJob.update({ where: { id: job.id }, data: { status: "PENDING" } });
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, fence), "stale");
  await assertNoWrite();
  await db.modelFitJob.update({ where: { id: job.id }, data: { status: "CLAIMED" } });
  await db.modelFitJob.update({ where: { id: job.id }, data: { requestedRevision: 8 } });
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, fence), "stale");
  await assertNoWrite();
  await db.modelFitJob.update({ where: { id: job.id }, data: { requestedRevision: 7 } });

  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, fence), "persisted");
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } });
  assert.equal(stored.status, "DONE");
  assert.equal(stored.leaseToken, null);
  assert.equal(stored.claimExpiresAt, null);
  assert.equal(stored.requestText, outcome.traces.score!.requestText);
  assert.equal(stored.responseText, outcome.traces.score!.responseText);
  assert.equal(stored.requestHash, outcome.traces.score!.requestHash);
  assert.equal(stored.responseHash, outcome.traces.score!.responseHash);
  assert.equal(stored.evidenceRevisionHash, outcome.inputRevisionHash);
  assert.equal(stored.inputRevisionText, outcome.inputRevisionText);
  assert.equal(stored.modelVersion, "habit-ability-lag-v1@0.1.0");
  assert.equal(stored.parameterVersion, outcome.configHash);
  assert.equal(stored.engineVersion, "0.1.0");
  assert.equal(stored.engineSha256, binarySha256);
  assert.deepEqual(stored.result, JSON.parse(JSON.stringify(outcome)));
  assert.equal(stored.requestText!.includes("series private action"), false);
  assert.equal(stored.responseText!.includes("series private outcome"), false);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.abilityEstimate.count({ where: { userId: user.id } }), 0);
  const persistedResult = stored.result;
  assert.equal(await persistHabitAbilityResearch(db, persistInput, outcome, fence), "stale");
  assert.deepEqual((await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } })).result, persistedResult);

  const other = await owner(t);
  const otherHabit = await habit(other.id);
  await addSeries(other.id, otherHabit.id, 34, 2);
  await target({
    userId: user.id,
    taskId: "owned-future-label",
    occurredAtMs: startMs + 34 * DAY_MS,
    createdAtMs: asOfMs + DAY_MS,
    level: 4
  });
  await event({
    habitId: ownedHabit.id,
    occurredAtMs: startMs + 34 * DAY_MS,
    createdAtMs: asOfMs + DAY_MS,
    completed: false
  });
  const unchanged = await runHabitAbilityResearch(db, input, runtime);
  assert.equal(unchanged.inputRevisionText, outcome.inputRevisionText);
  assert.equal(unchanged.configHash, outcome.configHash);
  assert.deepEqual(unchanged.select.output, outcome.select.output);
  assert.deepEqual(unchanged.score?.output, outcome.score.output);
  assert.deepEqual((await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } })).result, persistedResult);
});

test("single-owner Worker research persists a real Rust score and returns its metrics to the owner", async (t) => {
  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  await addSeries(user.id, ownedHabit.id, 34);
  const enqueued = await enqueueHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking"
  });
  assert.ok(enqueued);

  const summary = await processModelFitJobs(db, {
    now: new Date(asOfMs),
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    runResearch: createResearchRunner(runtime)
  });
  assert.equal(summary.failed, 0, JSON.stringify(summary));
  assert.equal(summary.completed, 1, JSON.stringify(summary));
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: enqueued.jobId } });
  assert.equal(stored.status, "DONE", stored.lastError ?? "single-owner B10 Worker failed");
  assert.equal(stored.lastError, null);
  const persisted = stored.result as unknown as HabitAbilityResearchEnvelope;
  assert.equal(persisted.participantKey, user.id);
  assert.equal(persisted.status, "ready");
  assert.equal(persisted.adoptionAllowed, false);
  assert.equal(persisted.select.status, "OK");
  assert.ok(persisted.score);
  assert.equal(persisted.score.status, "OK");
  assert.equal(persisted.score.adoptionAllowed, false);
  const output = persisted.score.output;
  assert.equal(output.pairedParticipants, 1);
  assert.ok((output.pairedTargets as number) >= 8);
  assert.equal(Number.isFinite((output.baselineMetrics as { rmse: number }).rmse), true);
  assert.equal(Number.isFinite((output.enhancedMetrics as { rmse: number }).rmse), true);
  assert.equal(output.improvementInterval95, null);
  const scoreRequest = JSON.parse(persisted.traces.score!.requestText) as {
    payload: { input: { minimumTestTargets: number; minimumParticipants: number } };
  };
  assert.equal(scoreRequest.payload.input.minimumTestTargets, 8);
  assert.equal(scoreRequest.payload.input.minimumParticipants, 1);

  const ownerRead = await readLatestHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    inputRevision: persisted.inputRevision
  });
  if (ownerRead.status !== "ready") assert.fail(`owner read was not ready: ${JSON.stringify(ownerRead)}`);
  assert.equal(ownerRead.resultStatus, "OK");
  assert.equal(ownerRead.adoptionAllowed, false);
  assert.equal(ownerRead.baselineRmse, (output.baselineMetrics as { rmse: number }).rmse);
  assert.equal(ownerRead.enhancedRmse, (output.enhancedMetrics as { rmse: number }).rmse);
  assert.equal(ownerRead.improvement, output.improvement);
  assert.deepEqual(ownerRead.improvementInterval95, output.improvementInterval95);
  assert.equal(ownerRead.pairedTargets, output.pairedTargets);
  assert.equal(ownerRead.pairedParticipants, 1);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
});

test("single-owner research stays insufficient when fewer than eight paired test targets remain", async (t) => {
  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  await addSeries(user.id, ownedHabit.id, 18);
  const outcome = await runHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    habitIndicator: "practice_volume",
    asOfMs,
    windowStartMs: 0
  }, runtime);
  assert.equal(outcome.select.status, "OK");
  assert.ok(outcome.score);
  assert.equal(outcome.status, "insufficient", JSON.stringify({
    pairedTargets: outcome.score.output.pairedTargets,
    reasonCodes: outcome.score.reasonCodes
  }));
  assert.equal(outcome.score.status, "INSUFFICIENT");
  assert.ok(outcome.score.reasonCodes.includes("INSUFFICIENT_TEST_TARGETS"));
  assert.equal(outcome.score.reasonCodes.includes("INSUFFICIENT_PARTICIPANTS"), false);
  assert.equal(outcome.adoptionAllowed, false);
});

test("an unavailable designated Rust binary fails without a TypeScript fallback or a job write", async (t) => {
  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  const missing = new RustResearchAdapter({
    binaryPath: resolve(coreRoot, "native-research/target/release/not-present-b10.exe"),
    expectedSha256: binarySha256
  });
  await assert.rejects(runHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    habitIndicator: "practice_volume",
    asOfMs
  }, { native: missing, control: runtime.control }), /NATIVE_BINARY_UNAVAILABLE/);
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
});

test("read projection exposes actual Rust metrics and trace hashes, never exact IPC text", async () => {
  const outcome = await runHabitAbilityLaggedStages(fixtureSnapshot(), runtime, {
    jobId: "projection-real-rust",
    minimumTestTargets: 8,
    minimumParticipants: 5,
    dataOrigin: "synthetic"
  });
  const presented = presentHabitAbilityResearchEnvelope(outcome);
  const output = outcome.score!.output;
  assert.equal(presented.status, "ready");
  assert.equal(presented.modelCode, "habit-ability-lag-v1");
  assert.equal(presented.mode, "lagged");
  assert.equal(presented.stage, "score");
  assert.equal(presented.adoptionAllowed, false);
  assert.equal(presented.baselineRmse, (output.baselineMetrics as { rmse: number }).rmse);
  assert.equal(presented.enhancedRmse, (output.enhancedMetrics as { rmse: number }).rmse);
  assert.equal(presented.improvement, output.improvement);
  assert.deepEqual(presented.improvementInterval95, output.improvementInterval95);
  assert.equal(presented.pairedTargets, output.pairedTargets);
  assert.equal(presented.pairedParticipants, output.pairedParticipants);
  assert.equal(presented.lagDays, output.lagDays);
  assert.equal(presented.windowDays, output.windowDays);
  assert.equal(presented.calibration.status, "uncalibrated");
  assert.equal(presented.calibration.configHash, outcome.configHash);
  assert.equal(presented.trace.score?.requestHash, outcome.traces.score!.requestHash);
  assert.equal(presented.trace.score?.responseHash, outcome.traces.score!.responseHash);
  assert.equal(presented.trace.score?.engineSha256, binarySha256);
  const serialized = JSON.stringify(presented);
  for (const forbidden of ["requestText", "responseText", "inputRevisionText", "private action", "private note"]) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

async function habitAbilityRequest(userId: string | null, query = "") {
  const session = userId ? await issueSession(userId, "WECHAT") : null;
  return new NextRequest(`http://localhost:3000/api/v1/research/habit-ability${query}`, {
    method: "GET",
    ...(session ? { headers: { authorization: `Bearer ${session.token}` } } : {})
  });
}

test("GET reads only the owner's latest matching DONE envelope with explicit pending/insufficient states", async (t) => {
  const unauthenticated = await habitAbilityRoute(await habitAbilityRequest(null));
  assert.equal(unauthenticated.status, 401);

  const user = await owner(t);
  const ownedHabit = await habit(user.id);
  await target({
    userId: user.id,
    taskId: "api-no-pair-target",
    occurredAtMs: startMs + 5 * DAY_MS,
    quote: "api private action must not leave the server"
  });
  const leaseToken = randomUUID().replaceAll("-", "");
  const job = await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "habit",
      subjectId: ownedHabit.id,
      modelCode: "habit-ability-lag-v1",
      requestSource: "new_evidence",
      jobType: "habit_ability_research",
      dedupeKey: `b10-api:${randomUUID()}`,
      status: "CLAIMED",
      attempts: 1,
      requestedRevision: 1,
      leaseToken,
      claimExpiresAt: new Date(Date.now() + 60_000)
    },
    select: { id: true }
  });
  const outcome = await runHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    habitIndicator: "practice_volume",
    asOfMs,
    windowStartMs: 0,
    jobId: job.id
  }, runtime);
  assert.equal(await persistHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking"
  }, outcome, { jobId: job.id, leaseToken, attempt: 1, requestedRevision: 1 }), "persisted");

  const response = await habitAbilityRoute(await habitAbilityRequest(
    user.id,
    `?habitId=${ownedHabit.id}&abilityCode=thinking&inputRevision=${encodeURIComponent(outcome.inputRevision)}`
  ));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const text = await response.text();
  const body = JSON.parse(text) as {
    status: string;
    stage?: string;
    resultStatus?: string;
    reasonCodes?: string[];
    inputRevision?: string;
  };
  assert.equal(body.status, "insufficient");
  assert.equal(body.stage, "select");
  assert.equal(body.resultStatus, "INSUFFICIENT");
  assert.ok(body.reasonCodes && body.reasonCodes.length > 0);
  assert.equal(body.inputRevision, outcome.inputRevision);
  for (const forbidden of ["requestText", "responseText", "inputRevisionText", "private action", "private outcome"]) {
    assert.equal(text.includes(forbidden), false);
  }

  const direct = await readLatestHabitAbilityResearch(db, {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking",
    inputRevision: outcome.inputRevision
  });
  assert.equal(direct.status, "insufficient");
  const mismatched = await habitAbilityRoute(await habitAbilityRequest(
    user.id,
    `?habitId=${ownedHabit.id}&inputRevision=${encodeURIComponent(`sha256:${"0".repeat(64)}`)}`
  ));
  assert.equal(mismatched.status, 200);
  const mismatchedBody = await mismatched.json();
  assert.equal(mismatchedBody.status, "insufficient");
  assert.equal(mismatchedBody.reason, "no_matching_result");
  const invalidRevision = await habitAbilityRoute(await habitAbilityRequest(user.id, "?inputRevision=bad"));
  assert.equal(invalidRevision.status, 400);

  const other = await owner(t);
  const foreignRead = await habitAbilityRoute(await habitAbilityRequest(other.id, `?habitId=${ownedHabit.id}`));
  assert.equal(foreignRead.status, 200);
  const foreignBody = await foreignRead.json();
  assert.equal(foreignBody.status, "insufficient");
  assert.equal(foreignBody.reason, "no_result");

  const pendingHabit = await habit(user.id);
  await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "habit",
      subjectId: pendingHabit.id,
      modelCode: "habit-ability-lag-v1",
      requestSource: "new_evidence",
      jobType: "habit_ability_research",
      dedupeKey: `b10-pending:${randomUUID()}`,
      status: "PENDING",
      requestedRevision: 2
    }
  });
  const pending = await habitAbilityRoute(await habitAbilityRequest(user.id, `?habitId=${pendingHabit.id}`));
  assert.equal(pending.status, 200);
  assert.equal((await pending.json()).status, "pending");
});

test("read projection distinguishes terminal process failures without relaxing owner or research filters", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const ownedHabit = await habit(user.id);
  const readInput = {
    userId: user.id,
    habitId: ownedHabit.id,
    abilityCode: "thinking" as const
  };
  assert.deepEqual(await readLatestHabitAbilityResearch(db, readInput), {
    status: "insufficient",
    reason: "no_result"
  });
  const revisionHash = "a".repeat(64);
  const failedJob = await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "habit",
      subjectId: ownedHabit.id,
      modelCode: "habit-ability-lag-v1",
      requestSource: "new_evidence",
      jobType: "habit_ability_research",
      dedupeKey: `b10-terminal:${randomUUID()}`,
      status: "FAILED",
      requestedRevision: 3,
      inputPayload: {
        schemaVersion: 1,
        abilityCode: "thinking",
        habitIndicator: "practice_volume"
      },
      evidenceRevisionHash: revisionHash,
      lastError: "native_process_timeout"
    },
    select: { id: true }
  });

  for (const [jobStatus, lastError] of [
    ["FAILED", "native_process_timeout"],
    ["CANCELLED", "cancelled_by_owner"],
    ["SKIPPED", "unsupported_subject"]
  ] as const) {
    await db.modelFitJob.update({
      where: { id: failedJob.id },
      data: { status: jobStatus, lastError }
    });
    assert.deepEqual(await readLatestHabitAbilityResearch(db, {
      ...readInput,
      inputRevision: `sha256:${revisionHash}`
    }), { status: "failed", jobStatus, lastError });
  }
  assert.deepEqual(await readLatestHabitAbilityResearch(db, {
    ...readInput,
    inputRevision: `sha256:${"b".repeat(64)}`
  }), { status: "insufficient", reason: "no_matching_result" });
  assert.deepEqual(await readLatestHabitAbilityResearch(db, {
    ...readInput,
    abilityCode: "prediction"
  }), { status: "insufficient", reason: "no_result" });
  assert.deepEqual(await readLatestHabitAbilityResearch(db, {
    ...readInput,
    userId: other.id
  }), { status: "insufficient", reason: "no_result" });
  const otherHabit = await habit(user.id);
  assert.deepEqual(await readLatestHabitAbilityResearch(db, {
    ...readInput,
    habitId: otherHabit.id
  }), { status: "insufficient", reason: "no_result" });

  const wrongDefinitionHabit = await habit(user.id);
  const wrongDefinition = await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "habit",
      subjectId: wrongDefinitionHabit.id,
      modelCode: "other-model",
      requestSource: "new_evidence",
      jobType: "habit_ability_research",
      dedupeKey: `b10-wrong-definition:${randomUUID()}`,
      status: "FAILED",
      inputPayload: { schemaVersion: 1, abilityCode: "thinking" },
      lastError: "must_not_leak"
    },
    select: { id: true }
  });
  const wrongDefinitionInput = {
    userId: user.id,
    habitId: wrongDefinitionHabit.id,
    abilityCode: "thinking" as const
  };
  assert.deepEqual(await readLatestHabitAbilityResearch(db, wrongDefinitionInput), {
    status: "insufficient",
    reason: "no_result"
  });
  await db.modelFitJob.update({
    where: { id: wrongDefinition.id },
    data: { modelCode: "habit-ability-lag-v1", jobType: "other-job" }
  });
  assert.deepEqual(await readLatestHabitAbilityResearch(db, wrongDefinitionInput), {
    status: "insufficient",
    reason: "no_result"
  });

  await db.modelFitJob.update({
    where: { id: failedJob.id },
    data: { status: "PENDING", lastError: "retry_scheduled" }
  });
  assert.deepEqual(await readLatestHabitAbilityResearch(db, readInput), { status: "pending" });
});

test("WorkEvidence mutations reopen only the affected B10 revisions and never serve their stale DONE results", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const withoutHabit = await owner(t);
  const firstHabit = await habit(user.id);
  const secondHabit = await habit(user.id);
  const archivedHabit = await habit(user.id);
  await db.habit.update({
    where: { id: archivedHabit.id },
    data: { archivedAt: new Date(asOfMs) }
  });
  const foreignHabit = await habit(other.id);
  await addSeries(user.id, firstHabit.id, 34);
  const [evidenceTarget, deletionTarget] = await db.workEvidence.findMany({
    where: { userId: user.id, modelId: "b10-series" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 2
  });
  assert.ok(evidenceTarget && deletionTarget);
  const session = (await issueSession(user.id, "WECHAT")).token;
  const runResearch = createResearchRunner(runtime);
  const inputPayload = {
    schemaVersion: 1,
    abilityCode: "thinking",
    habitIndicator: "practice_volume"
  } as const;
  const firstThinking = await enqueueHabitAbilityResearch(db, {
    userId: user.id,
    habitId: firstHabit.id,
    abilityCode: "thinking"
  });
  const firstPrediction = await enqueueHabitAbilityResearch(db, {
    userId: user.id,
    habitId: firstHabit.id,
    abilityCode: "prediction"
  });
  const foreignThinking = await enqueueHabitAbilityResearch(db, {
    userId: other.id,
    habitId: foreignHabit.id,
    abilityCode: "thinking"
  });
  assert.ok(firstThinking && firstPrediction && foreignThinking);

  const storedJob = (id: string) => db.modelFitJob.findUniqueOrThrow({ where: { id } });
  const runWorker = async () => {
    // This regression focuses the real Worker on B10; ability jobs are asserted
    // separately by the existing B06 integration suite.
    await db.modelFitJob.updateMany({
      where: {
        userId: { in: [user.id, other.id, withoutHabit.id] },
        jobType: { not: "habit_ability_research" },
        status: { in: ["PENDING", "CLAIMED"] }
      },
      data: { status: "CANCELLED", claimExpiresAt: null, leaseToken: null, notBefore: null }
    });
    const summary = await processModelFitJobs(db, {
      now: new Date(asOfMs),
      batchSize: 50,
      jobConcurrency: 1,
      computeThreads: 1,
      fitTimeoutMs: 30_000,
      runResearch
    });
    assert.equal(summary.failed, 0);
  };
  await runWorker();
  const original = await storedJob(firstThinking.jobId);
  const originalPrediction = await storedJob(firstPrediction.jobId);
  const originalForeign = await storedJob(foreignThinking.jobId);
  for (const job of [original, originalPrediction, originalForeign]) {
    assert.equal(job.status, "DONE", job.lastError ?? "B10 Worker failed");
    assert.equal(job.requestedRevision, 1);
    assert.ok(job.result);
  }
  assert.deepEqual(original.inputPayload, inputPayload);
  assert.ok(original.evidenceRevisionHash);
  const originalHash = original.evidenceRevisionHash;
  const originalRead = await readLatestHabitAbilityResearch(db, {
    userId: user.id,
    habitId: firstHabit.id,
    abilityCode: "thinking"
  });
  assert.ok("inputRevisionHash" in originalRead);
  assert.equal(originalRead.inputRevisionHash, originalHash);

  const action = "我比较了两种不同的工作流程";
  const outcome = "结果发现第二种流程少返工一次";
  const createdEvidence = groundedWorkEvidence(
    [{ domain: "thinking", actionQuote: action, outcomeQuote: outcome }],
    `${action}。${outcome}。`,
    user.id
  );
  assert.equal(createdEvidence.length, 1);
  const changed = await db.$transaction((tx) =>
    saveAssistantWorkEvidence(tx, user.id, "2026-12-01", "b10-revision-test", createdEvidence)
  );
  assert.equal(changed, 1);

  const afterCreate = await storedJob(firstThinking.jobId);
  assert.equal(afterCreate.status, "PENDING");
  assert.equal(afterCreate.requestedRevision, 2);
  assert.equal(afterCreate.result, null);
  assert.equal(afterCreate.inputRevisionText, null);
  assert.equal(afterCreate.evidenceRevisionHash, null);
  assert.deepEqual(afterCreate.inputPayload, inputPayload);
  const secondThinkingJob = await db.modelFitJob.findFirstOrThrow({
    where: {
      userId: user.id,
      subjectId: secondHabit.id,
      jobType: "habit_ability_research",
      inputPayload: { path: ["abilityCode"], equals: "thinking" }
    }
  });
  assert.equal(secondThinkingJob.status, "PENDING");
  assert.equal(secondThinkingJob.requestedRevision, 1);
  assert.deepEqual(secondThinkingJob.inputPayload, inputPayload);
  assert.equal(await db.modelFitJob.count({
    where: { subjectId: archivedHabit.id, jobType: "habit_ability_research" }
  }), 0);
  assert.deepEqual(await storedJob(firstPrediction.jobId), originalPrediction);
  assert.deepEqual(await storedJob(foreignThinking.jobId), originalForeign);
  assert.deepEqual(await readLatestHabitAbilityResearch(db, {
    userId: user.id,
    habitId: firstHabit.id,
    abilityCode: "thinking"
  }), { status: "pending" });

  await runWorker();
  assert.equal((await storedJob(firstThinking.jobId)).status, "DONE");
  assert.equal((await storedJob(secondThinkingJob.id)).status, "DONE");

  const evidencePath = `/api/v1/assistant/evidence?id=${evidenceTarget.id}`;
  const editEvidence = (body: Record<string, unknown>) => correctWorkEvidence(new NextRequest(`http://localhost:3000${evidencePath}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${session}`, "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: 0, ...body })
  }));
  const denied = await editEvidence({ behaviorLevel: 4 });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "INDEPENDENT_EVIDENCE_REVIEW_REQUIRED");
  assert.equal((await storedJob(firstThinking.jobId)).status, "DONE");
  const corrected = await editEvidence({ reviewStatus: "rejected" });
  assert.equal(corrected.status, 200);
  const { evidence: withdrawn } = await corrected.json();
  assert.equal(withdrawn.revision, 1);
  assert.equal(withdrawn.behaviorLevel, evidenceTarget.behaviorLevel);
  const afterCorrection = await storedJob(firstThinking.jobId);
  const secondAfterCorrection = await storedJob(secondThinkingJob.id);
  for (const [job, revision] of [[afterCorrection, 3], [secondAfterCorrection, 2]] as const) {
    assert.equal(job.status, "PENDING");
    assert.equal(job.requestedRevision, revision);
    assert.equal(job.result, null);
    assert.equal(job.evidenceRevisionHash, null);
    assert.deepEqual(job.inputPayload, inputPayload);
    assert.deepEqual(await readLatestHabitAbilityResearch(db, {
      userId: user.id,
      habitId: job.subjectId,
      abilityCode: "thinking"
    }), { status: "pending" });
  }
  assert.deepEqual(await storedJob(firstPrediction.jobId), originalPrediction);
  assert.deepEqual(await storedJob(foreignThinking.jobId), originalForeign);

  await runWorker();
  const correctedDone = await storedJob(firstThinking.jobId);
  assert.equal(correctedDone.status, "DONE", correctedDone.lastError ?? "corrected B10 Worker failed");
  assert.equal(correctedDone.requestedRevision, 3);
  assert.ok(correctedDone.evidenceRevisionHash);
  assert.notEqual(correctedDone.evidenceRevisionHash, originalHash);
  assert.equal(correctedDone.inputRevisionText?.includes(evidenceTarget.id), false);
  const correctedRead = await readLatestHabitAbilityResearch(db, {
    userId: user.id,
    habitId: firstHabit.id,
    abilityCode: "thinking"
  });
  assert.ok("inputRevisionHash" in correctedRead);
  assert.equal(correctedRead.inputRevisionHash, correctedDone.evidenceRevisionHash);

  const removed = await deleteWorkEvidence(new NextRequest(`http://localhost:3000/api/v1/assistant/evidence?id=${deletionTarget.id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${session}` }
  }));
  assert.equal(removed.status, 200);
  const afterDeletion = await storedJob(firstThinking.jobId);
  const secondAfterDeletion = await storedJob(secondThinkingJob.id);
  for (const [job, revision] of [[afterDeletion, 4], [secondAfterDeletion, 3]] as const) {
    assert.equal(job.status, "PENDING");
    assert.equal(job.requestedRevision, revision);
    assert.equal(job.result, null);
    assert.equal(job.evidenceRevisionHash, null);
    assert.deepEqual(job.inputPayload, inputPayload);
  }
  assert.deepEqual(await readLatestHabitAbilityResearch(db, {
    userId: user.id,
    habitId: firstHabit.id,
    abilityCode: "thinking"
  }), { status: "pending" });
  assert.deepEqual(await storedJob(firstPrediction.jobId), originalPrediction);
  assert.deepEqual(await storedJob(foreignThinking.jobId), originalForeign);

  await runWorker();
  const deletionDone = await storedJob(firstThinking.jobId);
  assert.equal(deletionDone.status, "DONE", deletionDone.lastError ?? "deletion B10 Worker failed");
  assert.equal(deletionDone.requestedRevision, 4);
  assert.notEqual(deletionDone.evidenceRevisionHash, correctedDone.evidenceRevisionHash);
  assert.equal(deletionDone.inputRevisionText?.includes(evidenceTarget.id), false);
  assert.equal(deletionDone.inputRevisionText?.includes(deletionTarget.id), false);

  const noHabitAction = "我验证了两种不同的修复路径";
  const noHabitOutcome = "结果发现第二条路径少一次失败";
  const noHabitEvidence = groundedWorkEvidence(
    [{ domain: "thinking", actionQuote: noHabitAction, outcomeQuote: noHabitOutcome }],
    `${noHabitAction}。${noHabitOutcome}。`,
    withoutHabit.id
  );
  assert.equal(await db.$transaction((tx) => saveAssistantWorkEvidence(
    tx, withoutHabit.id, "2026-12-01", "b10-no-habit-test", noHabitEvidence
  )), 1);
  assert.equal(await db.modelFitJob.count({
    where: { userId: withoutHabit.id, jobType: "habit_ability_research" }
  }), 0);
});
