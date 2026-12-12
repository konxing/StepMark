import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { abilityGrowthRubricVersion, replayAbilityGrowth, type AbilityGrowthObservation } from "@stepmark/core";
import type { PrismaClient } from "../src/generated/prisma/client";
import { currentAbilityAssessmentProtocol } from "../src/server/ability-assessment-protocol";
import { conversationResponse } from "../src/server/assistant-conversation";

const now = new Date();
const day = (age: number) => new Date(+now - age * 86_400_000).toISOString().slice(0, 10);

function expressionSnapshot(level: 1 | 3) {
  const assessmentProtocolId = currentAbilityAssessmentProtocol("expression")!.id;
  const observations: AbilityGrowthObservation[] = Array.from({ length: 8 }, (_, i) => ({
    id: "review-" + i, taskId: "task-" + i, episodeKey: "episode-" + i, level,
    localDate: day(Math.floor(i / 2)), evidenceTier: "inspectable_artifact", subdimension: "accuracy",
    taskContext: i % 2 ? "writing" : "analysis", weeklyTaskForm: i % 2 ? "short_answer" : "multi_source_analysis",
    rubricVersion: abilityGrowthRubricVersion, assessmentProtocolId, referenceScope: "written_communication",
    difficulty: "moderate", assistance: "independent", independentContribution: true, reviewStatus: "ai_reviewed"
  }));
  const growth = replayAbilityGrowth({ abilityCode: "expression", throughDate: day(0), observations, practices: [] });
  return { subjectId: "expression", state: { formatVersion: 1, growth, assessmentProtocolId,
    modelVersion: growth.modelVersion, catalogVersion: growth.catalogVersion, recentEvidence: [], clock: {} } };
}

type Account = { id: string; cue: string; completed: number; level: 1 | 3 };
type Lookup = { where: { userId: string; id?: { in: string[] } } };

function accountDb(account: Account, requestId: string) {
  const habit = { id: randomUUID(), title: "每日阅读", cue: account.cue, action: "读两页",
    associations: [], reflections: [], reviewEnabled: false };
  const checkReceipt = ({ where }: { where: unknown }) =>
    assert.deepEqual(where, { userId_requestId: { userId: account.id, requestId } });
  const ownedEmpty = async ({ where }: Lookup) => { assert.equal(where.userId, account.id); return []; };
  let saved: unknown;
  const db = {
    $transaction: async (run: (tx: unknown) => unknown) => run(db),
    $executeRaw: async () => 0,
    rateLimitBucket: { upsert: async () => ({ hits: 1 }), create: async () => ({}), deleteMany: async () => ({ count: 1 }) },
    assistantAction: {
      findUnique: async (args: { where: unknown }) => { checkReceipt(args); return saved; },
      findUniqueOrThrow: async (args: { where: unknown }) => { checkReceipt(args); assert.ok(saved); return saved; },
      findMany: ownedEmpty,
      createMany: async ({ data }: { data: { userId: string; requestId: string; intent: string } }) => {
        assert.equal(data.userId, account.id);
        assert.equal(data.requestId, requestId);
        assert.equal(data.intent, "conversation");
        saved = data;
        return { count: 1 };
      }
    },
    modelVersion: { findUnique: async () => null },
    modelFitJob: { findMany: ownedEmpty, createMany: async () => assert.fail("profile inquiries must not enqueue analysis") },
    habit: { findMany: async ({ where }: Lookup) => {
      assert.equal(where.userId, account.id);
      if (where.id) assert.deepEqual(where.id.in, [habit.id]);
      return [habit];
    } },
    $queryRaw: async (parts: TemplateStringsArray, ...params: unknown[]) => {
      const sql = parts.join("?");
      if (sql.includes("clock_timestamp")) return [{ at: now }];
      if (sql.includes("RateLimitBucket")) return [{ total: 0, background: 0 }];
      if (sql.includes("QuantStateSnapshot")) {
        assert.equal(params[0], account.id);
        return [expressionSnapshot(account.level)];
      }
      assert.match(sql, /HabitEvent/u);
      const ids = params[parts.findIndex(part => part.includes('"habitId" IN ('))] as { values: string[] };
      assert.deepEqual(ids.values, [habit.id]);
      const counts = { eligible: 9, completed: account.completed };
      return [{ habitId: habit.id, ...counts, recentGroups: [counts], lastCompletedAt: now }];
    }
  };
  return db as unknown as PrismaClient;
}

test("the foreground provider sees only the signed-in account's habits and scores", async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { NODE_ENV: "test", STEPMARK_USE_SYSTEM_PROXY: "0", AI_ASSISTANT_DIGEST_SECRET: randomUUID(),
    AI_ASSISTANT_PROVIDER: "openai", AI_ASSISTANT_API_KEY: "synthetic", AI_ASSISTANT_MODEL: "fixture" };
  const prompts: { role: string; content: string }[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages);
    return new Response('data: {"choices":[{"delta":{"content":"这是本轮画像。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const a: Account = { id: randomUUID(), cue: "晨跑后", completed: 8, level: 3 };
  const b: Account = { id: randomUUID(), cue: "晚餐后", completed: 2, level: 1 };
  const requestId = randomUUID();
  const ask = (db: PrismaClient, owner: string, consentUserId: string, allowed = true) => conversationResponse(db, owner, {
    requestId, consentUserId, message: "看看我的成长画像", consentToAI: true, localDate: day(0),
    personalGrowthContext: allowed ? "summary-v1" : undefined, responseMode: "conversation", recordGrowthEvidence: true
  }, new AbortController().signal, "synthetic");
  await assert.rejects(ask({} as PrismaClient, a.id, b.id), /ASSISTANT_CONSENT_ACCOUNT_CHANGED/u);
  assert.equal(prompts.length, 0);
  for (const [account, other] of [[a, b], [b, a]] as const) {
    const db = accountDb(account, requestId);
    const result = await (await ask(db, account.id, account.id)).json();
    assert.equal(result.reply, "这是本轮画像。");
    assert.equal(result.analysisRequestId, undefined);
    assert.deepEqual(await (await ask(db, account.id, account.id)).json(), result);
    const messages = prompts.at(-1)!;
    assert.ok(!JSON.stringify(messages).includes(other.cue));
    const summary = messages.find(m => m.role === "system" && m.content.includes('"habitOverview":'));
    assert.ok(summary);
    const profile = JSON.parse(summary.content.split("\n").at(-1)!);
    assert.equal(profile.habitOverview.items.length, 1);
    assert.equal(profile.habitOverview.items[0].title, "每日阅读");
    assert.equal(profile.habitOverview.items[0].trigger, account.cue);
    assert.equal(profile.habitOverview.items[0].execution.completed, account.completed);
    assert.equal(profile.abilityOverview.length, 1);
    assert.equal(profile.abilityOverview[0].abilityCode, "expression");
    assert.equal(profile.abilityOverview[0].subdimension.score, account.level * 25);
    assert.equal(profile.abilityOverview[0].overallScore, null);
  }
  assert.equal(prompts.length, 2);
  await ask(accountDb(a, requestId), a.id, a.id, false);
  assert.equal(prompts.length, 3);
  const withoutSummary = JSON.stringify(prompts[2]);
  assert.doesNotMatch(withoutSummary, /晨跑后|晚餐后|habitOverview|abilityOverview|subdimension/);
  assert.match(withoutSummary, /未授权成长画像/);
});
