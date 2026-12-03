import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import {
  GET as readIntervention,
  POST as submitIntervention,
  PUT as writeIntervention
} from "../src/app/api/v1/quant/habits/[id]/intervention/route";
import { getDb } from "../src/server/db";
import { canonicalJsonText, sha256Text } from "../src/server/evidence-trace";
import { readPinnedResearchAdapter } from "../src/server/native/research-runtime";
import {
  readInterventionRuleAiProjection,
  readInterventionRuleProjection
} from "../src/server/research/intervention-rule-result";
import {
  commitInterventionRuleJob,
  runInterventionRuleJob
} from "../src/server/research/intervention-rule-worker";
import { parseInterventionRuleJob } from "../src/server/research/intervention-rule-input";
import { processModelFitJobs } from "../src/server/model-fit-queue";
import { createResearchRunner } from "../src/server/research/research-runner";
import { issueSession } from "../src/server/security";

const isolated = new URL(process.env.DATABASE_URL ?? "");
assert.equal(isolated.hostname, "127.0.0.1");
assert.equal(isolated.pathname, "/postgres");
assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
assert.ok(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT);
assert.ok(process.env.RESEARCH_NATIVE_BINARY);
assert.match(process.env.RESEARCH_NATIVE_SHA256 ?? "", /^[a-f0-9]{64}$/u);
process.env.WORKER_ENABLED = "true";

const db = getDb();
const runtime = {
  native: readPinnedResearchAdapter(),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
after(() => db.$disconnect());

async function owner(t: TestContext, authorized = true) {
  const { id } = await db.user.create({
    data: authorized
      ? {
          personalModelAiConsentAt: new Date(Date.now() - 10_000),
          personalModelAiConsentVersion: "v1"
        }
      : {},
    select: { id: true }
  });
  t.after(() => db.user.deleteMany({ where: { id } }));
  const { token } = await issueSession(id, "WECHAT");
  return { id, token };
}

async function call(
  method: "GET" | "POST" | "PUT",
  token: string,
  habitId: string,
  body?: unknown,
  expected = 200
) {
  const path = `/api/v1/quant/habits/${habitId}/intervention`;
  const request = new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const context = { params: Promise.resolve({ id: habitId }) };
  const response =
    method === "GET"
      ? await readIntervention(request, context)
      : method === "POST"
        ? await submitIntervention(request, context)
        : await writeIntervention(request, context);
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

function digest() {
  return randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
}

async function seedStudy(
  t: TestContext,
  user: { id: string; token: string },
  options: {
    goalStatus?: "PENDING" | "ACTIVE" | "PAUSED" | "CANCELLED";
    goal?: boolean;
    evidence?: boolean;
  } = {}
) {
  const habit = await db.habit.create({
    data: { userId: user.id, title: "B09 synthetic habit", action: "optional small next step" },
    select: { id: true }
  });
  const withGoal = options.goal !== false;
  const goal = withGoal
    ? await db.goal.create({
        data: {
          userId: user.id,
          title: "B09 approved synthetic goal",
          goalType: "habit",
          status: options.goalStatus ?? "ACTIVE",
          progressMode: "quantity",
          quantityTotal: 1,
          quantityUnit: "session"
        },
        select: { id: true, revision: true, status: true, createdAt: true }
      })
    : null;
  if (goal) {
    await db.goalLink.create({
      data: { goalId: goal.id, targetType: "habit", targetId: habit.id, role: "supports" }
    });
  }
  const controlRequest = {
    operation: "control",
    consentToResearch: true,
    requestId: randomUUID(),
    goalId: goal?.id ?? null,
    expectedGoalRevision: goal?.revision ?? null,
    control: {
      phase: "active",
      strategyWhitelist: [
        "task_decomposition",
        "difficulty_adjustment",
        "cue",
        "feedback",
        "rest",
        "replanning"
      ],
      burdenPreference: "medium",
      maxBurden: 40,
      sensitiveConsent: false,
      refusedCandidateIds: []
    }
  };
  const controlResponse = await call("PUT", user.token, habit.id, controlRequest, 200);
  const controlEvidenceId = controlResponse.body.controlEvidenceId as string;

  let obstacleEvidenceId: string | null = null;
  if (options.evidence !== false) {
    const obstacle = await db.workEvidence.create({
      data: {
        userId: user.id,
        domain: "habit_intervention",
        stage: 1,
        actionQuote: "private synthetic task-size report",
        outcomeQuote: null,
        digest: digest(),
        reportDay: new Date().toISOString().slice(0, 10),
        modelId: "intervention-rule-v1",
        rubric: "obstacle-v1",
        observedOn: new Date(),
        assistanceLevel: "unknown",
        independentContribution: false,
        reviewStatus: "user_confirmed",
        timePrecision: "exact",
        context: {
          format: "intervention-rule-obstacle-v1",
          habitId: habit.id,
          goalId: goal?.id ?? null,
          kind: "task_size",
          severity: 0.8,
          dataOrigin: "synthetic"
        }
      },
      select: { id: true, revision: true }
    });
    obstacleEvidenceId = obstacle.id;
    await db.habitComBHypothesis.create({
      data: {
        userId: user.id,
        habitId: habit.id,
        dimension: "capability",
        state: "hinders",
        source: "self_report",
        evidenceRef: obstacle.id,
        observedAt: new Date()
      }
    });
  }

  return {
    habitId: habit.id,
    goal,
    controlEvidenceId,
    obstacleEvidenceId,
    decideRequest: {
      stage: "decide",
      consentToResearch: true,
      requestId: randomUUID(),
      goalId: goal?.id ?? null,
      expectedGoalRevision: goal?.revision ?? null,
      controlEvidenceId,
      decisionWindowDays: 1
    }
  };
}

async function claim(jobId: string) {
  const row = await db.modelFitJob.findUniqueOrThrow({ where: { id: jobId } });
  const leaseToken = randomUUID();
  const claimed = await db.modelFitJob.updateMany({
    where: { id: jobId, status: "PENDING", requestedRevision: row.requestedRevision },
    data: {
      status: "CLAIMED",
      leaseToken,
      attempts: 1,
      claimExpiresAt: new Date(Date.now() + 60_000)
    }
  });
  assert.equal(claimed.count, 1);
  return {
    row,
    fence: { jobId, leaseToken, attempt: 1, requestedRevision: row.requestedRevision }
  };
}

async function processClaimed(jobId: string) {
  const processed = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    runResearch: createResearchRunner(runtime)
  });
  assert.equal(processed.completed, 1, JSON.stringify(processed));
  return db.modelFitJob.findUniqueOrThrow({ where: { id: jobId } });
}

async function projection(token: string, habitId: string) {
  const response = await call("GET", token, habitId);
  for (const privateField of [
    "private synthetic",
    "inputPayload",
    "requestText",
    "responseText",
    "actionQuote",
    "ownerKey"
  ])
    assert.equal(response.text.includes(privateField), false);
  return response.body.research;
}

async function externalMutationCount(userId: string, habitId: string, goalId: string) {
  const [goal, events, actions, plans, reflections] = await Promise.all([
    db.goal.findUniqueOrThrow({ where: { id: goalId }, select: { revision: true, status: true } }),
    db.habitEvent.count({ where: { habitId } }),
    db.assistantAction.count({ where: { userId } }),
    db.goalPlanRevision.count({ where: { goalId } }),
    db.habitReflection.count({ where: { habitId } })
  ]);
  return { goal, events, actions, plans, reflections };
}

test(
  "B09 runs real decide, freezes independent outcome score, and never executes an external action",
  { timeout: 90_000 },
  async (t) => {
    const user = await owner(t);
    const study = await seedStudy(t, user);
    const goalId = study.goal!.id;
    const empty = await projection(user.token, study.habitId);
    assert.equal(empty.status, "UNAVAILABLE");
    assert.deepEqual(empty.reasonCodes, ["INTERVENTION_DECISION_UNAVAILABLE"]);
    assert.equal(empty.score.status, "UNAVAILABLE");

    const admitted = await call("POST", user.token, study.habitId, study.decideRequest, 202);
    assert.equal(admitted.body.status, "PENDING");
    assert.equal(admitted.body.stage, "decide");
    assert.equal(admitted.body.adoptionAllowed, false);
    const queued = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.body.jobId } });
    assert.equal(queued.jobType, "intervention_rule");
    assert.equal(queued.subjectType, "habit");
    assert.equal(queued.modelCode, "intervention-rule-v1");
    assert.equal((queued.inputPayload as any).stage, "decide");
    const before = await externalMutationCount(user.id, study.habitId, goalId);

    const decidedJob = await processClaimed(queued.id);
    assert.equal(decidedJob.status, "DONE", decidedJob.lastError ?? undefined);
    assert.equal(decidedJob.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
    const batch = decidedJob.result as any;
    assert.equal(batch.adoptionAllowed, false);
    assert.equal(batch.executions.length, 1);
    const decided = batch.executions[0];
    assert.equal(decided.result.stage, "decide");
    assert.equal(decided.result.status, "OK");
    assert.equal(decided.result.output.decision, "recommend");
    assert.equal(decided.result.output.selectedCandidateId, "task_decomposition");
    assert.equal(decided.result.output.selectionBasis, "rule_only");
    assert.equal(decided.result.output.decisionIdentity.expectedProgress, null);
    assert.equal(decided.result.output.decisionIdentity.expectedUtility, null);
    const decideInput = JSON.parse(decided.trace.requestText).payload.input;
    assert.equal(decideInput.ownerKey, user.id);
    assert.equal(decideInput.goal.goalRef, goalId);
    assert.equal(decideInput.goal.approved, true);
    assert.equal(decideInput.goal.revoked, false);
    assert.equal(decideInput.state.phase, "active");
    assert.equal(decideInput.obstacles[0].evidenceRefs[0], study.obstacleEvidenceId);
    assert.deepEqual(decideInput.history, []);
    assert.deepEqual(await externalMutationCount(user.id, study.habitId, goalId), before);

    const current = await projection(user.token, study.habitId);
    assert.equal(current.status, "OK");
    assert.equal(current.causalClaim, false);
    assert.equal(current.researchStatus, "RESEARCH");
    assert.ok(
      Array.isArray(current.limitations) &&
        current.limitations.some((entry: string) => entry.includes("因果"))
    );
    assert.equal(current.externalActionsExecuted, false);
    assert.equal(current.decision.selectedCandidateId, "task_decomposition");
    assert.equal(current.decision.available, true);
    assert.ok(current.decision.suggestion.includes("愿意"));
    assert.equal(current.score.status, "UNAVAILABLE");
    assert.ok(current.score.reasonCodes.includes("INTERVENTION_OUTCOME_WINDOW_OPEN"));
    const ai = await readInterventionRuleAiProjection(db, user.id, study.habitId);
    assert.equal(ai.status, "OK");
    assert.equal(ai.causalClaim, false);
    assert.equal(ai.researchStatus, "RESEARCH");
    assert.deepEqual(ai.limitations, current.limitations);
    assert.equal(ai.decision.selectedCandidateId, "task_decomposition");
    assert.equal("inputPayload" in ai, false);

    const feedbackAt = Math.max(Date.now() + 2_000, current.decision.windowStartMs + 2_000);
    t.mock.timers.enable({ apis: ["Date"], now: feedbackAt });
    const progress = await call("PUT", user.token, study.habitId, {
      operation: "feedback",
      consentToResearch: true,
      requestId: randomUUID(),
      decisionJobId: decidedJob.id,
      expectedDecisionRevision: decidedJob.requestedRevision,
      kind: "progress",
      value: 0.5,
      quote: "private synthetic owner progress report"
    });
    const refusal = await call("PUT", user.token, study.habitId, {
      operation: "feedback",
      consentToResearch: true,
      requestId: randomUUID(),
      decisionJobId: decidedJob.id,
      expectedDecisionRevision: decidedJob.requestedRevision,
      kind: "refusal",
      quote: "private synthetic owner refusal"
    });
    const progressRow = await db.workEvidence.findUniqueOrThrow({
      where: { id: progress.body.feedbackId }
    });
    const refusalRow = await db.workEvidence.findUniqueOrThrow({
      where: { id: refusal.body.feedbackId }
    });
    assert.equal((progressRow.context as any).closed, false);
    assert.equal((progressRow.context as any).independent, true);
    assert.equal((progressRow.context as any).availableAtMs, feedbackAt);
    assert.equal((refusalRow.context as any).refusal, true);
    const afterRefusal = await projection(user.token, study.habitId);
    assert.equal(afterRefusal.decision.available, false);
    assert.deepEqual(afterRefusal.decision.availabilityReasons, ["USER_REFUSED_CANDIDATE"]);
    assert.equal(afterRefusal.decision.suggestion, null);

    t.mock.timers.setTime(current.decision.windowEndMs + 1_000);
    const laterToken = (await issueSession(user.id, "WECHAT")).token;
    const scoreRequest = {
      stage: "score",
      consentToResearch: true,
      requestId: randomUUID(),
      decisionJobId: decidedJob.id,
      expectedDecisionRevision: decidedJob.requestedRevision,
      feedback: [
        { evidenceId: progressRow.id, expectedRevision: 0 },
        { evidenceId: refusalRow.id, expectedRevision: 0 }
      ]
    };
    const scoreAdmission = await call("POST", laterToken, study.habitId, scoreRequest, 202);
    assert.notEqual(scoreAdmission.body.jobId, decidedJob.id);
    const closedRows = await db.workEvidence.findMany({
      where: { id: { in: [progressRow.id, refusalRow.id] } }
    });
    assert.ok(
      closedRows.every((row) => row.revision === 1 && (row.context as any).closed === true)
    );
    assert.ok(
      closedRows.every(
        (row) =>
          (row.context as any).workflowId === (queued.inputPayload as any).workflowId &&
          (row.context as any).workflowRevision === queued.requestedRevision
      )
    );
    const scoreJobQueued = await db.modelFitJob.findUniqueOrThrow({
      where: { id: scoreAdmission.body.jobId }
    });
    assert.equal(
      (scoreJobQueued.inputPayload as any).workflowId,
      (queued.inputPayload as any).workflowId
    );
    assert.equal((scoreJobQueued.inputPayload as any).workflowRevision, queued.requestedRevision);

    const frozenResult = canonicalJsonText(decidedJob.result);
    const frozenResponseHash = decidedJob.responseHash;
    const scoreJob = await processClaimed(scoreJobQueued.id);
    assert.equal(scoreJob.status, "DONE", scoreJob.lastError ?? undefined);
    const scored = (scoreJob.result as any).executions[0];
    assert.equal(scored.result.stage, "score");
    assert.equal(scored.result.status, "OK");
    assert.equal(scored.result.output.feedbackCount, 1);
    assert.equal(scored.result.output.refusals, 1);
    assert.equal(scored.result.output.causalClaim, false);
    const scoreInput = JSON.parse(scoreJob.requestText!).payload.input;
    assert.deepEqual(scoreInput.decision, decided.result.output.decisionIdentity);
    assert.ok(
      scoreInput.feedback.every((row: any) => row.closed === true && row.independent === true)
    );
    assert.equal(scoreInput.feedback.length, 2);
    const decidedAfterScore = await db.modelFitJob.findUniqueOrThrow({
      where: { id: decidedJob.id }
    });
    assert.equal(canonicalJsonText(decidedAfterScore.result), frozenResult);
    assert.equal(decidedAfterScore.responseHash, frozenResponseHash);

    const withScore = await projection(laterToken, study.habitId);
    assert.equal(withScore.status, "OK");
    assert.equal(withScore.decision.available, false);
    assert.deepEqual(withScore.decision.availabilityReasons, ["INTERVENTION_WINDOW_CLOSED"]);
    assert.equal(withScore.score.status, "OK");
    assert.equal(withScore.score.metrics.feedbackCount, 1);
    assert.equal(withScore.score.metrics.refusals, 1);
    assert.equal(withScore.score.metrics.causalClaim, false);
    const aiScored = await readInterventionRuleAiProjection(db, user.id, study.habitId);
    assert.equal(aiScored.score.metrics.causalClaim, false);
    assert.equal(aiScored.text.includes("private synthetic"), false);
    assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 0);
    assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
    assert.equal(await db.abilityEstimate.count({ where: { userId: user.id } }), 0);

    const secondRequest = { ...study.decideRequest, requestId: randomUUID() };
    const secondAdmission = await call("POST", laterToken, study.habitId, secondRequest, 202);
    const secondJob = await processClaimed(secondAdmission.body.jobId);
    const secondInput = JSON.parse((secondJob.result as any).executions[0].trace.requestText)
      .payload.input;
    assert.equal(secondInput.history.length, 1);
    assert.equal(secondInput.history[0].feedbackId, progressRow.id);
    assert.equal(secondInput.history[0].value, 0.5);
    assert.notEqual(
      (secondJob.result as any).executions[0].result.output.decisionIdentity.expectedProgress,
      null
    );
    const frozenAi = await readInterventionRuleAiProjection(
      db,
      user.id,
      study.habitId,
      decidedJob.id
    );
    assert.equal(frozenAi.jobId, decidedJob.id);
    assert.equal(frozenAi.decision.selectedCandidateId, "task_decomposition");
    assert.equal(frozenAi.score.metrics.feedbackCount, 1);
    assert.deepEqual(await externalMutationCount(user.id, study.habitId, goalId), before);

    await db.workEvidence.update({
      where: { id: progressRow.id },
      data: { reviewStatus: "withdrawn", revision: { increment: 1 } }
    });
    const corrected = await readInterventionRuleProjection(
      db,
      user.id,
      study.habitId,
      decidedJob.id
    );
    assert.equal(corrected.status, "UNAVAILABLE");
    assert.equal(corrected.score.status, "UNAVAILABLE");
    assert.equal(corrected.score.metrics, null);
    assert.ok(corrected.reasonCodes.includes("INTERVENTION_OUTCOME_STALE"));
    await db.workEvidence.delete({ where: { id: progressRow.id } });
    const deleted = await readInterventionRuleProjection(db, user.id, study.habitId, decidedJob.id);
    assert.equal(deleted.status, "UNAVAILABLE");
    assert.equal(deleted.score.metrics, null);
  }
);

test("B09 returns native no_action for a paused approved goal without changing the plan", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user, { goalStatus: "PAUSED" });
  const before = await externalMutationCount(user.id, study.habitId, study.goal!.id);
  const admitted = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const job = await processClaimed(admitted.body.jobId);
  const result = (job.result as any).executions[0].result;
  assert.equal(result.stage, "decide");
  assert.equal(result.status, "OK");
  assert.equal(result.output.decision, "no_action");
  assert.equal(result.output.reasonCode, "USER_PAUSED");
  const ownerView = await projection(user.token, study.habitId);
  assert.equal(ownerView.status, "OK");
  assert.equal(ownerView.decision.decision, "no_action");
  assert.equal(ownerView.decision.selectedCandidateId, null);
  assert.equal(ownerView.decision.suggestion, null);
  assert.equal(ownerView.score.status, "UNAVAILABLE");
  assert.ok(ownerView.score.reasonCodes.includes("NO_ACTION_NOT_SCORABLE"));
  assert.deepEqual(await externalMutationCount(user.id, study.habitId, study.goal!.id), before);
});

test("B09 rejects missing authorization and foreign owners without enqueueing or disclosing a result", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const study = await seedStudy(t, user);
  const foreign = await call("POST", other.token, study.habitId, study.decideRequest, 404);
  assert.equal(foreign.body.error.code, "NOT_FOUND");
  assert.equal(
    (await call("GET", other.token, study.habitId, undefined, 404)).body.error.code,
    "NOT_FOUND"
  );
  assert.equal(await db.modelFitJob.count({ where: { userId: other.id } }), 0);
  assert.equal(
    (
      await call(
        "POST",
        user.token,
        study.habitId,
        {
          ...study.decideRequest,
          consentToResearch: false
        },
        400
      )
    ).body.error.code,
    "INVALID_INPUT"
  );

  const missing = await owner(t);
  const missingStudy = await seedStudy(t, missing);
  await db.user.update({
    where: { id: missing.id },
    data: {
      personalModelAiConsentAt: null,
      personalModelAiConsentRevokedAt: null,
      personalModelAiConsentVersion: null
    }
  });
  const denied = await call(
    "POST",
    missing.token,
    missingStudy.habitId,
    missingStudy.decideRequest,
    409
  );
  assert.equal(denied.body.error.code, "INTERVENTION_AUTHORIZATION_REQUIRED");
  assert.equal(await db.modelFitJob.count({ where: { userId: missing.id } }), 0);
});

test("B09 enforces goal and worker revision fences and never overwrites immutable input", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user);
  const staleGoal = await call(
    "POST",
    user.token,
    study.habitId,
    {
      ...study.decideRequest,
      expectedGoalRevision: study.goal!.revision + 1
    },
    409
  );
  assert.equal(staleGoal.body.error.code, "INTERVENTION_GOAL_STALE");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);

  const admitted = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.body.jobId } });
  const replay = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  assert.equal(replay.body.jobId, stored.id);
  assert.equal(replay.body.deduplicated, true);
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 1);
  assert.equal(
    canonicalJsonText(
      (await db.modelFitJob.findUniqueOrThrow({ where: { id: stored.id } })).inputPayload
    ),
    canonicalJsonText(stored.inputPayload)
  );

  const { row, fence } = await claim(stored.id);
  await db.modelFitJob.update({
    where: { id: row.id },
    data: { requestedRevision: { increment: 1 } }
  });
  await assert.rejects(runInterventionRuleJob(
    db,
    {
      ownerId: row.userId,
      habitId: row.subjectId,
      asOfMs: Date.now(),
      fence
    },
    runtime
  ), /INTERVENTION_JOB_STALE/);
  const fenced = await db.modelFitJob.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(fenced.requestedRevision, row.requestedRevision + 1);
  assert.equal(fenced.result, null);

  const second = await call(
    "POST",
    user.token,
    study.habitId,
    {
      ...study.decideRequest,
      requestId: randomUUID()
    },
    202
  );
  const claimed = await claim(second.body.jobId);
  await db.goal.update({ where: { id: study.goal!.id }, data: { revision: { increment: 1 } } });
  await assert.rejects(
    runInterventionRuleJob(
      db,
      {
        ownerId: claimed.row.userId,
        habitId: claimed.row.subjectId,
        asOfMs: Date.now(),
        fence: claimed.fence
      },
      runtime
    ),
    /INTERVENTION_GOAL_STALE/
  );
  assert.equal(
    (await db.modelFitJob.findUniqueOrThrow({ where: { id: second.body.jobId } })).result,
    null
  );
});

test("B09 shared worker rechecks currentness after native execution before committing", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user);
  const admitted = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const native = runtime.native;
  const racingRuntime = {
    ...runtime,
    native: {
      describe: () => native.describe(),
      run: async (...args: Parameters<typeof native.run>) => {
        const executed = await native.run(...args);
        await db.goal.update({
          where: { id: study.goal!.id },
          data: { revision: { increment: 1 } }
        });
        return executed;
      }
    }
  };
  const processed = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    runResearch: createResearchRunner(racingRuntime)
  });
  assert.equal(processed.skipped, 1, JSON.stringify(processed));
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.body.jobId } });
  assert.equal(stored.status, "SKIPPED");
  assert.equal(stored.lastError, "INTERVENTION_GOAL_STALE");
  assert.equal(stored.result, null);
});

test("B09 commit serializes with a goal writer before accepting currentness", { timeout: 10_000 }, async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user);
  const admitted = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const claimed = await claim(admitted.body.jobId);
  const job = parseInterventionRuleJob(claimed.row.inputPayload);
  const outcome = await runInterventionRuleJob(db, {
    ownerId: user.id,
    habitId: study.habitId,
    asOfMs: Date.now(),
    fence: claimed.fence
  }, runtime);
  let markGoalLocked!: () => void;
  let releaseWriter!: () => void;
  const goalLocked = new Promise<void>((resolve) => { markGoalLocked = resolve; });
  const holdWriter = new Promise<void>((resolve) => { releaseWriter = resolve; });
  const writer = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Goal" WHERE "id" = ${study.goal!.id}::uuid FOR UPDATE`;
    markGoalLocked();
    await holdWriter;
    await tx.goal.update({ where: { id: study.goal!.id }, data: { revision: { increment: 1 } } });
  });
  await goalLocked;
  let settled = false;
  const committing = commitInterventionRuleJob(db, {
    ownerId: user.id,
    habitId: study.habitId,
    job,
    fence: claimed.fence
  }, outcome).finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const settledBeforeWriterCommitted = settled;
  releaseWriter();
  await writer;
  await assert.rejects(committing, /INTERVENTION_GOAL_STALE/u);
  assert.equal(settledBeforeWriterCommitted, false);
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.body.jobId } });
  assert.equal(stored.status, "CLAIMED");
  assert.equal(stored.result, null);
});

test(
  "B09 makes corrected, deleted, or authorization-revoked evidence unavailable to owner and AI",
  { timeout: 90_000 },
  async (t) => {
    const user = await owner(t);
    const study = await seedStudy(t, user);
    const firstAdmission = await call("POST", user.token, study.habitId, study.decideRequest, 202);
    const first = await processClaimed(firstAdmission.body.jobId);
    assert.equal((await projection(user.token, study.habitId)).status, "OK");

    await db.workEvidence.update({
      where: { id: study.obstacleEvidenceId! },
      data: {
        revision: { increment: 1 },
        context: {
          format: "intervention-rule-obstacle-v1",
          habitId: study.habitId,
          goalId: study.goal!.id,
          kind: "task_size",
          severity: 0.9,
          dataOrigin: "synthetic"
        }
      }
    });
    const corrected = await projection(user.token, study.habitId);
    assert.equal(corrected.status, "UNAVAILABLE");
    assert.equal(corrected.decision, null);
    assert.ok(corrected.reasonCodes.includes("INTERVENTION_EVIDENCE_STALE"));
    assert.equal(
      (await readInterventionRuleAiProjection(db, user.id, study.habitId)).status,
      "UNAVAILABLE"
    );

    const secondAdmission = await call(
      "POST",
      user.token,
      study.habitId,
      {
        ...study.decideRequest,
        requestId: randomUUID()
      },
      202
    );
    await processClaimed(secondAdmission.body.jobId);
    assert.equal((await projection(user.token, study.habitId)).status, "OK");
    await db.workEvidence.delete({ where: { id: study.obstacleEvidenceId! } });
    const deleted = await projection(user.token, study.habitId);
    assert.equal(deleted.status, "UNAVAILABLE");
    assert.equal(deleted.decision, null);
    assert.ok(deleted.reasonCodes.includes("INTERVENTION_EVIDENCE_STALE"));

    const thirdAdmission = await call(
      "POST",
      user.token,
      study.habitId,
      {
        ...study.decideRequest,
        requestId: randomUUID()
      },
      202
    );
    const third = await processClaimed(thirdAdmission.body.jobId);
    assert.equal((third.result as any).executions[0].result.output.decision, "no_action");
    assert.equal(
      (third.result as any).executions[0].result.output.reasonCode,
      "INSUFFICIENT_EVIDENCE"
    );
    await db.user.update({
      where: { id: user.id },
      data: {
        personalModelAiConsentRevokedAt: new Date((third.inputPayload as any).authorizedAtMs + 1)
      }
    });
    const revoked = await projection(user.token, study.habitId);
    assert.equal(revoked.status, "UNAVAILABLE");
    assert.equal(revoked.decision, null);
    assert.equal(revoked.score.metrics, null);
    assert.ok(revoked.reasonCodes.includes("INTERVENTION_AUTHORIZATION_REVOKED"));
    const ai = await readInterventionRuleAiProjection(db, user.id, study.habitId);
    assert.equal(ai.status, "UNAVAILABLE");
    assert.equal(ai.decision, null);
    const denied = await call(
      "POST",
      user.token,
      study.habitId,
      {
        ...study.decideRequest,
        requestId: randomUUID()
      },
      409
    );
    assert.equal(denied.body.error.code, "INTERVENTION_AUTHORIZATION_REVOKED");
    assert.ok(first.id !== third.id);
  }
);

test("B09 rejects stale feedback and a tampered decision lock without partially closing feedback", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user);
  const admission = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const decisionJob = await processClaimed(admission.body.jobId);
  const decision = (decisionJob.result as any).executions[0].result.output.decisionIdentity;
  t.mock.timers.enable({
    apis: ["Date"],
    now: Math.max(Date.now() + 2_000, decision.windowStartMs + 2_000)
  });
  const feedback = await call("PUT", user.token, study.habitId, {
    operation: "feedback",
    consentToResearch: true,
    requestId: randomUUID(),
    decisionJobId: decisionJob.id,
    expectedDecisionRevision: decisionJob.requestedRevision,
    kind: "progress",
    value: 0.5,
    quote: "private synthetic independent progress"
  });
  const feedbackId = feedback.body.feedbackId as string;
  t.mock.timers.setTime(decision.windowEndMs + 1_000);
  const laterToken = (await issueSession(user.id, "WECHAT")).token;
  const baseScore = {
    stage: "score",
    consentToResearch: true,
    decisionJobId: decisionJob.id,
    expectedDecisionRevision: decisionJob.requestedRevision
  };
  const stale = await call(
    "POST",
    laterToken,
    study.habitId,
    {
      ...baseScore,
      requestId: randomUUID(),
      feedback: [{ evidenceId: feedbackId, expectedRevision: 1 }]
    },
    409
  );
  assert.equal(stale.body.error.code, "INTERVENTION_FEEDBACK_STALE");
  assert.equal(
    await db.modelFitJob.count({
      where: { userId: user.id, inputPayload: { path: ["stage"], equals: "score" } }
    }),
    0
  );
  assert.equal(
    (await db.workEvidence.findUniqueOrThrow({ where: { id: feedbackId } })).revision,
    0
  );

  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: decisionJob.id } });
  const batch = structuredClone(stored.result) as any;
  batch.executions[0].result.output.decisionIdentity.policyHash = "0".repeat(64);
  const response = JSON.parse(stored.responseText!);
  response.result = batch.executions[0].result;
  const responseText = JSON.stringify(response);
  batch.executions[0].trace.responseText = responseText;
  batch.executions[0].trace.responseHash = sha256Text(responseText);
  await db.modelFitJob.update({
    where: { id: stored.id },
    data: { result: batch, responseText, responseHash: sha256Text(responseText) }
  });
  const invalid = await call(
    "POST",
    laterToken,
    study.habitId,
    {
      ...baseScore,
      requestId: randomUUID(),
      feedback: [{ evidenceId: feedbackId, expectedRevision: 0 }]
    },
    409
  );
  assert.equal(invalid.body.error.code, "INTERVENTION_DECISION_INVALID");
  assert.equal(
    await db.modelFitJob.count({
      where: { userId: user.id, inputPayload: { path: ["stage"], equals: "score" } }
    }),
    0
  );
  const unchanged = await db.workEvidence.findUniqueOrThrow({ where: { id: feedbackId } });
  assert.equal(unchanged.revision, 0);
  assert.equal((unchanged.context as any).closed, false);
});

test("B09 excludes future-dated COM-B observations instead of turning them into a recommendation", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user);
  const future = new Date(Date.now() + 86_400_000);
  await db.habitComBHypothesis.updateMany({
    where: { habitId: study.habitId, evidenceRef: study.obstacleEvidenceId! },
    data: { observedAt: future }
  });
  await db.workEvidence.update({
    where: { id: study.obstacleEvidenceId! },
    data: { observedOn: future }
  });
  const admitted = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const job = await processClaimed(admitted.body.jobId);
  const result = (job.result as any).executions[0].result;
  assert.equal(result.output.decision, "no_action");
  assert.equal(result.output.reasonCode, "INSUFFICIENT_EVIDENCE");
});

test("B09 starts a new goal revision without importing or rejecting the prior revision's score", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user);
  const admission = await call("POST", user.token, study.habitId, study.decideRequest, 202);
  const decisionJob = await processClaimed(admission.body.jobId);
  const decision = (decisionJob.result as any).executions[0].result.output.decisionIdentity;
  t.mock.timers.enable({
    apis: ["Date"],
    now: Math.max(Date.now() + 2_000, decision.windowStartMs + 2_000)
  });
  const feedback = await call("PUT", user.token, study.habitId, {
    operation: "feedback",
    consentToResearch: true,
    requestId: randomUUID(),
    decisionJobId: decisionJob.id,
    expectedDecisionRevision: decisionJob.requestedRevision,
    kind: "progress",
    value: 0.5,
    quote: "private synthetic prior revision progress"
  });
  t.mock.timers.setTime(decision.windowEndMs + 1_000);
  const laterToken = (await issueSession(user.id, "WECHAT")).token;
  const score = await call(
    "POST",
    laterToken,
    study.habitId,
    {
      stage: "score",
      consentToResearch: true,
      requestId: randomUUID(),
      decisionJobId: decisionJob.id,
      expectedDecisionRevision: decisionJob.requestedRevision,
      feedback: [{ evidenceId: feedback.body.feedbackId, expectedRevision: 0 }]
    },
    202
  );
  await processClaimed(score.body.jobId);

  await db.goal.update({ where: { id: study.goal!.id }, data: { revision: { increment: 1 } } });
  const nextRevision = await call(
    "POST",
    laterToken,
    study.habitId,
    {
      ...study.decideRequest,
      requestId: randomUUID(),
      expectedGoalRevision: study.goal!.revision + 1
    },
    202
  );
  const nextJob = await processClaimed(nextRevision.body.jobId);
  const native = JSON.parse((nextJob.result as any).executions[0].trace.requestText).payload.input;
  assert.deepEqual(native.history, []);
  assert.equal(native.goal.goalVersion, `${study.goal!.id}@revision-${study.goal!.revision + 1}`);
  const oldProjection = await readInterventionRuleProjection(
    db,
    user.id,
    study.habitId,
    decisionJob.id
  );
  assert.equal(oldProjection.status, "UNAVAILABLE");
  assert.ok(oldProjection.reasonCodes.includes("INTERVENTION_GOAL_STALE"));
});
