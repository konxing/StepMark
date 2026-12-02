import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { GET as assistantRead, POST as assistantPost } from "../src/app/api/v1/assistant/route";
import { GET as measurementRead } from "../src/app/api/v1/measurement-evidence/route";
import { GET as habitFitRead } from "../src/app/api/v1/quant/habits/[id]/fit/route";
import { PUT as revokeFitConsent } from "../src/app/api/v1/quant/model-ai-consent/route";
import { getDb } from "../src/server/db";
import { sha256Text } from "../src/server/evidence-trace";
import { issueHabitPredictions, resolveHabitPredictions } from "../src/server/prediction-record-service";
import { issueSession } from "../src/server/security";
import type { DecisionReceipt, ResearchDecisionAction } from "../src/server/assistant-decision";

const database = new URL(process.env.DATABASE_URL ?? "");
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.pathname, "/postgres");
assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
assert.ok(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT);
assert.match(process.env.RESEARCH_NATIVE_SHA256 ?? "", /^[a-f0-9]{64}$/u);
assert.ok(process.env.RESEARCH_NATIVE_BINARY);
process.env.AI_ASSISTANT_PROVIDER = "openai";
process.env.AI_ASSISTANT_API_KEY = "synthetic-route-test";
process.env.AI_ASSISTANT_MODEL = "phase3-controlled-provider";
process.env.STEPMARK_USE_SYSTEM_PROXY = "0";
process.env.WORKER_ENABLED = "true";

const db = getDb();
after(() => db.$disconnect());
const DAY = 86_400_000;
const APP = "http://localhost:3000";
const title = "清晨阅读训练";
const habitGoalTitle = "改善阅读启动与执行";
const abilityGoalTitle = "复核独立任务表现";
const start = Math.floor(Date.now() / DAY) * DAY - 45 * DAY;
const appRoot = resolve(import.meta.dirname, "..");

async function owner(t: TestContext) {
  const { id } = await db.user.create({ data: {}, select: { id: true } });
  t.after(() => db.user.deleteMany({ where: { id } }));
  const { token } = await issueSession(id, "WECHAT");
  return { id, token };
}

async function seedHabit(userId: string, habitTitle = title) {
  const habit = await db.habit.create({
    data: { userId, title: habitTitle, action: "记录启动与执行的自评" }, select: { id: true }
  });
  await db.habitReflection.createMany({
    data: Array.from({ length: 20 }, (_, index) => ({
      habitId: habit.id, initiationLevel: index % 5, executionLevel: 4 - index % 5, aiConsent: false,
      note: "private-synthetic-note", timePrecision: "day",
      observedAt: new Date(start + index * DAY + 60_000), createdAt: new Date(start + index * DAY + 120_000)
    }))
  });
  return habit.id;
}

async function seedAbility(userId: string) {
  const code = "decision-test-" + randomUUID().slice(0, 12);
  await db.construct.create({ data: { code, title: "独立任务夹具", version: "1", metadata: {} } });
  for (let index = 0; index < 3; index++) {
    const task = await db.task.create({
      data: {
        constructCode: code, version: String(index + 1), rubricVersion: "work-evidence-v2",
        skillCode: "logic", content: { fixture: index }
      },
      select: { id: true }
    });
    const occurred = new Date(start + index * DAY);
    await db.workEvidence.create({
      data: {
        userId, domain: "thinking", abilityCode: "thinking", stage: 2,
        actionQuote: "private-synthetic-evidence", outcomeQuote: "private-synthetic-outcome", digest: sha256Text(task.id),
        reportDay: occurred.toISOString().slice(0, 10), modelId: "phase3-test",
        rubric: "work-evidence-v2", taskId: task.id, observedOn: occurred, createdAt: occurred,
        subdimension: "logic", behaviorLevel: index + 1, independentContribution: true,
        assistanceLevel: "independent", taskDifficulty: "moderate",
        reviewStatus: "system_verified", timePrecision: "day", confidence: 1
      }
    });
  }
}

function request(path: string, token: string, body?: Record<string, unknown>, method = body ? "POST" : "GET") {
  return new NextRequest(APP + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

async function post(token: string, message: string, options: { requestId?: string; goalId?: string } = {}) {
  const requestId = options.requestId ?? randomUUID();
  const response = await assistantPost(request("/api/v1/assistant", token, {
    message, requestId, consentToAI: true, consentToResearch: true,
    localDate: new Date().toISOString().slice(0, 10),
    ...(options.goalId ? { includeGoalContext: true, selectedGoalId: options.goalId } : {})
  }));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return { requestId, decision: body.decision as DecisionReceipt };
}

async function getReceipt(token: string, requestId: string) {
  const response = await assistantRead(request(`/api/v1/assistant?requestId=${requestId}`, token));
  assert.equal(response.status, 200);
  return (await response.json()).decision;
}

type Candidate = {
  capabilityRef: string; targetRef: string; revision: string;
  feedback: { scoredDays: number; meanLogLoss: number | null } | null;
};
type Prompt = { message: string; structuredDecision: { candidates: Candidate[]; unavailable: unknown[] } };
function propose(candidate: Candidate, reason: ResearchDecisionAction["reason"] = "relevant_evidence") {
  const { capabilityRef, targetRef, revision } = candidate;
  return { kind: "request_research", capabilityRef, targetRef, revision, stage: "select", reason };
}
const noAction = { kind: "no_action", reason: "no_relevant_work" };
function mockProvider(
  t: TestContext, choose: (input: Prompt) => unknown[] | Promise<unknown[]>, privateIds: string[]
) {
  return t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/chat/completions");
    const encoded = JSON.parse(String((init as RequestInit).body)).messages[1].content as string;
    for (const privateValue of ["private-synthetic-note", "private-synthetic-evidence", "private-synthetic-outcome", ...privateIds]) {
      assert.equal(encoded.includes(privateValue), false);
    }
    const actions = await choose(JSON.parse(encoded));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "chat", habitId: null, title: null, action: null, cue: null, status: null,
      when: null, initiationLevel: null, confidence: 0.8, quote: null, reply: "可复核现有证据。",
      actions
    }) } }] });
  });
}

function runWorker(overrides: NodeJS.ProcessEnv = {}) {
  const child = spawnSync(process.execPath, [
    "--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"
  ], {
    cwd: appRoot, encoding: "utf8", windowsHide: true, timeout: 45_000,
    env: { ...process.env, BATCH_SIZE: "1", JOB_CONCURRENCY: "1", COMPUTE_THREADS: "1", ...overrides }
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as { completed: number; failed: number; skipped: number };
}

test("two owner goals reach real Worker handlers and closed independent scoring changes the next plan", { timeout: 60_000 }, async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const habitId = await seedHabit(user.id);
  const otherHabitId = await seedHabit(other.id, "foreign-owner-private-habit");
  await seedAbility(user.id);
  const cases = [
    { name: habitGoalTitle, message: `复核${title}的启动和执行`, subject: habitId, jobType: "dual_habit_research" },
    { name: abilityGoalTitle, message: "复核独立任务的能力证据", subject: "all", jobType: "ability_measurement" }
  ];
  const goals = await Promise.all(cases.map(({ name }) => db.goal.create({
    data: { userId: user.id, title: name, goalType: "simple", progressMode: "open", status: "ACTIVE" },
    select: { id: true }
  })));
  const feedbackSummaries: (Candidate["feedback"])[] = [];
  const provider = mockProvider(t, (input) => {
    assert.equal(input.structuredDecision.candidates.some(({ targetRef }) => targetRef === habitId), input.message.includes(title));
    assert.ok(input.structuredDecision.candidates.some(({ targetRef }) => targetRef === "all"));
    const subject = input.message.includes(title) ? habitId : "all";
    const candidate = input.structuredDecision.candidates.find((row) => row.targetRef === subject)!;
    if (input.message.includes("误差")) {
      feedbackSummaries.push(candidate.feedback);
      return candidate.feedback ? [propose(candidate, "closed_feedback")] : [noAction];
    }
    const first = propose(candidate, "goal_alignment");
    return subject === habitId ? [first, first] : [first];
  }, [user.id, other.id, otherHabitId, "foreign-owner-private-habit"]);

  for (const [index, scenario] of cases.entries()) {
    const goalId = goals[index]!.id;
    const posted = await post(user.token, scenario.message, { goalId });
    const { decision, requestId } = posted;
    assert.equal(decision.source, "api_llm");
    assert.equal(decision.model, "phase3-controlled-provider");
    const result = decision.outcomes[0];
    assert.ok(result?.status === "queued");
    assert.equal(result.targetRef, scenario.subject);
    if (scenario.subject === habitId) {
      assert.deepEqual(decision.outcomes.slice(1).map((item) => item.reason), ["duplicate"]);
    }
    const count = provider.mock.callCount();
    assert.deepEqual((await post(user.token, scenario.message, { goalId, requestId })).decision, decision);
    assert.equal(provider.mock.callCount(), count);
    assert.equal((await getReceipt(user.token, requestId)).outcomes[0].jobStatus, "PENDING");
    assert.equal(await getReceipt(other.token, requestId), undefined);
    const summary = runWorker();
    assert.equal(summary.completed, 1);
    assert.equal(summary.failed, 0);
    const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: result.jobId } });
    assert.equal(job.userId, user.id);
    assert.equal(job.jobType, scenario.jobType);
    assert.equal(job.requestedRevision, result.jobRevision);
    assert.equal(job.status, "DONE");
    assert.equal(job.leaseToken, null);
    assert.equal(job.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
    assert.equal(job.protocolVersion, 1);
    assert.equal(job.schemaVersion, 2);
    assert.ok(job.requestText && job.responseText);
    assert.equal(job.requestHash, sha256Text(job.requestText));
    assert.equal(job.responseHash, sha256Text(job.responseText));
    assert.equal((job.result as { adoptionAllowed: boolean }).adoptionAllowed, false);
    assert.equal((await getReceipt(user.token, requestId)).outcomes[0].jobStatus, "DONE");
    if (scenario.subject === habitId) {
      const fit = await habitFitRead(request(`/api/v1/quant/habits/${habitId}/fit`, user.token), { params: Promise.resolve({ id: habitId }) });
      assert.equal(fit.status, 200);
      assert.equal((await fit.json()).researchJobs.dual.id, job.id);
    } else {
      const measurement = await measurementRead(request("/api/v1/measurement-evidence", user.token));
      assert.equal(measurement.status, 200);
      const output = await measurement.json();
      assert.equal(output.research.status, "ready");
      assert.equal(output.research.adoptionAllowed, false);
    }
  }

  // Replay a synthetic historical issuance. The real settlement service computes the loss
  // against an existing, independent self-report; this fixture only sets issuance time.
  const target = start + 15 * DAY;
  const issued = new Date(target - 60_000);
  const evidence = "phase3 synthetic input revision";
  const prediction = await issueHabitPredictions(db, {
    userId: user.id, habitId, predictedAt: issued, targetAtMs: target, inputRevision: 0,
    inputRevisionText: evidence, inputHash: sha256Text(evidence),
    predictions: [{
      predictionRole: "INCUMBENT", modelCode: "habit-state-space-v1", modelVersion: "2",
      parameterVersion: "fixture", configHash: sha256Text("phase3 fixture"), engineVersion: "ts-habit-state-space-v1",
      distribution: [0.10, 0.15, 0.2, 0.25, 0.30]
    }]
  });
  await db.predictionRecord.updateMany({
    where: { userId: user.id, issuanceKey: { in: prediction.issuanceKeys } }, data: { createdAt: issued }
  });
  const feedbackMessage = `结合误差复核${title}的启动与执行`;
  const goalId = goals[0]!.id;
  const before = await post(user.token, feedbackMessage, { goalId });
  assert.equal(before.decision.outcomes[0]?.status, "no_action");
  assert.equal((await resolveHabitPredictions(db)).scored, 1);
  const next = await post(user.token, feedbackMessage, { goalId });
  assert.equal(next.decision.outcomes[0]?.status, "queued");
  assert.equal(next.decision.outcomes[0]?.reason, "closed_feedback");
  assert.equal(feedbackSummaries[0], null);
  assert.equal(feedbackSummaries[1]?.scoredDays, 1);
  assert.ok(Number.isFinite(feedbackSummaries[1]?.meanLogLoss));
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 2);
});

test("foreign and revoked proposals fail closed, including revocation of an already queued job", { timeout: 35_000 }, async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const habitId = await seedHabit(user.id);
  const otherHabitId = await seedHabit(other.id, "foreign-owner-secret-title");
  const consent = async (granted: boolean) => {
    const response = await revokeFitConsent(request("/api/v1/quant/model-ai-consent", user.token, { granted }, "PUT"));
    assert.equal(response.status, 200);
  };
  mockProvider(t, async ({ message, structuredDecision }) => {
    const candidate = structuredDecision.candidates.find((row) => row.targetRef === habitId)!;
    if (message.includes("外部")) return [{ ...propose(candidate), targetRef: otherHabitId }];
    if (message.includes("撤回")) await consent(false);
    if (message.includes("打开旧开关")) await consent(true);
    return [propose(candidate)];
  }, [user.id, other.id, otherHabitId, "foreign-owner-secret-title"]);
  const foreign = await post(user.token, `复核${title}并检查外部目标`);
  assert.equal(foreign.decision.outcomes[0]?.reason, "target_unavailable");
  const revoked = await post(user.token, `复核${title}并撤回授权`);
  assert.equal(revoked.decision.outcomes[0]?.reason, "authorization_revoked");
  const regranted = await post(user.token, `复核${title}并撤回再打开旧开关`);
  assert.equal(regranted.decision.outcomes[0]?.reason, "authorization_revoked");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
  const queued = await post(user.token, `重新授权复核${title}`);
  assert.equal(queued.decision.outcomes[0]?.status, "queued");
  const duplicate = await post(user.token, `重新授权复核${title}`);
  assert.equal(duplicate.decision.outcomes[0]?.reason, "duplicate");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 1);
  await consent(false);
  const summary = runWorker();
  assert.equal(summary.completed, 0);
  assert.equal(summary.skipped, 1);
  assert.equal((await getReceipt(user.token, queued.requestId)).outcomes[0].jobStatus, "CANCELLED");
});

test("an untrusted engine fails the real job and the owner sees a failed attempt without a result", { timeout: 35_000 }, async (t) => {
  const user = await owner(t);
  const habitId = await seedHabit(user.id);
  mockProvider(t, ({ structuredDecision }) =>
    [propose(structuredDecision.candidates.find((row) => row.targetRef === habitId)!)], [user.id]);
  const receipt = await post(user.token, `复核${title}的自评`);
  const queued = receipt.decision.outcomes[0];
  assert.ok(queued?.status === "queued");
  const failed = runWorker({ RESEARCH_NATIVE_SHA256: "0".repeat(64) });
  assert.equal(failed.completed, 0);
  assert.equal(failed.failed, 1);
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: queued.jobId } });
  assert.equal(job.result, null);
  assert.equal(job.lastError, "NATIVE_BINARY_HASH_MISMATCH");
  const state = (await getReceipt(user.token, receipt.requestId)).outcomes[0];
  assert.equal(state.jobStatus, "PENDING");
  assert.equal(state.errorCode, "NATIVE_BINARY_HASH_MISMATCH");
});
