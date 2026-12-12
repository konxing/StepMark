import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { PrismaClient } from "../src/generated/prisma/client";
import { AssistantHabitPlanCatalogError, parseAssistantProposalPayload, proposeAssistantCommand,
  type AssistantHabitPlanCatalogFeedback } from "../src/server/assistant-provider";
import { authorizeAssistantCommand } from "../src/server/assistant-command";
import { respectReplyQuestionPreference } from "../src/server/assistant-follow-up-gate";
import { readAssistantPersonalContext } from "../src/server/assistant-personal-context";
import type { AssistantRequest } from "../src/server/assistant-request";
import { POST as postAssistant } from "../src/app/api/v1/assistant/route";
import { PUT as putPlan } from "../src/app/api/v1/goals/[id]/plan/route";
import { createGoal, recordGoalProgress } from "../src/server/goal-service";
import { getDb } from "../src/server/db";
import { issueSession } from "../src/server/security";

const command = {
  intent: "chat", habitId: null, title: null, action: null, cue: null, status: null, when: null,
  initiationLevel: null, confidence: .8, quote: null
};

test("a long explanation survives the Provider parser and optional invalid mutations are ignored in conversation", () => {
  const content = "先核对文件编码。".repeat(55) + "中🎙️".repeat(80);
  const result = parseAssistantProposalPayload({ ...command, reply: content, goalAction: { op: "invalid" } }, "fixture", true);
  assert.equal(result.goalAction, null);
  assert.equal(result.plan.intent, "chat");
  assert.equal(result.plan.reply, content);
  const sparse = parseAssistantProposalPayload({ ...command, reply: "开始学习",
    goalAction: { op: "create_goal", title: "学习编译" } }, "fixture");
  assert.equal(sparse.goalAction?.title, "学习编译");
  assert.equal(sparse.goalAction?.dueDate, null);
});

test("catalog repair uses a counted later attempt without weakening creation authorization", async (t) => {
  const env = { AI_ASSISTANT_PROVIDER: "openai", AI_ASSISTANT_API_KEY: "synthetic-only", AI_ASSISTANT_MODEL: "fixture-model" };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const title = "十分钟分栏";
  const action = "遇到学习或工作问题时，把事实和猜测分成两栏写下，先不急着下结论。";
  const history = [{ role: "assistant" as const, text: `名称：${title}\n具体行为：${action}\n触发情境：遇到学习或工作问题时\n确认后再保存。` }];
  const message = "好，就按这个来。";
  const habitPlan = { abilityCode: "thinking", subdimension: "fact_inference_separation", referenceScope: "problem_solving",
    minimumAction: "写一条事实和一条猜测", mechanism: "让未言明的预设显性化", frequency: "遇到问题时做一次",
    feedback: "每周回看事实与猜测", adjustment: "只保留最关键三条", goalTitle: "提升冲突信息下的判断质量" };
  const invalid = { ...command, intent: "create_habit", title, action, cue: "遇到学习或工作问题时", reply: "准备保存这个方案。",
    habitPlan, goalAction: null, proposalResponse: { decision: "accept", quote: message } };
  assert.throws(() => parseAssistantProposalPayload(invalid, "fixture", true), /ASSISTANT_INVALID_PLAN/u);
  let response: unknown = invalid;
  const bodies: { messages: { role: string; content: string }[] }[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(response) } }] });
  });
  let admissions = 0;
  const request = (catalogFeedback?: AssistantHabitPlanCatalogFeedback) => {
    let sent = false;
    return { signal: new AbortController().signal, backgroundConversation: true,
      admission: { markSent() { assert.equal(sent, false, "one counted request per attempt"); sent = true; admissions++; } },
      ...(catalogFeedback ? { catalogFeedback } : {}) };
  };
  const run = (text = message, prior = history, feedback?: AssistantHabitPlanCatalogFeedback) =>
    proposeAssistantCommand(text, [], false, prior, [], undefined, request(feedback));
  try {
    let feedback: AssistantHabitPlanCatalogFeedback | undefined;
    await assert.rejects(run(), error => {
      assert.ok(error instanceof AssistantHabitPlanCatalogError);
      assert.equal(error.code, "ASSISTANT_INVALID_PLAN");
      feedback = error.catalogFeedback;
      assert.deepEqual(feedback, { abilityCode: "thinking", invalidSubdimension: "fact_inference_separation", invalidReferenceScope: "problem_solving" });
      return true;
    });
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(admissions, 1);
    response = { ...invalid, habitPlan: { ...habitPlan, subdimension: "logical_reasoning" } };
    const repaired = await run(message, history, feedback);
    const prompt = JSON.parse(bodies[1]!.messages[1]!.content);
    assert.equal(prompt.message, message);
    assert.deepEqual(prompt.history, history);
    assert.equal(prompt.catalogValidationFeedback.invalidSubdimension, "fact_inference_separation");
    assert.ok(prompt.catalogValidationFeedback.allowedSubdimensions.some((row: { code: string }) => row.code === "logical_reasoning"));
    assert.ok(!prompt.catalogValidationFeedback.allowedSubdimensions.some((row: { code: string }) => row.code === "fact_inference_separation"));
    assert.equal(repaired.plan.title, title);
    assert.equal(repaired.plan.action, action);
    assert.equal(repaired.plan.habitPlan?.subdimension, "logical_reasoning");
    assert.equal(repaired.plan.habitPlan?.goalTitle, habitPlan.goalTitle);
    assert.equal(authorizeAssistantCommand(repaired.plan, message, [], history).intent, "create_habit");
    assert.equal(authorizeAssistantCommand(repaired.plan, "先别保存，稍后再说。", [], history).intent, "clarify");

    for (const habitPlan of [null, { ...(response as typeof invalid).habitPlan,
      abilityCode: "expression", subdimension: "accuracy", referenceScope: "written_communication" }]) {
      response = { ...invalid, habitPlan };
      await assert.rejects(run(message, history, feedback), /ASSISTANT_INVALID_PLAN/u);
    }
    response = invalid;
    await assert.rejects(run(message, history, feedback), error =>
      error instanceof Error && !(error instanceof AssistantHabitPlanCatalogError) && error.message === "ASSISTANT_INVALID_PLAN");
    for (const text of ["先别保存，稍后再说。", "这个先不做。", message]) {
      response = invalid;
      await assert.rejects(run(text, text === message ? [] : history), error => {
        assert.ok(error instanceof Error);
        assert.ok(!(error instanceof AssistantHabitPlanCatalogError));
        return error.message === "ASSISTANT_INVALID_PLAN";
      });
    }
    response = { ...invalid, action: "写".repeat(501) };
    await assert.rejects(run(), error => error instanceof Error && !(error instanceof AssistantHabitPlanCatalogError));
    response = { ...invalid, proposalResponse: null };
    await assert.rejects(run(`帮我创建习惯${title}，${action}`, []), error => error instanceof AssistantHabitPlanCatalogError);
    assert.equal(fetch.mock.callCount(), 10);
    assert.equal(admissions, 10);
  } finally {
    fetch.mock.restore();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("an explicit refusal removes a question from conversational prose", () => {
  const reply = "可以先歇一会儿。今天有什么让你累的事？";
  assert.equal(respectReplyQuestionPreference(reply, "随便聊聊，不要再问。"), "可以先歇一会儿。");
  assert.equal(respectReplyQuestionPreference(reply, "想聊聊今天的事。"), reply);
});

test("personal context prefers the selected practice and relevant goal under a combined UTF-8 budget", async () => {
  const owner = randomUUID();
  const practiceId = randomUUID();
  const habit = { id: randomUUID(), title: "晨间" + "阅读🎙️".repeat(40) };
  const practice = {
    id: practiceId, revision: 7, dimension: "thinking", title: "术语对照🎙️".repeat(22),
    nextAction: "对照🎙️".repeat(70), evidence: "合上原文后说出了区别。🎙️".repeat(90),
    reflection: "用户自述 · AI 辅助。AI 复盘建议：先核对依据", completedAt: new Date(), prediction: null
  };
  const selectedGoal = { id: randomUUID(), revision: 3, title: "理解编译".repeat(25), status: "ACTIVE", currentStage: "场景对照".repeat(24) };
  const unrelated = { id: randomUUID(), title: "跑步", status: "ACTIVE", currentStage: "增加配速" };
  const secondUnrelated = { id: randomUUID(), title: "法语", status: "ACTIVE", currentStage: "记词" };
  let queries = 0;
  const db = {
    goalLink: { findMany: async (input: { where: { goal: { userId: string }; goalId: { in: string[] } } }) => {
      queries++;
      assert.equal(input.where.goal.userId, owner);
      assert.deepEqual(input.where.goalId.in, [selectedGoal.id]);
      return [];
    } },
    growthPractice: { findMany: async ({ where }: { where: { id: string; revision: number; userId: string } }) => {
      queries++;
      assert.deepEqual(where, { id: practice.id, revision: practice.revision, userId: owner });
      return [practice];
    } }
  } as unknown as PrismaClient;
  const body: AssistantRequest = {
    requestId: randomUUID(), localDate: "2026-12-04", consentToAI: true, consentUserId: owner,
    personalGrowthContext: "summary-v1", practiceScope: "conversation-v1",
    message: "请说说" + selectedGoal.title, selectedPractice: { id: practiceId, revision: 7 }
  };
  const goals = [unrelated, secondUnrelated, selectedGoal];
  const candidateBytes = 2040;
  const result = await readAssistantPersonalContext(db, owner, body, goals, [habit], candidateBytes);
  assert.ok(result);
  assert.deepEqual(result.goals.map(({ id, revision }) => ({ id, revision })), [{ id: selectedGoal.id, revision: 3 }]);
  assert.equal(result.practices[0]?.revision, 7);
  assert.equal(result.practices[0]?.source, "user_report");
  assert.equal(result.practices[0]?.mostRecentAssistance, "AI 辅助");
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") + candidateBytes <= 4096);
  assert.equal(queries, 2);
  assert.equal(await readAssistantPersonalContext(db, owner, { ...body, personalGrowthContext: undefined }, goals, [habit]), undefined);
  assert.equal(queries, 2);
});

test("authorized habit context uses only the owner's fresh personal shadow state", async () => {
  const owner = randomUUID();
  const habit = { id: randomUUID(), title: "晚间阅读" };
  const evidenceThrough = new Date(Date.now() - 86_400_000);
  let parameterSource = "active";
  const db = {
    habit: { findMany: async ({ where, select }: { where: unknown; select: Record<string, unknown> }) => {
      assert.deepEqual(where, { id: { in: [habit.id] }, userId: owner, archivedAt: null });
      return select.reflections ? [{ id: habit.id, reflections: [] }]
        : [{ id: habit.id, action: "阅读一段", cue: "晚上", reviewEnabled: false, associations: [] }];
    } },
    $queryRaw: async (strings: TemplateStringsArray, ...bindings: unknown[]) => {
      assert.match(strings.join(""), /FROM "HabitEvent"/u);
      const habitIdIndex = strings.findIndex((part, index) =>
        /WHERE "habitId" IN \(\s*$/u.test(part) && /^\s*\)/u.test(strings[index + 1] ?? "")
      );
      assert.notEqual(habitIdIndex, -1, "bind the owned IDs in the HabitEvent filter");
      const ids = bindings[habitIdIndex] as { values?: unknown[] } | undefined;
      assert.deepEqual(ids?.values, [habit.id], "aggregate only the habit read in the owner's active scope");
      return [{ habitId: habit.id, eligible: 1, completed: 1, lastCompletedAt: evidenceThrough,
        lastCompletedRecordedAt: evidenceThrough,
        lastCompletedOpportunityKey: `daily:${evidenceThrough.toISOString().slice(0, 10)}`,
        recentGroups: [{ eligible: 1, completed: 1 }], recentWindowEligible: 1, recentWindowCompleted: 1,
        previousWindowEligible: 0, previousWindowCompleted: 0 }];
    },
    habitEvent: { findMany: async () => [] },
    habitReflection: { findMany: async (input: unknown) => {
      assert.deepEqual(input, { where: { habit: { userId: owner }, habitId: { in: [habit.id] },
        aiPromptVersion: "literal-self-report-v1" }, distinct: ["habitId"], select: { habitId: true } });
      return [];
    } },
    predictionRecord: { fields: {}, findMany: async () => [] },
    modelValidationRun: { findMany: async () => [] },
    growthPractice: { findMany: async () => [] },
    quantStateSnapshot: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      assert.equal(where.userId, owner);
      assert.equal(where.subjectId, habit.id);
      assert.equal(where.staleAt, null);
      assert.deepEqual(where.modelVersion, { code: "habit-state-space-v1", version: "2" });
      assert.ok((where.evidenceThrough as { gte: Date }).gte > new Date(Date.now() - 46 * 86_400_000));
      return { state: { mean: 2.5, variance: 0.25, parameterSource }, evidenceThrough };
    } }
  } as unknown as PrismaClient;
  const body: AssistantRequest = {
    requestId: randomUUID(), localDate: "2026-12-04", consentToAI: true,
    consentUserId: owner, personalGrowthContext: "summary-v1", message: "晚间阅读该怎么开始？"
  };
  const summary = () => readAssistantPersonalContext(db, owner, body, [], [habit]);
  const active = (await summary())?.habits[0];
  assert.deepEqual(active?.personalInitiationEstimate, {
    mean: 2.5, standardDeviation: 0.5, ratedThrough: evidenceThrough.toISOString().slice(0, 10)
  });
  assert.equal(active?.current?.execution.completed, 1);
  assert.equal(active?.current?.execution.eligible, 1);
  assert.equal(active?.current?.naturalInitiation.evidenceDays, 0);
  assert.equal(active?.current?.freshness.status, "unknown");
  parameterSource = "prior";
  assert.equal((await summary())?.habits[0]?.personalInitiationEstimate, null);
});

test("assistant goal revisions are a draft until an owner confirms the exact version", {
  skip: !process.env.STEPMARK_ISOLATED_SCRATCH_ROOT
}, async (t) => {
  const db = getDb();
  const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT!;
  const [identity] = await db.$queryRaw<{ directory: string }[]>`SELECT current_setting('data_directory') AS directory`;
  assert.equal(realpathSync(identity!.directory), realpathSync(join(scratch, "data")));
  const { id: owner } = await db.user.create({ data: {} });
  const { id: other } = await db.user.create({ data: {} });
  t.after(async () => {
    await db.user.deleteMany({ where: { id: { in: [owner, other] } } });
    await db.$disconnect();
  });
  const { token } = await issueSession(owner, "WECHAT");
  const { token: otherToken } = await issueSession(other, "WECHAT");
  const initialStage = { stageKey: "notes", title: "整理基本概念", completionCriterion: "保留笔记" };
  const goal = await db.$transaction((tx) => createGoal(tx, owner, {
    title: "编译原理复习", goalType: "learning", progressMode: "staged", status: "ACTIVE",
    stages: [initialStage, { stageKey: "practice", title: "独立验证", completionCriterion: "提交实验结果" }]
  }, "USER"));
  const initialRow = await db.goalStage.findFirstOrThrow({ where: { goalId: goal.id, stageKey: initialStage.stageKey } });
  const evidence = await db.$transaction((tx) => recordGoalProgress(tx, owner, {
    goalId: goal.id, stageId: initialRow.id, requestId: randomUUID(), messageDigest: "a".repeat(64),
    kind: "stage_complete", quote: "独立整理并核对了笔记", source: "web"
  }));
  const before = await db.goal.findUniqueOrThrow({ where: { id: goal.id } });
  const replacement = { stageKey: "practice", title: "二十分钟单例实验", completionCriterion: "确认一组输入与输出" };
  const env = { AI_ASSISTANT_PROVIDER: "openai", AI_ASSISTANT_API_KEY: "fixture-only", AI_ASSISTANT_MODEL: "fixture-model" };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  let proposedStages = [replacement];
  const fetchStub = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ ...command, reply: "已记录另一个任务。先缩小实验范围。",
      goalAction: { op: "update_plan", goalId: goal.id, expectedRevision: before.revision,
        stages: proposedStages, planReason: "可用时间减少" }
    }) } }]
  }));
  const request = (path: string, method: string, body: object, auth = token) => new NextRequest("http://localhost:3000" + path, {
    method, headers: { authorization: "Bearer " + auth, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const draft = () => postAssistant(request("/api/v1/assistant", "POST", {
    requestId: randomUUID(), message: "请调整编译原理复习计划，这周可用时间减少。",
    includeGoalContext: true, selectedGoalId: goal.id, consentToAI: true, consentUserId: owner,
    localDate: new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date())
  }));
  const incomplete = await draft();
  assert.equal(incomplete.status, 200);
  assert.equal((await incomplete.json()).goalPlanProposal, undefined);
  proposedStages = [initialStage, replacement];
  const response = await draft();
  assert.equal(response.status, 200);
  const { goalPlanProposal, goal: mutation, reply } = await response.json();
  assert.equal(reply, "先缩小实验范围。");
  assert.equal(mutation, undefined);
  assert.deepEqual(goalPlanProposal.stages, [initialStage, replacement]);
  assert.equal((await db.goal.findUniqueOrThrow({ where: { id: goal.id } })).planVersion, before.planVersion);
  const { title, goalId, ...plan } = goalPlanProposal;
  const apply = (auth = token) => putPlan(request(`/api/v1/goals/${goalId}/plan`, "PUT", plan, auth),
    { params: Promise.resolve({ id: goal.id }) });
  assert.equal((await apply(otherToken)).status, 404);
  assert.equal((await apply()).status, 200);
  assert.equal((await apply()).status, 409);
  const after = await db.goal.findUniqueOrThrow({ where: { id: goal.id } });
  assert.equal(after.planVersion, before.planVersion + 1);
  assert.equal((await db.goalProgressEvidence.findUniqueOrThrow({ where: { id: evidence.evidenceId } })).stageId, initialRow.id);
  assert.equal(fetchStub.mock.callCount(), 2);
});
