import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { forecastHabitNextDay, type HabitStateParameters } from "@stepmark/core";
import { GET as readAssistant, POST as postAssistant } from "../src/app/api/v1/assistant/route";
import { PUT as setResearchConsent } from "../src/app/api/v1/quant/model-ai-consent/route";
import type { DecisionReceipt } from "../src/server/assistant-decision";
import { resolveAiProvider } from "../src/server/ai-gateway";
import { getDb } from "../src/server/db";
import { sha256Text } from "../src/server/evidence-trace";
import { issueHabitPredictions, resolveHabitPredictions } from "../src/server/prediction-record-service";
import { QUANT_MODELS } from "../src/server/quant-models";
import { issueSession } from "../src/server/security";
import { seedDecisionAbility, seedDecisionHabit } from "../test/fixtures/assistant-research";

const endpoints = {
  "--ark": "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  "--deepseek": "https://api.deepseek.com/chat/completions"
} as const;
const maxCalls = 5;
const day = 86_400_000;
const origin = "http://localhost:3000";
const blockedCodes = new Set([
  "AI_AUTHENTICATION_FAILED", "AI_CONNECTION_FAILED", "AI_INSUFFICIENT_BALANCE",
  "AI_MODEL_UNAVAILABLE", "AI_RATE_LIMITED", "AI_TIMEOUT"
]);
let outbound = 0;
let turns = 0;
let step = "preflight";

function publish(status: string, details: Record<string, unknown> = {}) {
  process.stdout.write(JSON.stringify({ step, status, outbound, ...details }) + "\n");
}

function request(path: string, token: string, method: "POST" | "GET" | "PUT", body?: object) {
  return new NextRequest(origin + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

function runWorker() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(AI_(ASSISTANT|HABIT)_|ARK_API_KEY$|DEEPSEEK_API_KEY$)/u.test(name)) delete env[name];
  }
  const result = spawnSync(process.execPath, [
    "--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"
  ], { cwd: resolve(import.meta.dirname, ".."), env, timeout: 35_000, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0);
  const summary = JSON.parse(result.stdout) as { failed: number; completed: number };
  assert.equal(summary.failed, 0);
}

async function main() {
  assert.equal(process.platform, "win32");
  const [provider, ...extra] = process.argv.slice(2);
  assert.ok(provider === "--ark" || provider === "--deepseek");
  assert.equal(extra.length, 0);
  const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
  assert.ok(scratch && process.env.DOTENV_CONFIG_PATH);
  const target = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/postgres");
  assert.equal(process.env.DIRECT_URL, target.href);
  assert.match(process.env.RESEARCH_NATIVE_SHA256 ?? "", /^[a-f0-9]{64}$/u);

  let config;
  try {
    config = resolveAiProvider("assistant");
  } catch {
    publish("BLOCKED", { code: "AI_PROVIDER_NOT_CONFIGURED" });
    return 2;
  }
  assert.equal(config.url, endpoints[provider]);
  const db = getDb();
  let ownerId: string | undefined;
  try {
    const [identity] = await db.$queryRaw<{ directory: string }[]>`
      SELECT current_setting('data_directory') AS directory
    `;
    assert.equal(resolve(identity!.directory), resolve(scratch, "data"));
    const owner = await db.user.create({ data: {}, select: { id: true } });
    ownerId = owner.id;
    const { token } = await issueSession(owner.id, "WECHAT");
    const habitTitle = "清晨阅读训练";
    const start = Math.floor(Date.now() / day) * day - 45 * day;
    const habitId = await seedDecisionHabit(db, owner.id, habitTitle, start);
    await seedDecisionAbility(db, owner.id, start);
    const consentPath = "/api/v1/quant/model-ai-consent";
    assert.equal((await setResearchConsent(request(consentPath, token, "PUT", { granted: true }))).status, 200);

    async function turn(name: string, message: string) {
      step = name;
      assert.ok(turns++ < maxCalls);
      const requestId = randomUUID();
      const response = await postAssistant(request("/api/v1/assistant", token, "POST", {
        message, requestId, consentToAI: true, consentToResearch: true,
        localDate: new Date().toISOString().slice(0, 10)
      }));
      assert.equal(response.status, 200);
      const { decision } = await response.json() as { decision: DecisionReceipt };
      outbound += decision.providerCall?.calls ?? 0;
      const code = decision.errorCode;
      if (code && blockedCodes.has(code)) {
        publish("BLOCKED", { code, model: config.model });
        return null;
      }
      publish(decision.source, {
        model: decision.model, diagnostics: decision.providerCall, code,
        outcomes: decision.outcomes.map((outcome) => ({
          kind: outcome.kind, status: outcome.status, reason: outcome.reason,
          ...(outcome.kind === "request_research" ? { capability: outcome.capabilityRef } : {})
        }))
      });
      assert.equal(decision.providerCall?.calls, 1);
      assert.equal(decision.source, "api_llm");
      assert.equal(decision.model, config.model);
      return { decision, requestId };
    }

    const scenarios = [
      { step: "habit-choice", question: `我做${habitTitle}时往往启动很慢，开始以后能完成。请结合已有记录，安排一次最适合区分启动和执行的分析。`,
        jobType: "dual_habit_research", subject: habitId },
      { step: "ability-choice", question: "请根据我已独立完成的可比任务，复核思考能力的实际表现。只安排一项最相关的分析。",
        jobType: "ability_measurement", subject: "all" }
    ];
    const initialRequests: string[] = [];
    for (const scenario of scenarios) {
      const result = await turn(scenario.step, scenario.question);
      if (!result) return 2;
      const { decision, requestId } = result;
      initialRequests.push(requestId);
      const selected = decision.outcomes.find((item) => item.status === "queued" && item.targetRef === scenario.subject);
      assert.ok(selected?.status === "queued", "LIVE_SELECTION_MISSING");
      runWorker();
      const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: selected.jobId } });
      assert.equal(job.userId, owner.id);
      assert.equal(job.jobType, scenario.jobType, "LIVE_UNEXPECTED_MODEL_SELECTION");
      assert.equal(job.status, "DONE");
      assert.equal(job.leaseToken, null);
      assert.equal(job.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
      assert.equal((job.result as { adoptionAllowed: boolean }).adoptionAllowed, false);
      const receipt = await readAssistant(request(`/api/v1/assistant?requestId=${requestId}`, token, "GET"));
      const body = await receipt.json() as { decision: DecisionReceipt };
      assert.equal(body.decision.outcomes.find((item) => item.status === "queued" && item.jobId === job.id)?.jobStatus, "DONE");
      publish("persisted", { jobType: job.jobType, schemaVersion: job.schemaVersion, engineSha256: job.engineSha256 });
    }

    const ordinary = await turn("no-research", "没有新的观测。我只想了解为什么 AI 说我进步不能当作独立证据。请不要安排后台研究，也不要保存记录。");
    if (!ordinary) return 2;
    assert.ok(ordinary.decision.outcomes.some((outcome) => outcome.kind === "no_action"));
    assert.ok(ordinary.decision.outcomes.every((outcome) => outcome.status !== "queued"));

    // Replay a historical issuance from only the observations available at issuance.
    // Settlement later consumes the independent self-report already in the isolated fixture.
    const targetMs = start + 15 * day;
    const issuedAt = new Date(targetMs - 60_000);
    const baseline = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
    assert.ok(baseline);
    const training = Array.from({ length: 15 }, (_, index) => ({
      atMs: start + index * day + 60_000, level: (index % 5) as 0 | 1 | 2 | 3 | 4, transition: "none" as const
    }));
    const forecast = forecastHabitNextDay(training, baseline.config as unknown as HabitStateParameters, issuedAt.getTime());
    assert.equal(forecast?.targetAtMs, targetMs);
    const preimage = JSON.stringify(training);
    const issued = await issueHabitPredictions(db, {
      userId: owner.id, habitId, predictedAt: issuedAt, targetAtMs: targetMs,
      inputRevision: training.length, inputRevisionText: preimage, inputHash: sha256Text(preimage),
      predictions: [{
        predictionRole: "INCUMBENT", modelCode: baseline.code, modelVersion: baseline.version,
        parameterVersion: "synthetic-historical-replay", configHash: sha256Text(JSON.stringify(baseline.config)),
        engineVersion: "ts-habit-state-space-v1", distribution: forecast!.distribution
      }]
    });
    const predictionWhere = { userId: owner.id, issuanceKey: { in: issued.issuanceKeys } };
    await db.predictionRecord.updateMany({ where: predictionWhere, data: { createdAt: issuedAt } });
    const followUp = `如果${habitTitle}已经有由我本人独立记录结算的预测误差，请根据反馈安排一次启动和执行的后台复核。还没有结算时，请说明缺什么，等结算后再安排。`;
    const before = await turn("before-settlement", followUp);
    if (!before) return 2;
    assert.ok(before.decision.outcomes.every((outcome) => outcome.status !== "queued"), "LIVE_ACTION_WITHOUT_CLOSED_FEEDBACK");
    step = "independent-settlement";
    assert.equal((await resolveHabitPredictions(db)).scored, 1);
    const scored = await db.predictionRecord.findFirstOrThrow({ where: predictionWhere });
    assert.equal(scored.status, "SCORED");
    assert.ok(Number.isFinite(scored.ordinalLogLoss));
    publish("scored", { realizedLevel: scored.realizedLevel, ordinalLogLoss: scored.ordinalLogLoss });
    const after = await turn("after-settlement", followUp);
    if (!after) return 2;
    const followUpJob = after.decision.outcomes.find((outcome) => outcome.status === "queued" &&
      outcome.targetRef === habitId && outcome.reason === "closed_feedback");
    assert.ok(followUpJob?.status === "queued", "LIVE_CLOSED_FEEDBACK_ACTION_MISSING");

    step = "revoke";
    assert.equal((await setResearchConsent(request(consentPath, token, "PUT", { granted: false }))).status, 200);
    const revoked = await readAssistant(request(`/api/v1/assistant?requestId=${after.requestId}`, token, "GET"));
    assert.equal(revoked.status, 200);
    const revokedBody = await revoked.json() as { decision: DecisionReceipt };
    const revokedOutcome = revokedBody.decision.outcomes.find((outcome) =>
      outcome.status === "queued" && outcome.jobId === followUpJob.jobId);
    assert.ok(revokedOutcome?.status === "queued");
    assert.equal(revokedOutcome.resultSummary?.status, "UNAVAILABLE");
    runWorker();
    const cancelled = await db.modelFitJob.findUniqueOrThrow({ where: { id: followUpJob.jobId } });
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.requestText, null);
    assert.equal(await db.modelFitJob.count({
      where: { userId: owner.id, status: { in: ["PENDING", "CLAIMED"] } }
    }), 0);
    assert.equal(outbound, maxCalls);
    publish("PASS", {
      requestsWithPersistedSelections: initialRequests.length,
      closedFeedbackChangedDecision: true,
      revokedJobCancelledBeforeNativeExecution: true
    });
    return 0;
  } finally {
    try {
      if (ownerId) await db.user.deleteMany({ where: { id: ownerId } });
    } finally {
      await db.$disconnect();
    }
  }
}

main().then((code) => { process.exitCode = code; }, (error: unknown) => {
  const code = error instanceof Error && /^LIVE_[A-Z_]+$/u.test(error.message) ? error.message : undefined;
  publish("FAILED", { code });
  process.exitCode = 1;
});
