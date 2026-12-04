import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { seedDecisionAbility, seedDecisionHabit } from "./fixtures/assistant-research";
import { NextRequest } from "next/server";
import { GET as assistantRead, POST as assistantPost } from "../src/app/api/v1/assistant/route";
import { GET as measurementRead } from "../src/app/api/v1/measurement-evidence/route";
import { GET as habitFitRead } from "../src/app/api/v1/quant/habits/[id]/fit/route";
import { PUT as revokeFitConsent } from "../src/app/api/v1/quant/model-ai-consent/route";
import { getDb } from "../src/server/db";
import { claimAssistantRequest } from "../src/server/assistant-request-claim";
import { sha256Text } from "../src/server/evidence-trace";
import { issueHabitPredictions, resolveHabitPredictions } from "../src/server/prediction-record-service";
import { issueSession } from "../src/server/security";
import {
  enqueueHabitEvidenceResearch,
  enqueueHabitFitCheck,
  enqueuePredictionFusionResearch,
  ModelFitQueueFullError,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { readPinnedResearchAdapter } from "../src/server/native/research-runtime";
import { createResearchRunner } from "../src/server/research/research-runner";
import { requestHierarchicalHabitStudy } from "../src/server/research/hierarchical-habit-application";
import { HIERARCHICAL_REVIEW_LEVEL } from "../src/server/research/hierarchical-habit-repository";
import {
  parseProposedDecision,
  type DecisionReceipt,
  type DecisionRequest,
  type ResearchDecisionAction
} from "../src/server/assistant-decision";
import {
  executeAssistantDecision,
  prepareAssistantDecision,
  readAssistantResearchCatalog
} from "../src/server/assistant-decision-application";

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
const researchRuntime = {
  native: readPinnedResearchAdapter(),
  control: { timeoutMs: 60_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const runResearch = createResearchRunner(researchRuntime);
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

const seedHabit = (userId: string, habitTitle = title) => seedDecisionHabit(db, userId, habitTitle, start);
const seedAbility = (userId: string) => seedDecisionAbility(db, userId, start);

function request(path: string, token: string, body?: Record<string, unknown>, method = body ? "POST" : "GET", signal?: AbortSignal) {
  return new NextRequest(APP + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {})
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
type Prompt = { message: string; structuredDecision: {
  candidates: Candidate[];
  capabilities: { ref: string; stage: "select" | "decide" }[];
  unavailable: unknown[];
} };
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

test("concurrent replay and ready receipt share one opted-in Provider attempt", { timeout: 20_000 }, async (t) => {
  const user = await owner(t);
  const requestId = randomUUID();
  const message = "并发重放研究对话请求";
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const providerStarted = new Promise<void>((resolve) => { entered = resolve; });
  const provider = mockProvider(t, async () => {
    entered();
    await held;
    return [noAction];
  }, []);
  const pending = post(user.token, message, { requestId });
  try {
    await Promise.race([providerStarted, pending.then(() => assert.fail("Provider did not wait"))]);
    const duplicate = await assistantPost(request("/api/v1/assistant", user.token, {
      message, requestId, consentToAI: true, consentToResearch: true,
      localDate: new Date().toISOString().slice(0, 10)
    }));
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error.code, "ASSISTANT_REQUEST_ALREADY_ATTEMPTED");
  } finally {
    release();
  }
  const original = await pending;
  const replay = await post(user.token, message, { requestId });
  assert.equal(replay.decision.decisionId, original.decision.decisionId);
  assert.equal(original.decision.providerCall?.provider, "openai");
  assert.equal(original.decision.providerCall.calls, 1);
  assert.equal(provider.mock.callCount(), 1);
});

test("ordinary chat shares one paid claim across consent modes and processes without a receipt", { timeout: 20_000 }, async (t) => {
  const user = await owner(t);
  const requestId = randomUUID();
  const body = {
    message: "这次只聊一聊日常计划", requestId, consentToAI: true,
    localDate: new Date().toISOString().slice(0, 10)
  };
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const provider = mockProvider(t, async () => {
    started.resolve();
    await held.promise;
    return [noAction];
  }, []);
  const pending = assistantPost(request("/api/v1/assistant", user.token, body));
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail("Provider did not wait"))]);
    const results = await Promise.all([
      assistantPost(request("/api/v1/assistant", user.token, body)),
      assistantPost(request("/api/v1/assistant", user.token, {
        ...body, requestId: requestId.toUpperCase(), consentToResearch: true
      }))
    ]);
    for (const duplicate of results) {
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json()).error.code, "ASSISTANT_REQUEST_ALREADY_ATTEMPTED");
    }
    const child = spawnSync(process.execPath, ["--import", "tsx", "test/assistant-request-claim-child.ts", user.id, requestId], {
      cwd: appRoot, encoding: "utf8", windowsHide: true, timeout: 10_000
    });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    assert.equal(child.stdout.trim(), "duplicate");
  } finally {
    held.resolve();
    await pending;
  }
  assert.equal((await pending).status, 200);
  assert.equal((await assistantPost(request("/api/v1/assistant", user.token, body))).status, 409);
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(await db.assistantAction.count({ where: { userId: user.id, requestId } }), 0);

  const legacyId = randomUUID().toUpperCase();
  const legacyKey = sha256Text(`assistant-decision-request:${user.id}:${legacyId}`);
  await db.rateLimitBucket.create({ data: { key: legacyKey, hits: 1, expiresAt: new Date(Date.now() + DAY) } });
  assert.equal(await claimAssistantRequest(db, user.id, legacyId), false);
  const key = sha256Text(`assistant-decision-request:${user.id}:${requestId}`);
  await db.rateLimitBucket.update({ where: { key }, data: { expiresAt: new Date(Date.now() - DAY) } });
  const reclaimed = await Promise.all([
    claimAssistantRequest(db, user.id, requestId), claimAssistantRequest(db, user.id, requestId)
  ]);
  assert.deepEqual(reclaimed.sort(), [false, true]);
});

test("an ordinary request canceled after Provider dispatch remains occupied", { timeout: 20_000 }, async (t) => {
  const user = await owner(t);
  const body = {
    message: "这次只聊一聊学习计划", requestId: randomUUID(), consentToAI: true,
    localDate: new Date().toISOString().slice(0, 10)
  };
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const provider = mockProvider(t, async () => {
    started.resolve();
    await held.promise;
    return [noAction];
  }, []);
  const controller = new AbortController();
  const pending = assistantPost(request("/api/v1/assistant", user.token, body, "POST", controller.signal));
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail("Provider did not wait"))]);
    controller.abort();
  } finally {
    held.resolve();
    await pending;
  }
  const canceled = await pending;
  assert.equal(canceled.status, 408);
  const retry = await assistantPost(request("/api/v1/assistant", user.token, body));
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).error.code, "ASSISTANT_REQUEST_ALREADY_ATTEMPTED");
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(await db.assistantAction.count({ where: { userId: user.id, requestId: body.requestId } }), 0);
});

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

function runWorkerInProcess() {
  return processModelFitJobs(db, {
    batchSize: 1, runResearch, computeThreads: 1, fitTimeoutMs: 60_000
  });
}

async function seedHierarchicalAssistantSource(userId: string) {
  const fixture = JSON.parse(readFileSync(resolve(
    appRoot, "../../packages/core/src/ai-native-research/fixtures/hier-select.json"
  ), "utf8")).payload.input;
  const suffix = randomUUID().slice(0, 8);
  const shift = Math.floor(Date.now() / DAY) * DAY - 100 * DAY;
  const target = fixture.topics[0];
  const constructKey = `b03-assistant-${suffix}`;
  const profile = {
    schemaVersion: 1, dataOrigin: "synthetic", sourceRef: "hier-select", constructKey,
    measurementVersion: target.measurementVersion, dimension: target.dimension, parameters: target.parameters,
    calibration: { ...target.calibration, effectiveFromMs: shift + target.calibration.effectiveFromMs },
    incumbent: target.incumbent
  };
  await db.construct.create({ data: { code: constructKey, version: "1", title: "B03 assistant fixture", metadata: {} } });
  await db.modelVersion.upsert({
    where: { code_version: { code: "habit-hier-map-v1", version: "0.1.0" } },
    create: { code: "habit-hier-map-v1", version: "0.1.0", kind: "habit", status: "RESEARCH", config: { hierarchicalCalibration: profile } },
    update: { status: "RESEARCH", config: { hierarchicalCalibration: profile } }
  });
  const topics = [];
  let targetTitle = "";
  for (const [topicIndex, topic] of fixture.topics.entries()) {
    const habitTitle = topicIndex === 0 ? `层级阅读习惯${suffix}` : `相邻习惯${suffix}-${topicIndex}`;
    if (topicIndex === 0) targetTitle = habitTitle;
    const habit = await db.habit.create({
      data: { userId, title: habitTitle, action: "Synthetic hierarchical assistant evidence" }, select: { id: true }
    });
    await db.habitAssociation.create({
      data: { habitId: habit.id, constructCode: constructKey, hypothesis: "Approved synthetic fixture", evidenceLevel: HIERARCHICAL_REVIEW_LEVEL }
    });
    const ratings = topic.ratings.map((row: any) => ({ ...row, id: randomUUID() }));
    await db.habitReflection.createMany({
      data: ratings.map((row: any) => ({
        id: row.id, habitId: habit.id, initiationLevel: row.value, aiConsent: false, timePrecision: "day",
        observedAt: new Date(shift + row.occurredAtMs), createdAt: new Date(shift + row.availableAtMs),
        note: "private-b03-assistant-note"
      }))
    });
    topics.push({
      habitId: habit.id,
      transitions: ratings.slice(0, -1).flatMap(({ id, transition }: any, index: number) => transition === "none" ? [] : [{
        fromEvidenceId: id, fromRevision: 1, toEvidenceId: ratings[index + 1].id, toRevision: 1, transition
      }])
    });
  }
  const source = await requestHierarchicalHabitStudy(db, userId, topics[0].habitId, {
    stage: "forecast", consentToResearch: true, calibrationVersion: profile.calibration.calibrationVersion,
    dimension: profile.dimension, topics,
    target: { targetFromMs: Date.now() + 60_000, targetThroughMs: Date.now() + 70_000, plannedTransition: "reinforcement" }
  });
  // This is only the previously approved manual DTO source. The assistant job below
  // is the sole forecast executed by Rust in this test.
  await db.modelFitJob.update({ where: { id: source!.jobId }, data: { status: "DONE" } });
  return { habitId: topics[0].habitId, title: targetTitle, dimension: profile.dimension };
}

async function seedContextAssistantEvidence(userId: string) {
  const fixture = JSON.parse(readFileSync(resolve(
    appRoot, "../../packages/core/src/ai-native-research/fixtures/context-select.json"
  ), "utf8")).payload.input;
  const suffix = randomUUID().slice(0, 8);
  const shift = Math.floor(Date.now() / DAY) * DAY - 200 * DAY;
  const constructCode = `b05-assistant-${suffix}`;
  const taskVersion = fixture.taskVersion as string;
  const calibrationVersion = `b05-assistant-cal-${suffix}`;
  await db.construct.create({ data: { code: constructCode, version: "1", title: "B05 assistant fixture", metadata: {} } });
  const task = await db.task.create({
    data: {
      constructCode, version: "1", rubricVersion: taskVersion, skillCode: "logic", content: { synthetic: true },
      calibration: { calibrationVersion, rubricVersion: taskVersion, effectiveFrom: new Date(shift).toISOString() },
      publishedAt: new Date(shift)
    }, select: { id: true }
  });
  const model = await db.modelVersion.upsert({
    where: { code_version: { code: "ability-context-v1", version: "0.1.0" } },
    create: { code: "ability-context-v1", version: "0.1.0", kind: "ability", status: "RESEARCH", config: { engine: "rust", adoptionAllowed: false } },
    update: {}
  });
  await db.quantStateSnapshot.create({
    data: {
      userId, subjectType: "ability", subjectId: "thinking", modelVersionId: model.id,
      calculatedAt: new Date(shift), evidenceThrough: new Date(shift),
      state: {
        format: "ability-context-calibration-v1", dataOrigin: "synthetic", sourceRef: "context-select",
        taskId: task.id, taskVersion, abilityCode: "thinking", approvalStatus: "approved",
        baseline: { ...fixture.baseline, calibrationVersion, effectiveFromMs: shift }
      }
    }
  });
  await db.workEvidence.createMany({
    data: fixture.ratings.slice(0, 12).map((row: any, index: number) => ({
      userId, domain: "thinking", abilityCode: "thinking", stage: 2,
      actionQuote: "private-b05-assistant-task", outcomeQuote: "synthetic ordinal result", digest: sha256Text(`${suffix}:${index}`),
      reportDay: new Date(shift + row.occurredAtMs).toISOString().slice(0, 10), modelId: "b05-assistant",
      rubric: taskVersion, taskId: task.id, observedOn: new Date(shift + row.occurredAtMs), subdimension: "logic",
      behaviorLevel: row.value, assistanceLevel: "independent", independentContribution: true,
      taskDifficulty: "moderate", reviewStatus: "system_verified", confidence: 1, timePrecision: "day",
      createdAt: new Date(shift + row.availableAtMs),
      context: { ...row.context, reportedAtMs: shift + row.context.reportedAtMs }
    }))
  });
  const targetContext = await db.workEvidence.create({
    data: {
      userId, domain: "thinking", abilityCode: "thinking", stage: 1,
      actionQuote: "private-b05-assistant-context", outcomeQuote: null, digest: sha256Text(`${suffix}:target`),
      reportDay: new Date().toISOString().slice(0, 10), modelId: "b05-assistant-context", rubric: taskVersion,
      taskId: task.id, observedOn: new Date(), subdimension: "logic", behaviorLevel: null,
      assistanceLevel: "independent", independentContribution: true, taskDifficulty: "moderate",
      reviewStatus: "user_confirmed", confidence: 1, timePrecision: "exact", createdAt: new Date(),
      context: { sleepHours: 5, fatigue: 4, source: "self_report", consent: true, reportedAtMs: Date.now() }
    }, select: { id: true }
  });
  return { taskId: task.id, taskVersion, targetContextId: targetContext.id };
}

async function seedLearningAssistantEvidence(userId: string) {
  const fixture = JSON.parse(readFileSync(resolve(
    appRoot, "../../packages/core/src/ai-native-research/fixtures/learning-select.json"
  ), "utf8")).payload.input;
  const suffix = randomUUID().slice(0, 8);
  const shift = Math.floor(Date.now() / DAY) * DAY - 200 * DAY;
  const constructCode = `b07-assistant-${suffix}`;
  const taskVersion = fixture.taskVersion as string;
  const seriesKey = `learning.assistant.${suffix}`;
  await db.construct.create({ data: { code: constructCode, version: "1", title: "B07 assistant fixture", metadata: {} } });
  const task = await db.task.create({
    data: { constructCode, version: "1", rubricVersion: taskVersion, skillCode: "recall", content: { synthetic: true }, publishedAt: new Date(shift) },
    select: { id: true }
  });
  const events = [
    ...fixture.events.filter((event: any) => event.kind === "practice").slice(0, 3),
    fixture.events.find((event: any) => event.kind === "test")
  ];
  let linkedEvidenceId = "";
  for (const [index, event] of events.entries()) {
    const atMs = shift + event.atMs;
    const testEvent = event.kind === "test";
    const id = randomUUID();
    if (index === 0) linkedEvidenceId = id;
    await db.workEvidence.create({
      data: {
        id, userId, domain: "learning", abilityCode: null, stage: testEvent ? 2 : 1,
        actionQuote: "private-b07-assistant-event", outcomeQuote: testEvent ? "synthetic binary result" : null,
        digest: sha256Text(`${suffix}:${index}`), reportDay: new Date(atMs).toISOString().slice(0, 10),
        modelId: "learning-dual-event-v1", rubric: taskVersion, taskId: task.id, observedOn: new Date(atMs),
        subdimension: "recall", behaviorLevel: testEvent ? event.result : null, assistanceLevel: "independent",
        independentContribution: true, taskDifficulty: "moderate", reviewStatus: testEvent ? "system_verified" : "user_confirmed",
        confidence: 1, timePrecision: "exact", createdAt: new Date(shift + event.availableAtMs),
        context: {
          format: "learning-dual-event-v1", dataOrigin: "synthetic", seriesKey, taskId: task.id, taskVersion,
          kind: event.kind, atMs, source: event.source, consent: true, transfer: false,
          ...(!testEvent ? { dose: { value: event.dose, unit: "explicit_fraction_0_1", normalization: "none" } } : {})
        }
      }
    });
  }
  return { seriesKey, taskId: task.id, taskVersion, linkedEvidenceId };
}

async function seedInterventionAssistantEvidence(userId: string) {
  const habit = await db.habit.create({
    data: { userId, title: "B09 AI 阅读干预", action: "拆分下一次阅读任务" }, select: { id: true }
  });
  const goal = await db.goal.create({
    data: {
      userId, title: "降低阅读启动负担", goalType: "habit", status: "ACTIVE",
      progressMode: "quantity", quantityTotal: 1, quantityUnit: "session"
    }, select: { id: true, revision: true }
  });
  await db.goalLink.create({
    data: { goalId: goal.id, targetType: "habit", targetId: habit.id, role: "supports" }
  });
  const controlId = randomUUID();
  const obstacleId = randomUUID();
  const common = {
    userId, domain: "habit_intervention", stage: 1, outcomeQuote: null,
    reportDay: new Date().toISOString().slice(0, 10), modelId: "intervention-rule-v1",
    observedOn: new Date(), assistanceLevel: "unknown", independentContribution: false,
    reviewStatus: "user_confirmed", timePrecision: "exact"
  };
  await db.workEvidence.create({
    data: {
      ...common, id: controlId, actionQuote: "private-b09-control", digest: sha256Text(controlId),
      rubric: "control-v1",
      context: {
        format: "intervention-rule-control-v1", requestId: randomUUID(), habitId: habit.id,
        goalId: goal.id, phase: "active", strategyWhitelist: ["task_decomposition", "rest"],
        burdenPreference: "medium", maxBurden: 40, sensitiveConsent: false,
        refusedCandidateIds: [], dataOrigin: "synthetic"
      }
    }
  });
  await db.workEvidence.create({
    data: {
      ...common, id: obstacleId, actionQuote: "private-b09-obstacle", digest: sha256Text(obstacleId),
      rubric: "obstacle-v1",
      context: {
        format: "intervention-rule-obstacle-v1", habitId: habit.id, goalId: goal.id,
        kind: "task_size", severity: 0.8, dataOrigin: "synthetic"
      }
    }
  });
  await db.habitComBHypothesis.create({
    data: {
      userId, habitId: habit.id, dimension: "capability", state: "hinders",
      source: "self_report", evidenceRef: obstacleId, observedAt: new Date()
    }
  });
  return { habitId: habit.id, goal, controlId, obstacleId };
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
    assert.equal(result.jobStatus, "PENDING");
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

test("unknown assistant job types fail closed without an ability fallback", async (t) => {
  const user = await owner(t);
  const registered = (await readAssistantResearchCatalog())
    .find((row) => row.capability.jobType === "ability_measurement")!.capability;
  const capability = {
    ...registered,
    ref: "stepmark.research.unknown.select",
    jobType: "unknown_assistant_job"
  } as unknown as DecisionRequest["capabilities"][number];
  const candidate = {
    capabilityRef: capability.ref, targetRef: "all", revision: "a".repeat(64),
    evidenceRevision: "b".repeat(64), evidenceCount: 3, feedback: null
  };
  const request: DecisionRequest = {
    decisionId: randomUUID(), ownerId: user.id, startedAtMs: Date.now(), goalRevisions: [],
    capabilities: [capability], candidates: [candidate], unavailable: [],
    budget: { maxResearchActions: 1, maxQuestions: 1 }
  };
  const action: ResearchDecisionAction = {
    kind: "request_research", capabilityRef: capability.ref, targetRef: "all",
    revision: candidate.revision, stage: "select", reason: "relevant_evidence"
  };
  const executed = await db.$transaction((tx) => executeAssistantDecision(tx, {
    ownerId: user.id, request, proposal: parseProposedDecision([action]), capabilities: [capability],
    model: "controlled-test", reply: "ok", message: "unknown capability", intent: "chat",
    wrote: false, followUp: null
  }));
  assert.equal(executed.decision.outcomes[0]?.status, "rejected");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
});

test("assistant queue depth is global across concurrent owners", { timeout: 35_000 }, async (t) => {
  const previousDepth = process.env.MAX_QUEUE_DEPTH;
  process.env.MAX_QUEUE_DEPTH = "1";
  t.after(() => {
    if (previousDepth === undefined) delete process.env.MAX_QUEUE_DEPTH;
    else process.env.MAX_QUEUE_DEPTH = previousDepth;
  });
  const users = [await owner(t), await owner(t)];
  const prepared = [];
  for (const [index, user] of users.entries()) {
    const habitId = await seedHabit(user.id, `全局队列习惯${index}`);
    const request = await prepareAssistantDecision(db, {
      ownerId: user.id, message: `复核全局队列习惯${index}`, habits: [{ id: habitId, title: `全局队列习惯${index}` }], goals: []
    });
    const candidate = request.candidates.find((row) =>
      request.capabilities.find((capability) => capability.ref === row.capabilityRef)?.jobType === "dual_habit_research"
    )!;
    prepared.push({ user, request, candidate });
  }
  const execute = async ({ user, request, candidate }: (typeof prepared)[number]) => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${user.id}::uuid FOR UPDATE`;
    const gated = new Proxy(tx, {
      get(target, property) {
        if (property === "modelFitJob") {
          const delegate = target.modelFitJob;
          return new Proxy(delegate, {
            get(jobTarget, jobProperty) {
              const value = Reflect.get(jobTarget, jobProperty);
              if (jobProperty !== "count") return typeof value === "function" ? value.bind(jobTarget) : value;
              return async (...args: unknown[]) => {
                const result = await (jobTarget.count as (...args: unknown[]) => Promise<number>)(...args);
                await new Promise((resolve) => setTimeout(resolve, 75));
                return result;
              };
            }
          });
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    return executeAssistantDecision(gated, {
      ownerId: user.id, request,
      proposal: parseProposedDecision([{
        kind: "request_research", capabilityRef: candidate.capabilityRef, targetRef: candidate.targetRef,
        revision: candidate.revision, stage: "select", reason: "relevant_evidence"
      }]),
      capabilities: request.capabilities, model: "controlled-test", reply: "ok",
      message: "复核全局队列", intent: "chat", wrote: false, followUp: null
    });
  });
  const results = await Promise.all(prepared.map(execute));
  assert.deepEqual(results.map(({ decision }) => decision.outcomes[0]?.status).sort(), ["queued", "rejected"]);
  assert.equal(results.filter(({ decision }) => decision.outcomes[0]?.reason === "budget_exceeded").length, 1);
  assert.equal(await db.modelFitJob.count({ where: { userId: { in: users.map(({ id }) => id) } } }), 1);
});

test("assistant and habit-fit enqueue share the global queue fence", { timeout: 35_000 }, async (t) => {
  const previousDepth = process.env.MAX_QUEUE_DEPTH;
  process.env.MAX_QUEUE_DEPTH = "1";
  t.after(() => {
    if (previousDepth === undefined) delete process.env.MAX_QUEUE_DEPTH;
    else process.env.MAX_QUEUE_DEPTH = previousDepth;
  });
  const assistantOwner = await owner(t);
  const fitOwner = await owner(t);
  const assistantHabit = await seedHabit(assistantOwner.id, "混合队列助手");
  const fitHabit = await seedHabit(fitOwner.id, "混合队列拟合");
  const request = await prepareAssistantDecision(db, {
    ownerId: assistantOwner.id, message: "复核混合队列助手",
    habits: [{ id: assistantHabit, title: "混合队列助手" }], goals: []
  });
  const candidate = request.candidates.find((row) =>
    request.capabilities.find((capability) => capability.ref === row.capabilityRef)?.jobType === "dual_habit_research"
  )!;
  const delayed = (tx: any): any => new Proxy(tx, {
    get(target, property) {
      if (property === "modelFitJob") {
        return new Proxy(target.modelFitJob, {
          get(jobTarget, jobProperty) {
            const value = Reflect.get(jobTarget, jobProperty);
            if (jobProperty !== "count") return typeof value === "function" ? value.bind(jobTarget) : value;
            return async (...args: unknown[]) => {
              const result = await jobTarget.count(...args);
              await new Promise((resolve) => setTimeout(resolve, 75));
              return result;
            };
          }
        });
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const assistant = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${assistantOwner.id}::uuid FOR UPDATE`;
    return executeAssistantDecision(delayed(tx), {
      ownerId: assistantOwner.id, request,
      proposal: parseProposedDecision([{
        kind: "request_research", capabilityRef: candidate.capabilityRef, targetRef: candidate.targetRef,
        revision: candidate.revision, stage: "select", reason: "relevant_evidence"
      }]),
      capabilities: request.capabilities, model: "controlled-test", reply: "ok",
      message: "复核混合队列", intent: "chat", wrote: false, followUp: null
    });
  });
  const fit = db.$transaction((tx) => enqueueHabitFitCheck(delayed(tx), {
    userId: fitOwner.id, habitId: fitHabit, source: "ai_request", scope: "mixed-queue",
    maxQueueDepth: 1
  }));
  const [assistantResult, fitResult] = await Promise.allSettled([assistant, fit]);
  assert.equal(assistantResult.status, "fulfilled");
  const assistantQueued = assistantResult.status === "fulfilled" &&
    assistantResult.value.decision.outcomes[0]?.status === "queued";
  const fitQueued = fitResult.status === "fulfilled" && fitResult.value.status === "PENDING";
  assert.notEqual(assistantQueued, fitQueued);
  if (!assistantQueued && assistantResult.status === "fulfilled")
    assert.equal(assistantResult.value.decision.outcomes[0]?.reason, "budget_exceeded");
  if (!fitQueued) {
    assert.equal(fitResult.status, "rejected");
    assert.ok(fitResult.reason instanceof ModelFitQueueFullError);
  }
  assert.equal(await db.modelFitJob.count({
    where: { userId: { in: [assistantOwner.id, fitOwner.id] } }
  }), 1);

  const evidenceOwner = await owner(t);
  const evidenceHabit = await seedHabit(evidenceOwner.id, "自动研究排队夹具");
  const automatic = await enqueueHabitEvidenceResearch(db, { userId: evidenceOwner.id, habitId: evidenceHabit });
  assert.equal(automatic.length, 6);
  assert.ok(automatic.every((receipt) => receipt.status === "SKIPPED"));
  const deferred = await db.modelFitJob.findMany({
    where: { userId: evidenceOwner.id }, select: { status: true, lastError: true, result: true }
  });
  assert.ok(deferred.every((row) => row.lastError === "MODEL_FIT_QUEUE_FULL" && row.result === null));
  assert.equal(await db.modelFitJob.count({
    where: {
      userId: { in: [assistantOwner.id, fitOwner.id, evidenceOwner.id] },
      status: { in: ["PENDING", "CLAIMED"] }
    }
  }), 1);
  await db.modelFitJob.updateMany({
    where: { userId: { in: [assistantOwner.id, fitOwner.id] }, status: "PENDING" },
    data: { status: "CANCELLED" }
  });
  const ready = await enqueuePredictionFusionResearch(db, { userId: evidenceOwner.id, habitId: evidenceHabit });
  assert.equal(ready?.status, "PENDING");
  assert.equal(ready?.jobRevision, 2);
});

test("B05 and B07 assistant evidence enqueue their own typed jobs", { timeout: 45_000 }, async (t) => {
  const user = await owner(t);
  const context = await seedContextAssistantEvidence(user.id);
  const learning = await seedLearningAssistantEvidence(user.id);
  const contextGoal = await db.goal.create({
    data: { userId: user.id, title: "区分长期能力与短期情境", goalType: "simple", progressMode: "open", status: "ACTIVE" }, select: { id: true }
  });
  const learningGoal = await db.goal.create({
    data: { userId: user.id, title: "复核学习保持与复测", goalType: "learning", progressMode: "open", status: "ACTIVE" }, select: { id: true }
  });
  await db.goalLink.create({ data: { goalId: contextGoal.id, targetType: "ability", targetId: "thinking" } });
  await db.goalLink.create({ data: { goalId: learningGoal.id, targetType: "work_evidence", targetId: learning.linkedEvidenceId } });
  mockProvider(t, ({ message, structuredDecision }) => {
    const modelCode = message.includes("学习") ? "learning-dual-v1" : "ability-context-v1";
    const candidate = structuredDecision.candidates.find((row) => row.capabilityRef.includes(modelCode));
    return candidate ? [propose(candidate)] : [noAction];
  }, [user.id, context.taskId, context.targetContextId, learning.taskId, learning.linkedEvidenceId]);
  const queued: { requestId: string; jobId: string }[] = [];
  for (const [message, goalId, jobType, targetRef] of [
    ["复核思考能力的短期情境", contextGoal.id, "ability_context", "thinking"],
    ["复核学习系列的保持", learningGoal.id, "learning_dual", learning.seriesKey]
  ] as const) {
    const posted = await post(user.token, message, { goalId });
    const outcome = posted.decision.outcomes[0];
    assert.ok(outcome?.status === "queued", JSON.stringify(posted.decision));
    queued.push({ requestId: posted.requestId, jobId: outcome.jobId });
    const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: outcome.jobId } });
    assert.equal(job.jobType, jobType);
    assert.equal(job.subjectId, targetRef);
    assert.notEqual(job.jobType, "ability_measurement");
    const receipt = JSON.stringify(await getReceipt(user.token, posted.requestId));
    for (const privateField of [
      "inputPayload", "requestText", "responseText", "private-b05", "private-b07", context.taskId,
      context.targetContextId, learning.taskId, learning.linkedEvidenceId
    ]) assert.equal(receipt.includes(privateField), false);
  }
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id, jobType: "ability_measurement" } }), 0);
  const revoked = await revokeFitConsent(request("/api/v1/quant/model-ai-consent", user.token, { granted: false }, "PUT"));
  assert.equal(revoked.status, 200);
  await runWorkerInProcess();
  await runWorkerInProcess();
  for (const item of queued) {
    const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: item.jobId } });
    assert.equal(job.status, "CANCELLED");
    const outcome = (await getReceipt(user.token, item.requestId)).outcomes[0];
    assert.equal(outcome.jobStatus, "CANCELLED");
    assert.equal(outcome.resultSummary.status, "CANCELLED");
    assert.equal(outcome.resultSummary.forecastAvailable, false);
    assert.equal(outcome.resultSummary.scoreAvailable, false);
  }
});

test("B03 automatic candidate runs real Worker Rust and closed score changes the next choice", { timeout: 90_000 }, async (t) => {
  const user = await owner(t);
  const study = await seedHierarchicalAssistantSource(user.id);
  const goal = await db.goal.create({
    data: { userId: user.id, title: study.title, goalType: "simple", progressMode: "open", status: "ACTIVE" }, select: { id: true }
  });
  const feedback: any[] = [];
  const provider = mockProvider(t, ({ message, structuredDecision }) => {
    const candidate = structuredDecision.candidates.find((row) => row.capabilityRef.includes("habit-hier-map-v1"));
    if (!candidate) return [noAction];
    feedback.push(candidate.feedback);
    return [propose(candidate, message.includes("闭合") ? "closed_feedback" : "goal_alignment")];
  }, [user.id]);
  const withoutPlan = await post(user.token, `${study.title}请复核层级预测`, { goalId: goal.id });
  assert.equal(withoutPlan.decision.outcomes[0]?.status, "no_action");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 1);
  const negatedPlan = await post(user.token, `${study.title}下一步计划不要强化，请复核层级预测`, { goalId: goal.id });
  assert.equal(negatedPlan.decision.outcomes[0]?.status, "no_action");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 1);
  const first = await post(user.token, `${study.title}下一步计划继续强化，请复核层级预测`, { goalId: goal.id });
  const queued = first.decision.outcomes[0];
  assert.ok(queued?.status === "queued", JSON.stringify(first.decision));
  const forecast = await db.modelFitJob.findUniqueOrThrow({ where: { id: queued.jobId } });
  assert.equal(forecast.jobType, "hierarchical_habit");
  assert.equal(forecast.subjectId, study.habitId);
  const forecastInput = forecast.inputPayload as any;
  assert.equal(forecastInput.target.plannedTransition, "reinforcement");
  assert.equal(forecastInput.target.targetFromMs % DAY, 0);
  assert.ok(forecastInput.target.targetFromMs > Date.now());
  const callsBeforeWorker = provider.mock.callCount();
  const completed = await runWorkerInProcess();
  assert.equal(provider.mock.callCount(), callsBeforeWorker);
  const forecastAfter = await db.modelFitJob.findUniqueOrThrow({ where: { id: queued.jobId } });
  assert.equal(completed.completed, 1, JSON.stringify({ completed, error: forecastAfter.lastError }));
  assert.equal(forecastAfter.status, "DONE");
  assert.deepEqual((forecastAfter.result as any).executions.map((entry: any) => entry.result.stage), ["select", "predict"]);
  const pendingReceipt = (await getReceipt(user.token, first.requestId)).outcomes[0];
  assert.equal(pendingReceipt.jobStatus, "DONE");
  assert.equal(pendingReceipt.resultSummary.modelCode, "habit-hier-map-v1");
  assert.equal(pendingReceipt.resultSummary.modelVersion, "0.1.0");
  assert.equal(pendingReceipt.resultSummary.forecastAvailable, true);
  assert.equal(pendingReceipt.resultSummary.scoreAvailable, false);
  assert.equal(JSON.stringify(pendingReceipt).includes("private-b03"), false);

  const through = forecastInput.target.targetThroughMs as number;
  t.mock.timers.enable({ apis: ["Date"], now: through + 60_000 });
  await db.habitReflection.create({
    data: {
      habitId: study.habitId, initiationLevel: 4, aiConsent: false, timePrecision: "exact",
      observedAt: new Date(forecastInput.target.targetFromMs + 1), createdAt: new Date(through + 1),
      note: "private-b03-independent-label"
    }
  });
  const score = await requestHierarchicalHabitStudy(db, user.id, study.habitId, {
    stage: "score", consentToResearch: true, forecastJobId: forecast.id
  });
  const callsBeforeScoreWorker = provider.mock.callCount();
  const scored = await runWorkerInProcess();
  assert.equal(provider.mock.callCount(), callsBeforeScoreWorker);
  const scoreJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: score!.jobId } });
  assert.equal(scored.completed, 1, JSON.stringify({ scored, error: scoreJob.lastError }));
  assert.equal(scoreJob.status, "DONE");
  const laterToken = (await issueSession(user.id, "WECHAT")).token;
  const closedReceipt = (await getReceipt(laterToken, first.requestId)).outcomes[0];
  assert.equal(closedReceipt.resultSummary.scoreAvailable, true);
  assert.equal(closedReceipt.resultSummary.score.targetsScored, 1);
  assert.equal(closedReceipt.resultSummary.score.scale, "ordinal_0_4");
  assert.equal(feedback[0]?.closed, false);
  const next = await post(laterToken, `${study.title}结合闭合误差，下一步计划继续强化`, { goalId: goal.id });
  assert.equal(next.decision.outcomes[0]?.status, "queued");
  assert.equal(next.decision.outcomes[0]?.reason, "closed_feedback");
  assert.equal(feedback[1]?.closed, true);
  assert.equal(feedback[1]?.score.targetsScored, 1);
  assert.equal(feedback[1]?.modelVersion, "0.1.0");
  const historical = (await getReceipt(laterToken, first.requestId)).outcomes[0];
  assert.equal(historical.jobStatus, "DONE");
  assert.deepEqual(historical.resultSummary, closedReceipt.resultSummary);
  const revoked = await revokeFitConsent(request("/api/v1/quant/model-ai-consent", laterToken, { granted: false }, "PUT"));
  assert.equal(revoked.status, 200);
  const unavailable = (await getReceipt(laterToken, first.requestId)).outcomes[0];
  assert.equal(unavailable.jobStatus, "DONE");
  assert.equal(unavailable.resultSummary.status, "UNAVAILABLE");
  assert.equal(unavailable.resultSummary.forecastAvailable, false);
  assert.equal(unavailable.resultSummary.scoreAvailable, false);
});

test("B09 AI copies decide and reaches real Worker Rust with a redacted decision receipt", { timeout: 60_000 }, async (t) => {
  const user = await owner(t);
  const study = await seedInterventionAssistantEvidence(user.id);
  mockProvider(t, ({ structuredDecision }) => {
    const candidate = structuredDecision.candidates.find((row) =>
      row.capabilityRef.includes("intervention-rule-v1")
    );
    if (!candidate) return [noAction];
    const capability = structuredDecision.capabilities.find((row) => row.ref === candidate.capabilityRef)!;
    return [{ ...propose(candidate, "goal_alignment"), stage: capability.stage }];
  }, [user.id, study.controlId, study.obstacleId, "private-b09-control", "private-b09-obstacle"]);

  const posted = await post(user.token, "根据阅读障碍给出受控干预研究建议", { goalId: study.goal.id });
  const queued = posted.decision.outcomes[0];
  assert.ok(queued?.status === "queued", JSON.stringify(posted.decision));
  assert.equal(queued.targetRef, study.habitId);
  const pending = await db.modelFitJob.findUniqueOrThrow({ where: { id: queued.jobId } });
  assert.equal(pending.jobType, "intervention_rule");
  assert.equal(pending.requestSource, "intervention_request");
  assert.equal(pending.subjectId, study.habitId);
  assert.equal((pending.inputPayload as any).stage, "decide");

  const completed = await runWorkerInProcess();
  const decided = await db.modelFitJob.findUniqueOrThrow({ where: { id: queued.jobId } });
  assert.equal(completed.completed, 1, JSON.stringify({ completed, error: decided.lastError }));
  assert.equal(decided.status, "DONE");
  assert.equal(decided.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
  const execution = (decided.result as any).executions[0];
  assert.equal(execution.result.stage, "decide");
  assert.equal(execution.result.output.decision, "recommend");
  assert.equal(execution.result.output.selectedCandidateId, "task_decomposition");
  assert.equal(execution.result.output.adoptionAllowed, false);

  const receipt = (await getReceipt(user.token, posted.requestId)).outcomes[0];
  assert.equal(receipt.jobStatus, "DONE");
  assert.equal(receipt.resultSummary.score, null);
  assert.equal(receipt.resultSummary.scoreAvailable, false);
  assert.equal(receipt.resultSummary.decision.decision, "recommend");
  assert.equal(receipt.resultSummary.decision.selectedCandidateId, "task_decomposition");
  assert.equal(receipt.resultSummary.causalClaim, false);
  const serialized = JSON.stringify(receipt);
  for (const privateField of [
    "inputPayload", "requestText", "responseText", "private-b09", study.controlId, study.obstacleId
  ]) assert.equal(serialized.includes(privateField), false);
  assert.equal((await db.goal.findUniqueOrThrow({ where: { id: study.goal.id } })).revision, study.goal.revision);
  assert.equal(await db.habitEvent.count({ where: { habitId: study.habitId } }), 0);

  const revoked = await revokeFitConsent(request("/api/v1/quant/model-ai-consent", user.token, { granted: false }, "PUT"));
  assert.equal(revoked.status, 200);
  const unavailable = (await getReceipt(user.token, posted.requestId)).outcomes[0];
  assert.equal(unavailable.resultSummary.status, "UNAVAILABLE");
  assert.equal(unavailable.resultSummary.decision, undefined);
});

test("B05 and B07 omit candidates when calibration, dose or independent tests are missing", async (t) => {
  const contextOwner = await owner(t);
  const contextGoal = await db.goal.create({
    data: { userId: contextOwner.id, title: "情境校准缺口", goalType: "simple", progressMode: "open", status: "ACTIVE" }, select: { id: true }
  });
  await db.goalLink.create({ data: { goalId: contextGoal.id, targetType: "ability", targetId: "thinking" } });
  const contextRequest = await prepareAssistantDecision(db, {
    ownerId: contextOwner.id, message: "复核思考情境", habits: [],
    goals: [{ id: contextGoal.id, title: "情境校准缺口", status: "ACTIVE", revision: 0 }], selectedGoalId: contextGoal.id
  });
  assert.equal(contextRequest.candidates.some((row) => row.capabilityRef.includes("ability-context-v1")), false);
  assert.equal(contextRequest.unavailable.find((row) => row.capabilityRef.includes("ability-context-v1"))?.reason,
    "calibration_unavailable");

  const learningOwner = await owner(t);
  const learning = await seedLearningAssistantEvidence(learningOwner.id);
  const learningGoal = await db.goal.create({
    data: { userId: learningOwner.id, title: "学习证据缺口", goalType: "learning", progressMode: "open", status: "ACTIVE" }, select: { id: true }
  });
  await db.goalLink.create({ data: { goalId: learningGoal.id, targetType: "work_evidence", targetId: learning.linkedEvidenceId } });
  const linked = await db.workEvidence.findUniqueOrThrow({ where: { id: learning.linkedEvidenceId }, select: { context: true } });
  const original = linked.context as Record<string, unknown>;
  const { dose: _dose, ...withoutDose } = original;
  await db.workEvidence.update({ where: { id: learning.linkedEvidenceId }, data: { context: withoutDose } });
  const prepareLearning = () => prepareAssistantDecision(db, {
    ownerId: learningOwner.id, message: "复核学习保持", habits: [],
    goals: [{ id: learningGoal.id, title: "学习证据缺口", status: "ACTIVE", revision: 0 }], selectedGoalId: learningGoal.id
  });
  assert.equal((await prepareLearning()).candidates.some((row) => row.capabilityRef.includes("learning-dual-v1")), false);
  await db.workEvidence.update({ where: { id: learning.linkedEvidenceId }, data: { context: original } });
  await db.workEvidence.updateMany({
    where: { userId: learningOwner.id, taskId: learning.taskId, behaviorLevel: { not: null } },
    data: { assistanceLevel: "guided", independentContribution: false }
  });
  assert.equal((await prepareLearning()).candidates.some((row) => row.capabilityRef.includes("learning-dual-v1")), false);
  assert.equal(await db.modelFitJob.count({ where: { userId: { in: [contextOwner.id, learningOwner.id] } } }), 0);
});

test("a corrected B07 evidence revision invalidates the selected candidate before enqueue", async (t) => {
  const user = await owner(t);
  const learning = await seedLearningAssistantEvidence(user.id);
  const goal = await db.goal.create({
    data: { userId: user.id, title: "学习修订门禁", goalType: "learning", progressMode: "open", status: "ACTIVE" }, select: { id: true }
  });
  await db.goalLink.create({ data: { goalId: goal.id, targetType: "work_evidence", targetId: learning.linkedEvidenceId } });
  const request = await prepareAssistantDecision(db, {
    ownerId: user.id, message: "复核学习保持", habits: [],
    goals: [{ id: goal.id, title: "学习修订门禁", status: "ACTIVE", revision: 0 }], selectedGoalId: goal.id
  });
  const candidate = request.candidates.find((row) => row.capabilityRef.includes("learning-dual-v1"))!;
  assert.ok(candidate);
  await db.workEvidence.update({
    where: { id: learning.linkedEvidenceId }, data: { revision: { increment: 1 } }
  });
  const executed = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${user.id}::uuid FOR UPDATE`;
    return executeAssistantDecision(tx, {
      ownerId: user.id, request,
      proposal: parseProposedDecision([{
        kind: "request_research", capabilityRef: candidate.capabilityRef, targetRef: candidate.targetRef,
        revision: candidate.revision, stage: "select", reason: "relevant_evidence"
      }]),
      capabilities: request.capabilities, model: "controlled-test", reply: "ok", message: "复核学习保持",
      intent: "chat", wrote: false, followUp: null
    });
  });
  assert.equal(executed.decision.outcomes[0]?.reason, "stale_revision");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
});
