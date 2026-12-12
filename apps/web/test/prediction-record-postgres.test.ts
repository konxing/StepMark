import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { NextRequest } from "next/server";
import { getDb } from "../src/server/db";
import { issueSession } from "../src/server/security";
import { PUT as correctReflection } from "../src/app/api/v1/habits/[id]/reflections/[reflectionId]/route";
import { DELETE as deleteReflection } from "../src/app/api/v1/habits/[id]/reflections/[reflectionId]/route";
import { PUT as correctObservation } from "../src/app/api/v1/observations/[id]/route";
import {
  invalidateHabitPredictionEvidence,
  issueHabitPredictions,
  resolveHabitPredictions,
  type HabitPredictionIssueInput
} from "../src/server/prediction-record-service";

const db = getDb();
const DAY = 86_400_000;
const distribution = [0.1, 0.2, 0.4, 0.2, 0.1];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function ownerWithHabit(t: TestContext) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "prediction fixture", action: "exercise prediction settlement" },
    select: { id: true }
  });
  t.after(async () => { await db.user.delete({ where: { id: user.id } }); });
  return { userId: user.id, habitId: habit.id };
}

function issueInput(
  userId: string,
  habitId: string,
  targetAtMs: number,
  suffix = "default"
): HabitPredictionIssueInput {
  const inputRevisionText = JSON.stringify([{ id: randomUUID(), revision: 0, source: "self_rating" }]);
  return {
    userId,
    habitId,
    predictedAt: new Date(targetAtMs - 1000),
    targetAtMs,
    inputRevision: 1,
    inputRevisionText,
    inputHash: hash(inputRevisionText),
    predictions: [
      {
        predictionRole: "INCUMBENT",
        modelCode: "habit-state-space-v1",
        modelVersion: "2",
        parameterVersion: `sha256:${"1".repeat(64)}`,
        configHash: hash(`config:${suffix}`),
        engineVersion: "ts-reference-v1",
        distribution
      },
      {
        predictionRole: "CANDIDATE",
        modelCode: "habit-state-space-v1",
        modelVersion: "2",
        parameterVersion: `sha256:${"2".repeat(64)}`,
        configHash: hash(`config:${suffix}`),
        engineVersion: "ts-reference-v1",
        distribution
      }
    ]
  };
}

test("prediction issuance is idempotent and rejects a changed distribution under the same key", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const input = issueInput(userId, habitId, Date.parse("2026-12-11T00:00:00Z"));
  assert.equal((await issueHabitPredictions(db, input)).created, 2);
  assert.equal((await issueHabitPredictions(db, input)).created, 0);
  const rows = await db.predictionRecord.findMany({ where: { userId, subjectId: habitId } });
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.predictedAt < row.targetFrom && row.targetFrom <= row.targetThrough);
    assert.equal(row.modelVersion, "2");
    assert.equal(row.engineVersion, "ts-reference-v1");
    assert.equal(row.inputHash, input.inputHash);
    assert.equal(row.inputRevisionText, input.inputRevisionText);
  }

  const changed = {
    ...input,
    predictions: input.predictions.map((prediction) =>
      prediction.predictionRole === "CANDIDATE"
        ? { ...prediction, distribution: [0.2, 0.2, 0.2, 0.2, 0.2] }
        : prediction
    )
  };
  await assert.rejects(issueHabitPredictions(db, changed), /PREDICTION_ISSUANCE_CONFLICT/);
  assert.equal(await db.predictionRecord.count({ where: { userId, subjectId: habitId } }), 2);
  const candidate = await db.predictionRecord.findFirstOrThrow({
    where: { userId, subjectId: habitId, predictionRole: "CANDIDATE" }
  });
  assert.deepEqual(candidate.distribution, distribution);
});

test("concurrent settlement uses the owned completed event and one writer wins", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const other = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => { await db.user.delete({ where: { id: other.id } }); });
  const otherHabit = await db.habit.create({
    data: { userId: other.id, title: "private outcome", action: "must not settle a foreign prediction" }
  });
  const targetAtMs = Date.parse("2026-12-11T00:00:00Z");
  const event = await db.habitEvent.create({
    data: {
      habitId,
      opportunityKey: "daily:2026-12-11",
      occurredAt: new Date(targetAtMs + 3600_000),
      createdAt: new Date(targetAtMs + 3600_000),
      eligible: true,
      completed: true,
      source: "test"
    }
  });
  const owned = await db.habitReflection.create({
    data: { habitId, eventId: event.id, initiationLevel: 2, revision: 2, aiConsent: false,
      createdAt: new Date(targetAtMs + 3600_000) }
  });
  await db.habitReflection.create({
    data: {
      habitId: otherHabit.id,
      initiationLevel: 4,
      observedAt: new Date(targetAtMs + 7200_000),
      createdAt: new Date(targetAtMs + 7200_000),
      timePrecision: "exact",
      aiConsent: false
    }
  });
  const input = issueInput(userId, habitId, targetAtMs, "concurrent");
  const issued = await issueHabitPredictions(db, input);
  assert.equal(issued.created, 2);
  const fixtureWhere = {
    userId,
    subjectId: habitId,
    targetFrom: new Date(targetAtMs),
    issuanceKey: { in: issued.issuanceKeys }
  };
  assert.equal(await db.predictionRecord.count({ where: { ...fixtureWhere, status: "PENDING" } }), 2);
  // The serial integration suite may retain other owners' pending predictions.
  // Every successful global settlement must still account for exactly one row.
  const scoredBefore = await db.predictionRecord.count({ where: { status: "SCORED" } });
  const now = new Date(targetAtMs + DAY + 3600_000);
  const results = await Promise.all([
    resolveHabitPredictions(db, { now, limit: 10 }),
    resolveHabitPredictions(db, { now, limit: 10 })
  ]);
  const scoredAfter = await db.predictionRecord.count({ where: { status: "SCORED" } });
  assert.equal(results.reduce((sum, result) => sum + result.scored, 0), scoredAfter - scoredBefore);
  const rows = await db.predictionRecord.findMany({ where: fixtureWhere });
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.status === "SCORED"));
  assert.ok(rows.every((row) => row.outcomeEvidenceId === owned.id));
  assert.ok(rows.every((row) => row.outcomeEvidenceRevision === 2));
  assert.ok(rows.every((row) => row.realizedLevel === 2));
  assert.ok(rows.every((row) => row.resolvedAt?.getTime() === now.getTime()));
});

test("standalone late labels settle inside grace and absent outcomes become terminal", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const targetAtMs = Date.parse("2026-12-11T00:00:00Z");
  const lateIssued = await issueHabitPredictions(db, issueInput(userId, habitId, targetAtMs, "late"));
  assert.equal(lateIssued.created, 2);
  const lateWhere = {
    userId,
    subjectId: habitId,
    targetFrom: new Date(targetAtMs),
    issuanceKey: { in: lateIssued.issuanceKeys }
  };
  const readLateRows = () => db.predictionRecord.findMany({
    where: lateWhere,
    orderBy: { issuanceKey: "asc" }
  });
  await resolveHabitPredictions(db, { now: new Date(targetAtMs + DAY) });
  const earlyRows = await readLateRows();
  assert.equal(earlyRows.length, 2);
  assert.ok(earlyRows.every((row) => row.status === "PENDING" && row.resolvedAt === null));

  const reflection = await db.habitReflection.create({
    data: {
      habitId,
      initiationLevel: 3,
      observedAt: new Date(targetAtMs + 3600_000),
      createdAt: new Date(targetAtMs + DAY + 3600_000),
      timePrecision: "day",
      aiConsent: false
    }
  });
  const lateAt = new Date(targetAtMs + DAY + 3600_000);
  await resolveHabitPredictions(db, { now: lateAt });
  const lateRows = await readLateRows();
  assert.equal(lateRows.length, 2);
  assert.ok(lateRows.every((row) => row.status === "SCORED"));
  assert.ok(lateRows.every((row) => row.outcomeEvidenceId === reflection.id));
  assert.ok(lateRows.every((row) => row.outcomeEvidenceRevision === reflection.revision));
  assert.ok(lateRows.every((row) => row.realizedLevel === 3));
  assert.ok(lateRows.every((row) => row.resolvedAt?.getTime() === lateAt.getTime()));

  const missingTarget = targetAtMs + 5 * DAY;
  const missingIssued = await issueHabitPredictions(db, issueInput(userId, habitId, missingTarget, "missing"));
  assert.equal(missingIssued.created, 2);
  const missingWhere = {
    userId,
    subjectId: habitId,
    targetFrom: new Date(missingTarget),
    issuanceKey: { in: missingIssued.issuanceKeys }
  };
  const readMissingRows = () => db.predictionRecord.findMany({
    where: missingWhere,
    orderBy: { issuanceKey: "asc" }
  });
  await resolveHabitPredictions(db, { now: new Date(missingTarget + DAY) });
  const waitingRows = await readMissingRows();
  assert.equal(waitingRows.length, 2);
  assert.ok(waitingRows.every((row) => row.status === "PENDING" && row.resolvedAt === null));
  const closedAt = new Date(missingTarget + 3 * DAY);
  await resolveHabitPredictions(db, { now: closedAt });
  const missingRows = await readMissingRows();
  assert.equal(missingRows.length, 2);
  assert.ok(missingRows.every((row) => row.status === "MISSING"));
  assert.ok(missingRows.every((row) => row.statusReason === "outcome_missing_after_grace"));
  assert.ok(missingRows.every((row) => row.resolvedAt?.getTime() === closedAt.getTime()));

  await resolveHabitPredictions(db, { now: new Date(missingTarget + 4 * DAY) });
  assert.deepEqual(await readMissingRows(), missingRows);
  assert.deepEqual(await readLateRows(), lateRows);
});

test("evidence corrections invalidate evaluations without rewriting their original distributions", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const targetAtMs = Date.parse("2026-12-11T00:00:00Z");
  const reflection = await db.habitReflection.create({
    data: {
      habitId,
      initiationLevel: 2,
      observedAt: new Date(targetAtMs + 3600_000),
      createdAt: new Date(targetAtMs + 3600_000),
      timePrecision: "exact",
      aiConsent: false
    }
  });
  await issueHabitPredictions(db, issueInput(userId, habitId, targetAtMs, "invalidated"));
  await resolveHabitPredictions(db, { now: new Date(targetAtMs + DAY + 3600_000) });
  const before = await db.predictionRecord.findMany({ where: { userId, subjectId: habitId } });
  assert.ok(before.every((row) => row.status === "SCORED"));

  const invalidated = await invalidateHabitPredictionEvidence(db, {
    userId,
    habitId,
    evidenceId: reflection.id,
    previousAtMs: targetAtMs + 3600_000,
    nextAtMs: targetAtMs + 2 * DAY,
    reason: "evidence_corrected",
    now: new Date(targetAtMs + 2 * DAY)
  });
  assert.equal(invalidated.count, 2);
  const after = await db.predictionRecord.findMany({ where: { userId, subjectId: habitId } });
  assert.ok(after.every((row) => row.status === "INVALIDATED"));
  assert.ok(after.every((row) => row.statusReason === "evidence_corrected"));
  assert.deepEqual(after.map((row) => row.distribution), before.map((row) => row.distribution));
  assert.deepEqual(after.map((row) => row.ordinalLogLoss), before.map((row) => row.ordinalLogLoss));
});

test("issuance rejects an input hash that does not match the exact revision manifest", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const input = issueInput(userId, habitId, Date.parse("2026-12-11T00:00:00Z"), "tampered");
  await assert.rejects(
    issueHabitPredictions(db, { ...input, inputHash: "0".repeat(64) }),
    /INPUT_HASH_MISMATCH/
  );
  assert.equal(await db.predictionRecord.count({ where: { userId, subjectId: habitId } }), 0);
});

test("reflection correction and deletion routes invalidate affected predictions", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const targetAtMs = Date.parse("2026-12-11T00:00:00Z");
  const reflection = await db.habitReflection.create({
    data: {
      habitId,
      initiationLevel: 2,
      observedAt: new Date(targetAtMs + 3600_000),
      createdAt: new Date(targetAtMs + 3600_000),
      timePrecision: "exact",
      aiConsent: false
    }
  });
  await issueHabitPredictions(db, issueInput(userId, habitId, targetAtMs, "route-correction"));
  await resolveHabitPredictions(db, { now: new Date(targetAtMs + DAY + 3600_000) });
  const token = (await issueSession(userId, "WECHAT")).token;
  const path = `/api/v1/habits/${habitId}/reflections/${reflection.id}`;
  const context = { params: Promise.resolve({ id: habitId, reflectionId: reflection.id }) };
  const corrected = await correctReflection(new NextRequest(`http://localhost:3000${path}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: 0, initiationLevel: 4 })
  }), context);
  assert.equal(corrected.status, 200);
  const invalidated = await db.predictionRecord.findMany({ where: { userId, subjectId: habitId } });
  assert.ok(invalidated.every((row) => row.status === "INVALIDATED"));
  assert.ok(invalidated.every((row) => row.statusReason === "evidence_corrected"));

  const afterCorrection = issueInput(userId, habitId, targetAtMs, "route-deletion");
  afterCorrection.inputRevisionText = JSON.stringify([{
    id: reflection.id,
    revision: 1,
    source: "self_rating",
    atMs: targetAtMs + 3600_000
  }]);
  afterCorrection.inputHash = hash(afterCorrection.inputRevisionText);
  await issueHabitPredictions(db, afterCorrection);
  const deleted = await deleteReflection(new NextRequest(`http://localhost:3000${path}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` }
  }), context);
  assert.equal(deleted.status, 200);
  const latest = await db.predictionRecord.findMany({
    where: { userId, subjectId: habitId, inputHash: afterCorrection.inputHash }
  });
  assert.equal(latest.length, 2);
  assert.ok(latest.every((row) => row.status === "INVALIDATED"));
  assert.ok(latest.every((row) => row.statusReason === "evidence_deleted"));
});

test("event corrections invalidate the target day's predictions in the same transaction", async (t) => {
  const { userId, habitId } = await ownerWithHabit(t);
  const targetAtMs = Date.parse("2026-12-11T00:00:00Z");
  const event = await db.habitEvent.create({
    data: {
      habitId,
      opportunityKey: "daily:2026-12-11",
      occurredAt: new Date(targetAtMs + 3600_000),
      createdAt: new Date(targetAtMs + 3600_000),
      eligible: true,
      completed: true,
      source: "test"
    }
  });
  await db.habitReflection.create({
    data: { habitId, eventId: event.id, initiationLevel: 2, aiConsent: false,
      createdAt: new Date(targetAtMs + 3600_000) }
  });
  await issueHabitPredictions(db, issueInput(userId, habitId, targetAtMs, "event-correction"));
  await resolveHabitPredictions(db, { now: new Date(targetAtMs + DAY + 3600_000) });
  const token = (await issueSession(userId, "WECHAT")).token;
  const response = await correctObservation(new NextRequest(
    `http://localhost:3000/api/v1/observations/${event.id}`,
    {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: 0,
        eligible: true,
        completed: true,
        contextTag: "corrected context"
      })
    }
  ), { params: Promise.resolve({ id: event.id }) });
  assert.equal(response.status, 200);
  const rows = await db.predictionRecord.findMany({ where: { userId, subjectId: habitId } });
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.status === "INVALIDATED"));
  assert.ok(rows.every((row) => row.statusReason === "evidence_corrected"));
});
