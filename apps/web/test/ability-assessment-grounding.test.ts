import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { PrismaClient } from "../src/generated/prisma/client";
import { reviewNaturalAbilityAssessment } from "../src/server/ability-assessment";

type RecordedCall = {
  caseId: string;
  repeat: number;
  provider: { request: { messages: { role: string; content: string }[] }; response: unknown };
};
const batch = JSON.parse(readFileSync(new URL("../../../docs/validation/scoring-accuracy-round1/real-ai-batch-002/results.json", import.meta.url), "utf8")) as {
  calls: RecordedCall[];
};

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

test("offline review rejects unsupported performance and clipped independence claims but keeps actual zeroes", async t => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  process.env = { NODE_ENV: "test", AI_ASSISTANT_PROVIDER: "deepseek", AI_ASSISTANT_API_KEY: "offline-replay-only",
    AI_ASSISTANT_MODEL: "deepseek-flash", STEPMARK_USE_SYSTEM_PROXY: "0" };
  const actual = "我独立比较了两次读数，并用均值替代极值来排除单点噪声";
  let contribution = actual, excerpt = actual, assistanceEvidence = actual, assistance = "independent";
  t.mock.method(globalThis, "fetch", async () => {
    const content = JSON.stringify({ assessments: [{ sourceIndex: 0, abilityCode: "thinking", subdimension: "logical_reasoning",
      referenceScope: "problem_solving", taskContext: "analysis", level: 0, difficulty: "moderate", assistance,
      assistanceEvidence, contribution, evidenceTier: "traceable_process", support: [{ excerpt, criterion: "比较依据" }], limitations: [] }] });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  });
  async function assess(actionQuote: string) {
    const result = await reviewNaturalAbilityAssessment(memoryAdmission(), {
      userId: "owner", source: { id: "source", revision: 0, taskId: "test", observedOn: new Date("2026-12-01"),
        reportDay: "2026-12-01", domain: "thinking", actionQuote, outcomeQuote: null },
      occursOn: "2026-12-01", materials: [], statedAssistance: null, statedDifficulty: null, practice: null, clock: {}
    }, { signal: AbortSignal.timeout(5000) });
    assert.ok(result);
    return result.assessments.map(item => item.level);
  }
  assert.deepEqual(await assess(actual), [0]);
  assistanceEvidence = "独立完成";
  contribution = excerpt = "我比较了两次读数，并用均值替代极值来排除单点噪声";
  assert.deepEqual(await assess("这不是我独立完成的。" + contribution), []);
  assistanceEvidence = contribution = actual;
  excerpt = "我推导出设备误差的上界";
  assert.deepEqual(await assess(actual + "。明天如果" + excerpt + "，就继续测量。"), []);
  contribution = excerpt = assistanceEvidence = "我独立完成了这项任务。";
  assert.deepEqual(await assess(contribution), []);
  contribution = excerpt = assistanceEvidence = "我今天独立完成了这项任务。";
  assert.deepEqual(await assess(contribution), []);
  contribution = excerpt = actual;
  assistance = "ai_assisted";
  assistanceEvidence = "使用 AI 辅助";
  assert.deepEqual(await assess("我没有使用 AI 辅助。" + actual), []);
  assistanceEvidence = "使用 ChatGPT 辅助";
  assert.deepEqual(await assess("我没有" + assistanceEvidence + "。" + actual), []);
  assistance = "tool_assisted";
  assistanceEvidence = "借助了工具";
  assert.deepEqual(await assess("我并未" + assistanceEvidence + "。" + actual), []);
  assert.deepEqual(await assess("我确实" + assistanceEvidence + "。" + actual), [0]);
});

test("offline production review replays all nine untouched batch-002 provider responses", async (t) => {
  assert.equal(batch.calls.length, 9);
  const keys = ["AI_ASSISTANT_PROVIDER", "AI_ASSISTANT_API_KEY", "AI_ASSISTANT_MODEL", "STEPMARK_USE_SYSTEM_PROXY", "HTTPS_PROXY", "https_proxy"] as const;
  const old = new Map(keys.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  process.env.AI_ASSISTANT_PROVIDER = "deepseek";
  process.env.AI_ASSISTANT_API_KEY = "offline-replay-only";
  process.env.AI_ASSISTANT_MODEL = "deepseek-flash";
  process.env.STEPMARK_USE_SYSTEM_PROXY = "0";
  process.env.HTTPS_PROXY = "";
  process.env.https_proxy = "";
  try {
    for (const row of batch.calls) {
      await t.test(`${row.caseId} repeat ${row.repeat}`, async () => {
        const userMessage = row.provider.request.messages.find(({ role }) => role === "user");
        assert.ok(userMessage);
        const request = JSON.parse(userMessage.content) as { sources: [{ occursOn: string; domain: string;
          action: string; result: string | null; materials: string[]; statedAssistance: null; statedDifficulty: "moderate" }] };
        const source = request.sources[0];
        let intercepted = 0;
        globalThis.fetch = async (url, options) => {
          assert.equal(String(url), "https://api.deepseek.com/chat/completions");
          const current = JSON.parse(String(options?.body)) as { messages: { role: string; content: string }[] };
          const currentInput = JSON.parse(current.messages.find(({ role }) => role === "user")!.content) as { sources: unknown[] };
          assert.deepEqual(currentInput.sources, request.sources);
          intercepted++;
          return Response.json(row.provider.response);
        };
        const review = await reviewNaturalAbilityAssessment(memoryAdmission(), {
          userId: "00000000-0000-4000-8000-000000000090",
          source: { id: "00000000-0000-4000-8000-000000000091", revision: 0, taskId: row.caseId,
            observedOn: new Date(source.occursOn), reportDay: source.occursOn, domain: source.domain,
            actionQuote: source.action, outcomeQuote: source.result },
          occursOn: source.occursOn, materials: source.materials, statedAssistance: source.statedAssistance,
          statedDifficulty: source.statedDifficulty, practice: null, clock: { timezoneOffsetMinutes: 480 }
        }, { signal: AbortSignal.timeout(5000) });
        assert.equal(intercepted, 1, "one intercepted transport call; no provider network connection");
        assert.ok(review);
        const assessment = review.assessments.find((item) => item.abilityCode === "thinking" && item.subdimension === "hypothesis_testing");
        if (row.caseId === "ownership-unknown") {
          assert.equal(assessment, undefined);
          assert.equal(review.assessmentNotice?.code, "hypothesis_attribution_pending");
        } else {
          assert.ok(assessment, JSON.stringify({ notice: review.assessmentNotice, issues: review.assessmentIssues }));
          assert.equal(assessment.assistance, row.caseId === "ai-hypothesis-user-verification" ? "ai_assisted" : "independent");
          const original = row.provider.response as { choices: [{ message: { content: string } }] };
          const raw = JSON.parse(original.choices[0].message.content) as { assessments: { abilityCode: string; subdimension: string; level: number }[] };
          assert.equal(assessment.level, raw.assessments.find((item) => item.abilityCode === "thinking" && item.subdimension === "hypothesis_testing")?.level);
          for (const stage of ["hypothesis", "comparison", "conclusion"] as const) {
            const citation: NonNullable<typeof assessment.hypothesisAttribution>[typeof stage] | undefined =
              assessment.hypothesisAttribution?.[stage];
            assert.ok(citation?.sourceSpan);
            assert.equal(source.action.slice(citation.sourceSpan.start, citation.sourceSpan.end), citation.excerpt);
            assert.ok(citation.modelExcerpt && citation.excerpt?.includes(citation.modelExcerpt));
          }
        }
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      const value = old.get(key);
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
