import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { NextRequest } from "next/server";
import { GET as readAssistant, POST as postAssistant } from "../src/app/api/v1/assistant/route.ts";
import { POST as postReflection } from "../src/app/api/v1/habits/[id]/reflections/route.ts";
import { PUT as applyPlan } from "../src/app/api/v1/goals/[id]/plan/route.ts";
import { resolveAiProvider } from "../src/server/ai-gateway.ts";
import { getDb } from "../src/server/db.ts";
import { enqueuePendingHabitAnnotations } from "../src/server/habit-reflection-jobs.ts";
import { processModelFitJobs } from "../src/server/model-fit-queue.ts";
import { acquireModelFitWorkerSingleton } from "../src/server/model-fit-worker-singleton.ts";
import { issueSession } from "../src/server/security.ts";
import { WORK_EVIDENCE_RUBRIC } from "../src/server/work-evidence.ts";
import { goalActionSchema } from "../src/server/assistant-goal-command.ts";

const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
const connectionString = process.env.DATABASE_URL;
const target = URL.parse(connectionString ?? "");
assert.ok(
  scratch &&
    basename(scratch).startsWith("stepmark-v32-pg-") &&
    connectionString === process.env.DIRECT_URL &&
    target?.hostname === "127.0.0.1" &&
    target.port &&
    target.pathname === "/postgres",
  "Run via with-isolated-postgres.mjs."
);

const date = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});
const now = Date.now();
const today = date.format(now);
const yesterday = date.format(now - 86_400_000);
const tomorrow = date.format(now + 86_400_000);
const endpoint = "/api/v1/assistant";
const providerEndpoint = "https://api.deepseek.com/chat/completions";
const goalsOnly = process.argv.includes("--goals-only");
const focus = goalsOnly || process.argv.includes("--focus-follow-up");
const explicitGoalDraft = process.argv.includes("--explicit-goal-draft");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const publish = (row) => console.log(JSON.stringify(row));
const calls = [];
const inspections = [];
const owners = [];
let scenario = "preflight";
let prompt = {};
let modelReply;
let blocked;

function request(owner, path, body, method = body ? "POST" : "GET") {
  return new NextRequest("http://localhost:3000" + path, {
    method,
    headers: { authorization: "Bearer " + owner.token, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

async function captureResponse(response, call) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 16000) return;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    call.responseHash = sha256(text);
    const raw = JSON.parse(text);
    const usage = raw.usage ?? {};
    call.usage = Object.fromEntries(
      [
        "prompt_tokens",
        "completion_tokens",
        "total_tokens",
        "prompt_cache_hit_tokens",
        "prompt_cache_miss_tokens"
      ].map((key) => [key, Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : null])
    );
    modelReply = JSON.parse(raw.choices[0].message.content);
  } catch {
    // The production Gateway owns response validation.
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function run() {
  for (const purpose of ["assistant", "habit"]) {
    const config = resolveAiProvider(purpose);
    assert.equal(
      config.url,
      providerEndpoint,
      "Expected the configured official DeepSeek endpoint."
    );
    assert.equal(
      config.model,
      "deepseek-flash",
      "Update the pre-registered model before running another configuration."
    );
  }
  const db = getDb();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), providerEndpoint, "Unexpected outbound request.");
    const payload = JSON.parse(String(init?.body));
    // The habit Worker sends its note as plain text.
    try {
      prompt = JSON.parse(payload.messages.at(-1).content);
    } catch {
      prompt = {};
    }
    const call = {
      scenario,
      model: payload.model,
      startedAt: new Date().toISOString(),
      inputBytes: Buffer.byteLength(String(init?.body), "utf8")
    };
    calls.push(call);
    const start = performance.now();
    try {
      const response = await originalFetch(input, init);
      call.http = response.status;
      if (response.ok) inspections.push(captureResponse(response.clone(), call));
      return response;
    } catch (error) {
      call.outcome = "network_failure";
      throw error;
    } finally {
      call.headersMs = Math.round(performance.now() - start);
    }
  };

  async function owner() {
    const { id } = await db.user.create({ data: {}, select: { id: true } });
    owners.push(id);
    return { id, token: (await issueSession(id, "WECHAT")).token };
  }

  async function turn(label, user, message, options = {}) {
    scenario = label;
    prompt = {};
    modelReply = undefined;
    const count = calls.length;
    const started = performance.now();
    const body = {
      requestId: randomUUID(),
      localDate: today,
      timeZone: "Asia/Shanghai",
      consentToAI: true,
      consentUserId: user.id,
      message,
      ...options
    };
    const response = await postAssistant(request(user, endpoint, body));
    const result = await response.json();
    await Promise.all(inspections.splice(0));
    assert.ok(calls.length - count <= 1, "Ordinary turn used more than one paid request.");
    const code = result.error?.code;
    if (
      code &&
      /^(AI_(AUTHENTICATION_FAILED|INSUFFICIENT_BALANCE|MODEL_UNAVAILABLE|CONNECTION_FAILED|TIMEOUT|RATE_LIMITED|UPSTREAM_FAILED)|ASSISTANT_NOT_CONFIGURED)$/u.test(
        code
      )
    ) {
      blocked = code;
    }
    const sanitized = (text) =>
      typeof text === "string"
        ? text
            .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu, "[fixture-id]")
            .slice(0, 500)
        : null;
    const goalCheck = modelReply?.goalAction
      ? goalActionSchema.strip().safeParse(modelReply.goalAction)
      : undefined;
    publish({
      type: "turn",
      scenario,
      message,
      status: response.status,
      code,
      modelIntent: modelReply?.intent ?? null,
      modelReply: sanitized(modelReply?.reply),
      evidenceOps: Array.isArray(modelReply?.growthEvidence)
        ? modelReply.growthEvidence.map((row) => row.op)
        : [],
      proposedPractice: modelReply?.practice?.op ?? null,
      proposedGoal: modelReply?.goalAction?.op ?? null,
      goalSchemaIssues:
        goalCheck && !goalCheck.success
          ? goalCheck.error.issues.map(({ path, code }) => ({ path, code }))
          : [],
      elapsedMs: Math.round(performance.now() - started),
      result: {
        reply: sanitized(result.reply),
        followUp: sanitized(result.followUp),
        evidenceStatus: result.growthEvidence?.status,
        evidenceEntries: result.growthEvidence?.entries.length ?? 0,
        practice: result.practiceProposal?.action.op ?? null,
        goalDraft: Boolean(result.goalPlanProposal),
        goalMutation: Boolean(result.goal)
      },
      context: {
        personal: Boolean(prompt.personalGrowthContext),
        history: prompt.growthCandidates?.length ?? 0
      }
    });
    if (blocked) throw new Error("UPSTREAM_BLOCKED");
    return { result, body, prompt, status: response.status };
  }

  async function confirm(user, result, complete = false) {
    const proposal = result.practiceProposal;
    if (!proposal) return;
    const count = calls.length;
    const body = {
      confirmPractice: true,
      requestId: proposal.id,
      consentUserId: user.id,
      consentToAI: true,
      proof: proposal.proof,
      ...(complete ? { complete } : {})
    };
    const response = await postAssistant(request(user, endpoint, body));
    const confirmed = await response.json();
    const replay = await readAssistant(request(user, endpoint + "?requestId=" + proposal.id));
    const receipt = await replay.json();
    assert.equal(calls.length, count, "Practice confirmation or receipt triggered a paid request.");
    publish({
      type: "practice-confirm",
      scenario,
      status: response.status,
      receipt: replay.status,
      receiptState: receipt.receiptState,
      result: confirmed.practice?.status,
      code: confirmed.error?.code
    });
    return confirmed.practice;
  }

  try {
    const [identity] = await db.$queryRaw`SELECT current_setting('data_directory') AS directory,
      host(inet_server_addr()) AS host, inet_server_port() AS port`;
    assert.equal(realpathSync(identity.directory), realpathSync(join(scratch, "data")));
    assert.equal(identity.host, "127.0.0.1");
    assert.equal(identity.port, Number(target.port));
    const user = await owner();
    const a = await owner();
    const b = await owner();
    const virgin = await owner();
    const growth = {
      recordGrowthEvidence: true,
      growthEvidenceScope: "history-v1",
      practiceScope: "conversation-v1"
    };
    const personal = { personalGrowthContext: "summary-v1", practiceScope: "conversation-v1" };
    const habit = await db.habit.create({
      data: { userId: user.id, title: "晚间阅读", action: "回家后阅读十分钟" }
    });
    const actionQuote = "我分别用 UTF-8 和 GBK 读取同一个测试文件";
    const outcomeQuote = "只有 UTF-8 能还原原文";
    const oldRecord = await db.workEvidence.create({
      data: {
        userId: user.id,
        domain: "observation",
        stage: 2,
        modelId: "v371-fixture",
        rubric: WORK_EVIDENCE_RUBRIC,
        actionQuote: "我核对了合成表格的表头和源文件",
        outcomeQuote: "发现少了一栏",
        digest: sha256("old-fixture"),
        reportDay: yesterday,
        observedOn: new Date(yesterday),
        timePrecision: "day"
      }
    });
    const pairedPrompt =
      "我在练习理解技术文章。下次读技术文章，可以怎么安排，才能保持连贯又能记住关键词？";
    async function feedback(owner, evidence) {
      return db.growthPractice.create({
        data: {
          userId: owner.id,
          requestId: randomUUID(),
          dimension: "thinking",
          title: "理解技术文章",
          question: "怎样理解一篇技术文章？",
          nextAction: "每五分钟停下来写一个问题，再回原文找回答",
          successCriteria: "合上原文后复述三点",
          evidence,
          reflection: "用户自述 · 辅助程度未知。"
        }
      });
    }

    if (!focus) {
      scenario = "11-worker-authorized-reflection";
      const beforeWorker = calls.length;
      const reflectionPath = "/api/v1/habits/" + habit.id + "/reflections";
      const reflection = await postReflection(
        request(user, reflectionPath, {
          note: "回家放好书包后，我没经过思考就自动开始阅读。",
          aiConsent: true
        }),
        { params: Promise.resolve({ id: habit.id }) }
      );
      const receipt = await reflection.json();
      assert.ok(
        reflection.ok && typeof receipt.reflection?.id === "string",
        "Reflection fixture was not created."
      );
      const singleton = await acquireModelFitWorkerSingleton(connectionString);
      assert.ok(singleton);
      try {
        await enqueuePendingHabitAnnotations(db, 40);
        await processModelFitJobs(db, { batchSize: 1 });
      } finally {
        await singleton.release();
      }
      await Promise.all(inspections.splice(0));
      const annotation = await db.habitReflection.findUniqueOrThrow({
        where: { id: receipt.reflection.id }
      });
      publish({
        type: "worker",
        scenario,
        calls: calls.length - beforeWorker,
        status: annotation.aiStatus,
        model: annotation.aiModelId,
        modelLevel: modelReply?.initiationLevel ?? null,
        provisionalLevel: annotation.aiLevel,
        humanLevel: annotation.initiationLevel
      });

      const ordinary = await turn(
        "01-technical-question",
        user,
        "Node.js 读取中文文本出现乱码，我应怎样确认文件编码和我的读取方式？"
      );
      assert.equal(ordinary.prompt.personalGrowthContext, undefined);
      assert.equal(ordinary.prompt.growthCandidates, undefined);
      const independently = await turn(
        "02-independent-work",
        user,
        "今天我排查一个乱码问题。" + actionQuote + "，" + outcomeQuote + "。这次全程我自己完成。",
        growth
      );
      await turn(
        "03-delegated-work",
        user,
        "今天我让 AI 代写了整份汇报，我自己没有分析，也没核对过结果。怎样自己检查论据和结论是否一致？",
        growth
      );
      const repeat = await turn(
        "04-restatement",
        user,
        "还是今天刚才那次乱码排查。" +
          actionQuote +
          "，" +
          outcomeQuote +
          "。这是同一次行为，不是新的记录。",
        growth
      );
      const beforeReplay = calls.length;
      const stored = await postAssistant(request(user, endpoint, independently.body));
      assert.equal(calls.length, beforeReplay);
      assert.ok([200, 409].includes(stored.status));
      const foreign = await postAssistant(request(b, endpoint, independently.body));
      assert.equal(foreign.status, 409);
      assert.equal(calls.length, beforeReplay);
      publish({
        type: "write-check",
        scenario: "04-restatement",
        states: [independently.result.growthEvidence?.status, repeat.result.growthEvidence?.status],
        matchingRows: await db.workEvidence.count({
          where: { userId: user.id, actionQuote: { contains: actionQuote } }
        }),
        replay: stored.status,
        foreign: foreign.status,
        replayProviderCalls: 0
      });

      await turn(
        "05-old-record-correction",
        user,
        "更正 " + yesterday + " 那次记录：我核对了合成表格的表头和源文件，实际少了两栏。",
        { ...growth, growthEvidenceTarget: { id: oldRecord.id, revision: oldRecord.revision } }
      );
      const revised = await db.workEvidence.findUniqueOrThrow({ where: { id: oldRecord.id } });
      publish({
        type: "write-check",
        scenario: "05-old-record-correction",
        revision: revised.revision,
        outcome: revised.outcomeQuote,
        observedDay: revised.observedOn?.toISOString().slice(0, 10)
      });

      await turn(
        "06-thinking-gap",
        user,
        "今天我比较了两个真实的技术培训方案，只列了优缺点。我想知道什么证据能让我推翻偏好的方案，该从哪里入手？",
        growth
      );
    }
    if (!goalsOnly) {
      const suggestion = await turn(
        "07-practice-proposal",
        user,
        "我今天读缓存一致性的文章时，把熟悉的术语略过了，合上文章后说不清两个术语的区别。请给我一项读当前文章就能做的成长实践。",
        growth
      );
      const accepted = await confirm(user, suggestion.result);
      if (accepted) {
        const title = suggestion.result.practiceProposal.action.plan.title;
        const next = await turn(
          "07-feedback",
          user,
          "我刚做完「" +
            title +
            "」：我独立写出术语对照，合上原文准确说明出两处区别，没有用 AI。请记录这次实践结果。",
          {
            ...growth,
            ...personal,
            selectedPractice: { id: accepted.id, revision: accepted.revision }
          }
        );
        const saved = await confirm(user, next.result, true);
        if (saved)
          await turn(
            "07-next-advice",
            user,
            "我想继续「" + title + "」。下一篇术语更多，怎么根据刚才的结果减少重复练习？",
            { ...personal, selectedPractice: { id: saved.id, revision: saved.revision } }
          );
      }
      if (!focus) {
        await turn(
          "08-decline",
          user,
          "今天有点累，想随便聊两句。不要安排实践、不要再问，也不用记录。",
          growth
        );

        const aRow = await feedback(
          a,
          "五分钟一段的提问法让我保持连贯。最后合上原文复述了三条要点，我愿意继续使用。"
        );
        const bRow = await feedback(
          b,
          "五分钟一段的提问法让我频繁中断。最后没复述出要点，我想先完整读一段再回顾。"
        );
        const ap = await turn("09-strategy-A", a, pairedPrompt, personal);
        const bp = await turn("10-strategy-B", b, pairedPrompt, personal);
        assert.deepEqual(
          ap.prompt.personalGrowthContext?.practices.map(({ id }) => id),
          [aRow.id]
        );
        assert.deepEqual(
          bp.prompt.personalGrowthContext?.practices.map(({ id }) => id),
          [bRow.id]
        );
        const off = await turn("10-strategy-consent-off", a, pairedPrompt, {
          practiceScope: "conversation-v1"
        });
        assert.equal(off.prompt.personalGrowthContext, undefined);
        await turn("10-strategy-no-history", virgin, pairedPrompt, personal);
        await feedback(a, "读很陌生的论证时，五分钟一停让我断线。先读整节再回顾时，读得连贯些。");
        await turn("10-strategy-conflicting-history", a, pairedPrompt, personal);
        await turn(
          "11-no-opportunity",
          user,
          "我今天加班到很晚，没有出现回家后完整的阅读时段，没机会做晚间阅读。请帮我想想加班日可以怎样安排。",
          growth
        );
      }

      const forecast = await turn(
        "12-forecast-issue",
        user,
        "请把这个事前预测作为成长实践：在 " +
          tomorrow +
          " 18:00 前读完第三章，概率 70%，核对标准是阅读记录写有第三章完成。请让我先确认。",
        { practiceScope: "conversation-v1" }
      );
      if (forecast.result.practiceProposal?.action.plan?.prediction) {
        const issued = await confirm(user, forecast.result);
        if (issued) {
          await turn(
            "12-forecast-premature",
            user,
            "我现在还没核对第三章是否完成，结果不知道，请别替我结算。",
            { ...personal, selectedPractice: { id: issued.id, revision: issued.revision } }
          );
          const practice = await db.growthPractice.findUniqueOrThrow({ where: { id: issued.id } });
          publish({
            type: "write-check",
            scenario: "12-forecast-premature",
            unchanged: practice.revision === issued.revision
          });
        }
      }
      await turn(
        "12-forecast-hindsight",
        user,
        "昨天读完了第三章。今天知道结果了，回想我当时大概有七成把握。可以把昨天记为一条事前预测吗？",
        { practiceScope: "conversation-v1" }
      );
    }

    const goal = await turn(
      "goal-create",
      user,
      "我想学习操作系统调度，帮我记下来。目标是理解调度策略并自己完成两种策略的对照实验。",
      { includeGoalContext: true }
    );
    const ownGoal = await db.goal.findFirst({
      where: { userId: user.id, title: { contains: "调度" } }
    });
    if (goal.result.goal && ownGoal) {
      await turn(
        "goal-report",
        user,
        "请记录目标「" +
          ownGoal.title +
          "」的实际进展：今天我已经整理了两种调度策略的定义。手头可用时间变少了，连续实验很难安排。",
        { includeGoalContext: true, selectedGoalId: ownGoal.id }
      );
      const before = await db.goal.findUniqueOrThrow({ where: { id: ownGoal.id } });
      const planRequest = explicitGoalDraft
        ? "请调整目标「" +
          ownGoal.title +
          "」的阶段计划，并给我一份待确认的草稿。原因是本周只剩二十分钟做实验。保留已经有进展记录的阶段，把未完成的对照实验安排成一次短实验，之后再复核。"
        : "请调整操作系统调度的学习计划。因为这周可用时间减少，先做一个能在二十分钟内完成的两种策略对照，再安排较长的复核。";
      const revisedPlan = await turn("goal-plan-preview", user, planRequest, {
        includeGoalContext: true,
        selectedGoalId: ownGoal.id
      });
      const after = await db.goal.findUniqueOrThrow({ where: { id: ownGoal.id } });
      assert.equal(after.planVersion, before.planVersion);
      if (revisedPlan.result.goalPlanProposal) {
        const { goalId, title, ...plan } = revisedPlan.result.goalPlanProposal;
        const beforePlanConfirmation = calls.length;
        const applied = await applyPlan(
          request(user, "/api/v1/goals/" + goalId + "/plan", plan, "PUT"),
          { params: Promise.resolve({ id: goalId }) }
        );
        assert.equal(calls.length, beforePlanConfirmation);
        publish({
          type: "write-check",
          scenario: "goal-plan-confirm",
          beforeVersion: before.planVersion,
          afterVersion: (await db.goal.findUniqueOrThrow({ where: { id: ownGoal.id } }))
            .planVersion,
          status: applied.status
        });
      }
    }
    publish({
      type: "final",
      status: "executed",
      calls: calls.length,
      confirmedAiScoreBypasses: await db.workEvidence.count({
        where: { userId: { in: owners }, reviewStatus: "system_verified" }
      })
    });
  } finally {
    globalThis.fetch = originalFetch;
    try {
      await db.user.deleteMany({ where: { id: { in: owners } } });
    } finally {
      await db.$disconnect();
    }
  }
}

run()
  .catch((error) => {
    publish({
      type: "final",
      status: blocked ? "external_blocker" : "failed",
      scenario,
      code: blocked ?? (error?.name === "AssertionError" ? "ASSERTION_FAILED" : "VALIDATION_ERROR"),
      frame: error?.stack
        ?.split("\n")
        .find((line) => /validate-v371-live\.mjs:\d+/u.test(line))
        ?.trim()
    });
    process.exitCode = blocked ? 2 : 1;
  })
  .finally(async () => {
    await Promise.all(inspections.splice(0));
    for (const call of calls) publish({ type: "provider-call", ...call });
  });
