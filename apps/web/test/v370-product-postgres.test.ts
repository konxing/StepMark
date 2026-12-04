import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import test, { after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { GET, POST } from "../src/app/api/v1/assistant/route";
import { PATCH as revokeNote } from "../src/app/api/v1/habits/[id]/reflections/[reflectionId]/route";
import { acquireAiAdmission, AiCapacityError } from "../src/server/ai-admission";
import { readAbilityEvidenceStates } from "../src/server/ability-evidence";
import { prepareAssistantGrowth } from "../src/server/assistant-growth-application";
import { assistantRequestSchema } from "../src/server/assistant-request";
import { getDb } from "../src/server/db";
import { createPracticeRow, readPracticePrediction, settlePracticePrediction } from "../src/server/growth-practice-store";
import { enqueuePendingHabitAnnotations } from "../src/server/habit-reflection-jobs";
import { processModelFitJobs } from "../src/server/model-fit-queue";
import { acquireModelFitWorkerSingleton } from "../src/server/model-fit-worker-singleton";
import { hashToken, issueSession } from "../src/server/security";
import { WORK_EVIDENCE_RUBRIC } from "../src/server/work-evidence";
import { retainStatedContextValues } from "../src/server/work-evidence-context";

const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
const url = process.env.DATABASE_URL === process.env.DIRECT_URL ? URL.parse(process.env.DATABASE_URL ?? "") : null;
assert.ok(scratch && basename(scratch).startsWith("stepmark-v32-pg-") && url?.protocol === "postgresql:" &&
  url.hostname === "127.0.0.1" && url.port && url.pathname === "/postgres", "requires the isolated PostgreSQL wrapper");
after(() => getDb().$disconnect());

const origin = "http://localhost:3000";
const path = "/api/v1/assistant";
function request(token: string, body?: unknown, requestId?: string) {
  return new NextRequest(origin + path + (requestId ? `?requestId=${requestId}` : ""), {
    method: body ? "POST" : "GET", headers: { origin, authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

async function owner(t: TestContext) {
  const { id } = await getDb().user.create({ data: {}, select: { id: true } });
  t.after(() => getDb().user.delete({ where: { id } }).then(() => {}));
  return id;
}

function env(t: TestContext, values: Record<string, string>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("owner's historical retrieval reaches beyond the latest 64 entries without crowding out independent evidence", async (t) => {
  const db = getDb();
  const userId = await owner(t);
  const outsider = await owner(t);
  const reportDay = new Date().toISOString().slice(0, 10);
  const historicalDate = new Date("2025-04-18");
  const quote = "我核对了离心泵振动谱和报警记录";
  const common = { userId, domain: "observation", rubric: WORK_EVIDENCE_RUBRIC, stage: 1, reportDay, modelId: "synthetic" };
  const historical = await db.workEvidence.create({ data: { ...common, actionQuote: quote, digest: randomUUID(),
    createdAt: historicalDate, observedOn: historicalDate } });
  const foreign = await db.workEvidence.create({ data: { ...common, userId: outsider, actionQuote: quote, digest: randomUUID(),
    createdAt: historicalDate, observedOn: historicalDate } });
  const assessment = { ...common, rubric: "synthetic-independent-rubric", abilityCode: "observation",
    createdAt: historicalDate, actionQuote: "独立重复验证结果", reviewStatus: "system_verified", behaviorLevel: 3,
    assistanceLevel: "independent", taskDifficulty: "moderate", independentContribution: true, subdimension: "verification" };
  await db.workEvidence.createMany({ data: Array.from({ length: 524 }, (_, i) => ({
    ...common, actionQuote: `我整理了第 ${i} 号普通会议材料`, digest: randomUUID()
  })) });
  await db.workEvidence.createMany({ data: [
    { ...assessment, taskId: "known-time", digest: randomUUID(), observedOn: historicalDate },
    { ...assessment, taskId: "unknown-time", digest: randomUUID() },
    { ...assessment, taskId: "assisted", digest: randomUUID(), assistanceLevel: "ai_assisted" },
    { ...assessment, taskId: "pending", digest: randomUUID(), reviewStatus: "provisional" },
    { ...assessment, userId: outsider, taskId: "foreign", digest: randomUUID() }
  ] });
  const base = { message: `补充2025-04-18的记录，${quote}，结果确认固定件松动`, localDate: reportDay,
    timeZone: "Asia/Shanghai", recordGrowthEvidence: true, growthEvidenceScope: "history-v1", consentToAI: true,
    consentUserId: userId, requestId: randomUUID() };
  const prepared = await prepareAssistantGrowth(db, userId, assistantRequestSchema.parse(base));
  assert.equal(prepared.prompt!.candidates[0]!.id, historical.id);
  assert.ok(prepared.prompt!.candidates.length <= 12);
  assert.ok(Buffer.byteLength(JSON.stringify(prepared.prompt!.candidates)) <= 8192);
  assert.ok(!prepared.prompt!.candidates.some(({ id }) => id === foreign.id));
  const selected = await prepareAssistantGrowth(db, userId, assistantRequestSchema.parse({
    ...base, message: "这是我要补充的旧记录，结果确认固定件松动", growthEvidenceTarget: { id: historical.id, revision: 0 }
  }));
  assert.deepEqual(selected.prompt!.candidates.map(({ id }) => id), [historical.id]);
  const stale = await prepareAssistantGrowth(db, userId, assistantRequestSchema.parse({
    ...base, growthEvidenceTarget: { id: historical.id, revision: 1 }
  }));
  assert.equal(stale.ground({ growthEvidence: [{ op: "no_action" }], comB: null }).growthEvidence?.needsConfirmation, true);
  const measured = (await readAbilityEvidenceStates(db, userId, Date.now())).find(({ abilityCode }) => abilityCode === "observation")!;
  assert.equal(measured.evidenceCount, 2);
  assert.equal(measured.provisionalCount, 1);
  assert.equal(measured.assistedCount, 1);
  assert.equal(measured.trend, "unknown", "untimed performance must not make a time trend");
});

test("chat suggests one practice and links authorized feedback only when the owner confirms", { timeout: 20_000 }, async (t) => {
  env(t, { AI_ASSISTANT_PROVIDER: "deepseek", AI_ASSISTANT_API_KEY: "synthetic-no-network", AI_ASSISTANT_MODEL: "deepseek-flash" });
  const userId = await owner(t);
  const other = await owner(t);
  const token = (await issueSession(userId, "WECHAT")).token;
  const otherToken = (await issueSession(other, "WECHAT")).token;
  const db = getDb();
  let calls = 0;
  let prompt: Record<string, unknown> = {};
  let next: Record<string, unknown> = {};
  const question = "我排查泵站故障时容易先认定原因";
  const plan = { dimension: "thinking", title: "泵站排障", question, nextAction: "先列两个不同假设",
    successCriteria: "用独立日志排除其中一个假设" };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(new URL(input).hostname, "api.deepseek.com");
    const request = JSON.parse(String(init.body));
    assert.equal(request.model, "deepseek-flash");
    prompt = JSON.parse(request.messages[1].content);
    calls++;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
      intent: "chat", habitId: null, title: null, action: null, cue: null, status: null, when: null,
      initiationLevel: null, confidence: 0, quote: null, reply: "可以核对两种假设的日志。", ...next
    }) } }] });
  });
  const base = { consentToAI: true, consentUserId: userId, localDate: new Date().toISOString().slice(0, 10), timeZone: "UTC" };
  const send = async (extra: object) => POST(request(token, { ...base, requestId: randomUUID(), message: question, ...extra }));
  next = { practice: { op: "suggest", basisQuote: question, plan } };
  const ordinary = await send({});
  assert.equal(ordinary.status, 200);
  assert.equal((await ordinary.json()).practiceProposal, undefined);
  assert.equal(prompt.practiceContext, undefined);
  assert.equal(prompt.personalGrowthContext, undefined);
  const refusal = await send({ message: "请不要推荐实践，我排查泵站故障时容易先认定原因", practiceScope: "conversation-v1" });
  assert.equal(refusal.status, 200);
  assert.equal((await refusal.json()).practiceProposal, undefined);
  const offered = await send({ practiceScope: "conversation-v1", personalGrowthContext: "summary-v1" });
  assert.equal(offered.status, 200);
  const { practiceProposal } = await offered.json();
  assert.ok(practiceProposal?.id);
  assert.equal(await db.growthPractice.count({ where: { userId } }), 0);
  const confirm = (proposal: typeof practiceProposal, complete = false) => ({
    consentToAI: true, consentUserId: userId, confirmPractice: true, requestId: proposal.id, proof: proposal.proof, complete
  });
  assert.equal((await POST(request(otherToken, { ...confirm(practiceProposal), consentUserId: other }))).status, 409);
  const responses = await Promise.all([POST(request(token, confirm(practiceProposal))), POST(request(token, confirm(practiceProposal)))]);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  const [{ practice }, replay] = await Promise.all(responses.map((response) => response.json()));
  assert.equal(replay.practice.id, practice.id);
  assert.equal((await POST(request(token, confirm(practiceProposal, true)))).status, 409);
  assert.equal((await GET(request(token, undefined, practiceProposal.id))).status, 200);
  assert.equal(calls, 3);
  const quote = "我核对了泵站的报警日志并排除了过热";
  const assistanceQuote = "借助AI提示后我独立完成";
  next = {
    growthEvidence: [{ op: "create", domain: "thinking", actionQuote: quote }],
    practice: { op: "feedback", practice: { id: practice.id, revision: practice.revision }, quote, assistanceQuote }
  };
  const reported = await send({ message: `${quote}。${assistanceQuote}。`, practiceScope: "conversation-v1",
    selectedPractice: { id: practice.id, revision: practice.revision }, recordGrowthEvidence: true, growthEvidenceScope: "history-v1" });
  assert.equal(reported.status, 200);
  const result = await reported.json();
  assert.equal(result.workEvidenceAdded, 1);
  assert.equal(result.practiceProposal.evidence.id, result.growthEvidence.entries[0].id);
  const saved = await POST(request(token, confirm(result.practiceProposal, true)));
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).practice.assistance, "ai_assisted");
  const stored = await db.workEvidence.findUniqueOrThrow({ where: { id: result.practiceProposal.evidence.id } });
  assert.equal(stored.revision, 1);
  assert.equal(stored.independentContribution, false);
  assert.equal(stored.behaviorLevel, null);
  assert.equal(await db.growthPractice.count({ where: { userId } }), 1);
  assert.equal(calls, 4);
  await db.session.updateMany({ where: { tokenHash: hashToken(token) }, data: { revokedAt: new Date() } });
  assert.equal((await POST(request(token, confirm(result.practiceProposal, true)))).status, 401);
});

test("predictions freeze event and odds before the deadline and preserve unknown and corrected settlements", async (t) => {
  const db = getDb();
  const userId = await owner(t);
  const before = new Date("2026-10-01T11:00:00Z");
  const after = new Date("2026-10-01T13:00:00Z");
  const plan = { requestId: randomUUID(), dimension: "prediction" as const, title: "预测合成维修任务",
    question: "维修能否准时完成？", nextAction: "按时查看任务", successCriteria: "以完工记录核对",
    prediction: { event: "维修任务完成", probability: 0.75, deadline: "2026-10-01T12:00:00.000Z", check: "查验完工时间" } };
  const { practice } = await createPracticeRow(db, userId, plan, before);
  const scope = { userId, id: practice.id };
  await assert.rejects(createPracticeRow(db, userId, { ...plan, prediction: { ...plan.prediction, probability: 1 } }, before), /REQUEST_REUSED/);
  await assert.rejects(createPracticeRow(db, userId, { ...plan, requestId: randomUUID() }, after), /DEADLINE_PAST/);
  await assert.rejects(settlePracticePrediction(db, scope, 0, { outcome: "occurred", evidence: "提前宣称结果" }, before), /NOT_DUE/);
  const unknown = await settlePracticePrediction(db, scope, 0, { outcome: "unknown", evidence: "完工日志缺失" }, after);
  assert.equal(readPracticePrediction(unknown.prediction)!.resolution!.brier, null);
  await assert.rejects(settlePracticePrediction(db, scope, 0, { outcome: "occurred", evidence: "补到完工日志" }, after), /CHANGED/);
  const corrected = await settlePracticePrediction(db, scope, 1, { outcome: "occurred", evidence: "补到完工日志" }, after);
  const forecast = readPracticePrediction(corrected.prediction)!;
  assert.equal(forecast.resolution!.brier, 0.0625);
  assert.equal(forecast.resolution!.source, "self_report");
  assert.equal(forecast.previous[0]!.outcome, "unknown");
  assert.equal(forecast.deadline, plan.prediction.deadline);
  assert.equal(forecast.probability, 0.75);
});

test("shared API budget reserves a foreground opportunity and refunds calls that did not start", async (t) => {
  env(t, { AI_MAX_CONCURRENT: "2", AI_MAX_BACKGROUND: "1", AI_MAX_CALLS_PER_DAY: "10000" });
  const db = getDb();
  const worker = await acquireModelFitWorkerSingleton(url!.toString());
  assert.ok(worker, "the real Worker singleton is held concurrently with admission");
  t.after(() => worker.release());
  const prior = (await db.rateLimitBucket.findMany({ where: { key: { startsWith: "ai-day-v1:" } } }))
    .reduce((sum, { hits }) => sum + hits, 0);
  const background = await acquireAiAdmission(db, "background");
  t.after(() => background.release());
  await assert.rejects(acquireAiAdmission(db, "background"), AiCapacityError);
  const foreground = await acquireAiAdmission(db, "foreground");
  t.after(() => foreground.release());
  await assert.rejects(acquireAiAdmission(db, "foreground"), AiCapacityError);
  foreground.admission.markSent(1000);
  await foreground.release();
  await background.release();
  const next = await acquireAiAdmission(db, "background");
  await next.release();
  const final = (await db.rateLimitBucket.findMany({ where: { key: { startsWith: "ai-day-v1:" } } }))
    .reduce((sum, { hits }) => sum + hits, 0);
  assert.equal(final, prior + 1);
});

test("the shared Worker finishes one approved note, fences revocation, and skips an interrupted paid attempt", { timeout: 20_000 }, async (t) => {
  const db = getDb();
  const userId = await owner(t);
  const note = "今天触发后几乎不用想就开始了";
  const habit = await db.habit.create({ data: { userId, title: "合成习惯", action: "打开工具箱" } });
  const token = (await issueSession(userId, "WECHAT")).token;
  const make = () => db.habitReflection.create({ data: { habitId: habit.id, note, aiConsent: true, aiStatus: "PENDING" } });
  let calls = 0;
  let paid = false;
  let cancelId: string | undefined;
  const habitAnnotation = async (_text: string, options?: { admission?: { markSent(timeoutMs: number): void }; beforeSend?: () => Promise<void> }) => {
    await options?.beforeSend?.();
    options?.admission?.markSent(1000);
    calls++;
    if (cancelId) {
      const response = await revokeNote(new NextRequest(`${origin}/api/v1/habits/${habit.id}/reflections/${cancelId}`, {
        method: "PATCH", headers: { origin, authorization: `Bearer ${token}` }
      }), { params: Promise.resolve({ id: habit.id, reflectionId: cancelId }) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).mayHaveBeenSentToProvider, true);
    }
    paid = true;
    return { level: 3 as const, confidence: 0.9, quote: note, modelId: "controlled", promptVersion: "habit-note-coding-v2" as const };
  };
  const run = () => processModelFitJobs(db, { batchSize: 12, jobConcurrency: 1, habitAnnotation });
  const one = await make();
  assert.equal(await enqueuePendingHabitAnnotations(db, 256), 1);
  assert.equal(await enqueuePendingHabitAnnotations(db, 256), 0);
  await run();
  assert.equal((await db.habitReflection.findUniqueOrThrow({ where: { id: one.id } })).aiStatus, "COMPLETED");
  assert.equal(calls, 1);
  assert.equal(paid, true);
  const revoked = await make();
  cancelId = revoked.id;
  await enqueuePendingHabitAnnotations(db, 256);
  await run();
  const row = await db.habitReflection.findUniqueOrThrow({ where: { id: revoked.id } });
  assert.equal(row.aiStatus, "DISABLED");
  assert.equal(row.aiLevel, null);
  cancelId = undefined;
  const interrupted = await make();
  await enqueuePendingHabitAnnotations(db, 256);
  await db.habitReflection.update({ where: { id: interrupted.id }, data: { aiStatus: "PROCESSING", reviewedAt: new Date() } });
  await run();
  assert.equal((await db.habitReflection.findUniqueOrThrow({ where: { id: interrupted.id } })).aiStatus, "FAILED");
  assert.equal(calls, 2);
});

test("health context values bind to the relevant phrase rather than an unrelated number", () => {
  const quote = "昨晚睡了五小时三十分钟，压力八分/10，运动四十分钟，下午三点半";
  const grounded = retainStatedContextValues({ quote, values: { sleepHours: 5.5, stress: 8, fatigue: 8,
    exerciseMinutes: 40, localTimeMinutes: 930 }, quotes: { sleepHours: "睡了五小时三十分钟", stress: "压力八分/10",
    fatigue: "压力八分/10", exerciseMinutes: "运动四十分钟", localTimeMinutes: "下午三点半" } });
  assert.deepEqual(grounded?.values, { sleepHours: 5.5, stress: 8, exerciseMinutes: 40, localTimeMinutes: 930 });
  assert.equal(retainStatedContextValues({ quote: "睡了五小时", values: { sleepHours: 5 } }, "我没睡了五小时"), null);
  assert.equal(retainStatedContextValues({ quote: "睡了五小时", values: { sleepHours: 5 } }, "睡了五小时，实际睡了六小时"), null);
});
