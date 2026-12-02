import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { getDb } from "../src/server/db";
import { issueSession } from "../src/server/security";
import {
  PUT as correctReflection,
  DELETE as deleteReflection
} from "../src/app/api/v1/habits/[id]/reflections/[reflectionId]/route";
import { PATCH as correctWorkEvidence } from "../src/app/api/v1/assistant/evidence/route";
import { POST as createObservation } from "../src/app/api/v1/observations/route";

const db = getDb();
const request = (path: string, method: string, token: string, body: unknown) =>
  new NextRequest("http://localhost:3000" + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(body)
  });

test("reflection corrections are versioned, owner-scoped and audited", async () => {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  const other = await db.user.create({ data: {}, select: { id: true } });
  try {
    const habit = await db.habit.create({
      data: { userId: owner.id, title: "Versioned reflection", action: "Read" },
      select: { id: true }
    });
    const reflection = await db.habitReflection.create({
      data: { habitId: habit.id, note: "old", initiationLevel: 3, revision: 0 },
      select: { id: true }
    });
    const ownerToken = (await issueSession(owner.id, "WECHAT")).token;
    const otherToken = (await issueSession(other.id, "WECHAT")).token;
    const context = { params: Promise.resolve({ id: habit.id, reflectionId: reflection.id }) };
    const path = `/api/v1/habits/${habit.id}/reflections/${reflection.id}`;

    const foreign = await correctReflection(
      request(path, "PUT", otherToken, {
        expectedRevision: 0,
        note: "stolen"
      }),
      context
    );
    assert.equal(foreign.status, 404);

    const corrected = await correctReflection(
      request(path, "PUT", ownerToken, {
        expectedRevision: 0,
        note: "new",
        executionLevel: 2,
        timePrecision: "day"
      }),
      context
    );
    assert.equal(corrected.status, 200);
    const row = await db.habitReflection.findUniqueOrThrow({ where: { id: reflection.id } });
    assert.equal(row.note, "new");
    assert.equal(row.executionLevel, 2);
    assert.equal(row.revision, 1);
    const audit = await db.auditLog.findFirst({
      where: { userId: owner.id, action: "habit_reflection.correct", subject: reflection.id }
    });
    assert.ok(audit);

    const stale = await correctReflection(
      request(path, "PUT", ownerToken, {
        expectedRevision: 0,
        note: "stale"
      }),
      context
    );
    assert.equal(stale.status, 409);

    const researchJobs = await db.modelFitJob.findMany({
      where: {
        userId: owner.id,
        subjectId: habit.id,
        jobType: { in: ["dual_habit_research", "prediction_fusion", "habit_ability_research"] }
      }
    });
    assert.equal(researchJobs.length, 6, "correction must enqueue B02/B04 and four B10 abilities");
    assert.ok(researchJobs.every((job) => job.status === "PENDING" && job.requestedRevision === 1));
    assert.ok(researchJobs.every((job) => !JSON.stringify(job.inputPayload).includes("new")));
    const removed = await deleteReflection(request(path, "DELETE", ownerToken, {}), context);
    assert.equal(removed.status, 200);
    const reopened = await db.modelFitJob.findMany({
      where: { userId: owner.id, id: { in: researchJobs.map((job) => job.id) } }
    });
    assert.ok(reopened.every((job) => job.status === "PENDING" && job.requestedRevision === 2));
    assert.equal(await db.modelFitJob.count({ where: { userId: other.id } }), 0);
  } finally {
    await db.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
  }
});

test("new habit evidence enqueues mergeable B02/B04/B10 jobs without duplicating replay", async () => {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  try {
    const habit = await db.habit.create({
      data: { userId: owner.id, title: "Research triggers", action: "Read" },
      select: { id: true }
    });
    const token = (await issueSession(owner.id, "WECHAT")).token;
    const input = {
      habitId: habit.id,
      opportunityKey: `research:${randomUUID()}`,
      eligible: true,
      completed: true,
      occurredAt: new Date().toISOString()
    };
    const created = await createObservation(request("/api/v1/observations", "POST", token, input));
    assert.equal(created.status, 201);
    const jobs = await db.modelFitJob.findMany({ where: { userId: owner.id } });
    assert.equal(jobs.length, 6);
    assert.equal(jobs.filter((job) => job.jobType === "habit_ability_research").length, 4);
    assert.ok(jobs.every((job) => job.status === "PENDING" && job.requestedRevision === 1));
    const replay = await createObservation(request("/api/v1/observations", "POST", token, input));
    assert.equal(replay.status, 200);
    assert.equal(await db.modelFitJob.count({ where: { userId: owner.id } }), 6);
  } finally {
    await db.user.delete({ where: { id: owner.id } });
  }
});

test("work evidence corrections preserve revision and audit history", async () => {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  try {
    const evidence = await db.workEvidence.create({
      data: {
        userId: owner.id,
        domain: "thinking",
        stage: 1,
        actionQuote: "我独立比较了两个假设",
        digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
        reportDay: "2026-11-28",
        modelId: "test",
        rubric: "core-v1",
        abilityCode: "thinking",
        behaviorLevel: 2,
        assistanceLevel: "independent",
        independentContribution: true,
        reviewStatus: "user_confirmed"
      }
    });
    const token = (await issueSession(owner.id, "WECHAT")).token;
    const path = `/api/v1/assistant/evidence?id=${evidence.id}`;
    const escalation = await correctWorkEvidence(
      request(path, "PATCH", token, {
        expectedRevision: 0,
        behaviorLevel: 3,
        reviewStatus: "system_verified"
      })
    );
    assert.equal(escalation.status, 400);
    const response = await correctWorkEvidence(
      request(path, "PATCH", token, {
        expectedRevision: 0,
        behaviorLevel: 3,
        reviewStatus: "provisional"
      })
    );
    assert.equal(response.status, 200);
    const row = await db.workEvidence.findUniqueOrThrow({ where: { id: evidence.id } });
    assert.equal(row.behaviorLevel, 3);
    assert.equal(row.revision, 1);
    const audit = await db.auditLog.findFirst({
      where: { userId: owner.id, action: "work_evidence.correct", subject: evidence.id }
    });
    assert.ok(audit);
  } finally {
    await db.user.delete({ where: { id: owner.id } });
  }
});
