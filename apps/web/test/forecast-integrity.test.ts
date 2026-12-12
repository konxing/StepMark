import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "../src/generated/prisma/client";
import { reviewNaturalAbilityAssessment } from "../src/server/ability-assessment";
import { createGrowthPractice } from "../src/server/growth-practice";
import { createPracticeRow, readPracticePrediction, settlePracticePrediction } from "../src/server/growth-practice-store";

const scope = { userId: "00000000-0000-4000-8000-000000000090", id: "00000000-0000-4000-8000-000000000091" };
const forecast = "发货前，我独立根据过去十单中八单准时的记录，估计这单在12月3日中午前送达的概率是80%。";
const issued = new Date("2026-12-01T04:00:00Z");
const due = new Date("2026-12-03T04:00:00Z");

test("one pre-recorded forecast, three outcomes: settlement only changes resolution and revision", async () => {
  let row: Record<string, unknown> | null = null;
  const db = { growthPractice: {
    findUnique: async () => row,
    createMany: async ({ data }: { data: object }) => {
      row = { ...scope, ...data, revision: 0 };
      return { count: 1 };
    },
    findUniqueOrThrow: async () => row,
    findFirst: async () => row,
    updateManyAndReturn: async ({ data }: { data: object }) => [{ ...row, ...data, revision: 1 }]
  } } as unknown as Parameters<typeof createPracticeRow>[0];
  const plan = createGrowthPractice.parse({
    requestId: scope.id, dimension: "prediction", title: "到货预测", question: "能否准时到货？",
    nextAction: forecast, successCriteria: "查看签收时间",
    prediction: { event: "准时到货", probability: 0.8, deadline: due.toISOString(), check: "核对签收时间" }
  });
  await assert.rejects(createPracticeRow(db, scope.userId, plan, due), { code: "PRACTICE_PREDICTION_DEADLINE_PAST" });
  const { practice } = await createPracticeRow(db, scope.userId, plan, issued);
  const original = { ...plan.prediction, issuedAt: issued.toISOString(), previous: [], resolution: null };
  assert.deepEqual(practice.prediction, original);
  const early = { outcome: "occurred", evidence: "已签收" } as const;
  await assert.rejects(settlePracticePrediction(db, scope, 0, early, issued), { code: "PRACTICE_PREDICTION_NOT_DUE" });
  for (const [outcome, evidence, expected] of [
    ["occurred", "已签收", 0.04], ["did_not_occur", "已逾期", 0.64], ["unknown", "暂无记录", null]
  ] as const) {
    const resolved = await settlePracticePrediction(db, scope, 0, { outcome, evidence }, due);
    const resolution = readPracticePrediction(resolved.prediction)?.resolution;
    assert.ok(resolution);
    assert.equal(resolution.outcome, outcome);
    assert.equal(resolution.brier === null ? null : Number(resolution.brier.toFixed(2)), expected);
    assert.deepEqual(resolved, { ...practice, revision: 1, prediction: { ...original, resolution } });
  }
  row = { ...practice, prediction: null, reflection: "事后复盘时我才写下这个概率。" };
  await assert.rejects(settlePracticePrediction(db, scope, 0, early, due), { code: "PRACTICE_PREDICTION_NOT_ISSUED" });
});

function memoryAdmission() {
  const tx = {
    $executeRaw: async () => 0,
    $queryRaw: async (strings: TemplateStringsArray) => strings.join("").includes("clock_timestamp")
      ? [{ at: new Date() }] : [{ total: 0, background: 0 }],
    rateLimitBucket: { upsert: async () => ({ hits: 1 }), create: async () => ({}),
      deleteMany: async () => ({ count: 1 }), updateMany: async () => ({ count: 1 }) }
  };
  return { $transaction: async (run: (transaction: typeof tx) => unknown) => run(tx) } as unknown as PrismaClient;
}

test("offline review keeps a fixed process proposal independent of outcome and rejects hindsight", async (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  process.env = { AI_ASSISTANT_PROVIDER: "deepseek", AI_ASSISTANT_API_KEY: "offline-replay-only",
    AI_ASSISTANT_MODEL: "deepseek-flash", STEPMARK_USE_SYSTEM_PROXY: "0" };
  let quote = forecast;
  const transport = t.mock.method(globalThis, "fetch", async () => {
    const proposal = { sourceIndex: 0, abilityCode: "prediction", subdimension: "probability_estimation",
      referenceScope: "reasoning_under_uncertainty", taskContext: "forecast", level: 3, difficulty: "moderate",
      assistance: "independent", assistanceEvidence: quote, contribution: quote, evidenceTier: "traceable_process",
      support: [{ excerpt: quote, criterion: "给出概率依据" }], limitations: [] };
    const content = JSON.stringify({ assessments: [proposal], practice: null });
    return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] });
  });
  async function review(actionQuote: string, outcomeQuote: string | null, excerpt: string) {
    quote = excerpt;
    const result = await reviewNaturalAbilityAssessment(memoryAdmission(), {
      userId: scope.userId, source: { id: scope.id, revision: 0, taskId: "forecast", observedOn: issued,
        reportDay: "2026-12-01", domain: "prediction", actionQuote, outcomeQuote },
      occursOn: "2026-12-01", materials: [], statedAssistance: "independent", statedDifficulty: "moderate",
      practice: null, clock: { timezoneOffsetMinutes: 480 }
    }, { signal: AbortSignal.timeout(5000) });
    assert.ok(result);
    return result;
  }
  const hit = await review(forecast, "中午前已签收。", forecast);
  const miss = await review(forecast, "下午才签收。", forecast);
  assert.equal(hit.assessments[0]?.level, 3);
  assert.deepEqual(hit.assessments, miss.assessments);
  const late = "我独立根据过去十单中八单准时的记录，估计这单准时到货的概率是80%。";
  for (const item of [
    await review("我独立核对了签收时间。", late, late),
    await review("事后才补写了以下解释。" + late, null, late)
  ]) {
    assert.equal(item.assessments.length, 0);
    assert.equal(item.assessmentNotice?.code, "ungrounded_performance");
  }
  assert.equal(transport.mock.callCount(), 4);
});
