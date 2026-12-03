import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateDescribeResult } from "@stepmark/core/ai-native";
import {
  assessResearchActions,
  DECISION_VALID_MS,
  parseProposedDecision,
  type DecisionCandidate,
  type DecisionRequest,
  type ResearchDecisionAction
} from "../src/server/assistant-decision";
import * as decisionModule from "../src/server/assistant-decision";
import { parseAssistantProposalPayload, proposeAssistantCommand } from "../src/server/assistant-provider";
import { assistantResearchCatalog } from "../src/server/research/research-capabilities";
import { ASSISTANT_RESEARCH_HANDLERS } from "../src/server/assistant-decision-application";

const fixture = JSON.parse(readFileSync(new URL(
  "../../../packages/core/src/ai-native-research/fixtures/expected/describe.response.json", import.meta.url
), "utf8"));
const validated = validateDescribeResult(fixture.result);
assert.ok(validated.ok);
const described = validated.value;
const capabilities = assistantResearchCatalog(described).filter((row) => row.available).map((row) => row.capability);
const request: DecisionRequest = {
  decisionId: "server-decision",
  ownerId: "owner-secret",
  startedAtMs: 10_000,
  goalRevisions: [{ id: "owner-goal", revision: 3 }],
  capabilities,
  candidates: capabilities.map(({ ref, jobType }) => ({
    capabilityRef: ref,
    targetRef: jobType === "ability_measurement" ? "all"
      : jobType === "ability_context" ? "thinking"
      : jobType === "learning_dual" ? "learning.reading"
      : "daily-reading",
    revision: "a".repeat(64), evidenceRevision: "b".repeat(64), evidenceCount: 23, feedback: null
  })),
  unavailable: [],
  budget: { maxResearchActions: 3, maxQuestions: 1 }
};

const reply = {
  intent: "chat", habitId: null, title: null, action: null, cue: null, status: null,
  when: null, initiationLevel: null, quote: null, confidence: 0.9,
  reply: "可以先梳理实际证据", followUp: null
};
function forJob(jobType: string): ResearchDecisionAction {
  const candidate = request.candidates.find((row) =>
    capabilities.find((capability) => capability.ref === row.capabilityRef)?.jobType === jobType
  )!;
  const capability = capabilities.find((row) => row.ref === candidate.capabilityRef)!;
  return {
    kind: "request_research", capabilityRef: candidate.capabilityRef, targetRef: candidate.targetRef,
    revision: candidate.revision, stage: capability.stage, reason: "goal_alignment"
  };
}

test("assistant and domain enqueue paths share the same transaction queue lock", () => {
  const source = readFileSync(new URL("../src/server/assistant-decision-application.ts", import.meta.url), "utf8");
  assert.match(source, /\blockModelFitQueue\(/u);
  assert.doesNotMatch(source, /pg_advisory_xact_lock\(/u);
});

test("native capability, model registry and real jobs must agree", () => {
  assert.deepEqual(capabilities.map((row) => row.jobType).sort(), [
    "ability_context", "ability_measurement", "dual_habit_research", "hierarchical_habit", "intervention_rule", "learning_dual"
  ]);
  assert.equal(capabilities.find((row) => row.jobType === "intervention_rule")?.stage, "decide");
  assert.equal(ASSISTANT_RESEARCH_HANDLERS.get("intervention_rule")?.jobType, "intervention_rule");
  assert.equal(assistantResearchCatalog(null).some((row) => row.available), false);
  const withoutHabit = assistantResearchCatalog({
    ...described,
    models: described.models.map((model) => model.modelCode === "habit-dual-v1"
      ? { ...model, modelVersion: "0.0.0" }
      : model)
  });
  assert.equal(withoutHabit.find((row) => row.capability.jobType === "dual_habit_research")?.available, false);
  assert.equal(withoutHabit.find((row) => row.capability.jobType === "ability_measurement")?.available, true);
});

test("one user-configured API request per turn chooses distinct actions for two goals", async (t) => {
  process.env.AI_ASSISTANT_PROVIDER = "openai";
  process.env.AI_ASSISTANT_API_KEY = "synthetic-test-only";
  process.env.AI_ASSISTANT_MODEL = "controlled-assistant-model";
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
    const parsed = JSON.parse(String((init as RequestInit).body));
    const input = JSON.parse(parsed.messages[1].content);
    const habit = input.message.includes("习惯");
    assert.equal(input.structuredDecision.budget.maxResearchActions, 3);
    assert.ok(!parsed.messages[1].content.includes(request.ownerId));
    assert.equal(parsed.model, "controlled-assistant-model");
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ ...reply, actions: [forJob(habit ? "dual_habit_research" : "ability_measurement")] }) } }]
    });
  });
  for (const [message, target] of [["检查阅读习惯", "daily-reading"], ["评估独立任务的能力表现", "all"]]) {
    const proposed = await proposeAssistantCommand(message!, [], false, [], [], request);
    assert.deepEqual(proposed.decision.actions, [forJob(target === "daily-reading" ? "dual_habit_research" : "ability_measurement")]);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("legacy payloads work and unsupported or untrusted decision fields stay inert", () => {
  assert.equal(parseAssistantProposalPayload(reply, "test").decision.status, "legacy");
  const noAction = [{ kind: "no_action", reason: "insufficient_evidence" }];
  assert.deepEqual(parseProposedDecision(noAction), { status: "valid", actions: noAction });
  const valid = forJob("ability_measurement");
  for (const invalid of [
    [{ ...valid, ownerId: "someone-else" }],
    [{ ...valid, stage: "predict" }],
    [{ kind: "execute", command: "external-command" }],
    [valid, valid, valid, valid],
    [...noAction, valid]
  ]) {
    assert.deepEqual(parseProposedDecision(invalid), { status: "invalid", actions: [] });
  }
  assert.equal(parseAssistantProposalPayload({ ...reply, actions: [valid], ownerId: "other" }, "test").decision.status, "invalid");
});

test("policy independently checks owner, authorization, time, capability, revision, deduplication and budget", () => {
  const action = forJob("ability_measurement");
  const proposal = parseProposedDecision([action, action]);
  const current = {
    ownerId: request.ownerId, authorized: true, nowMs: 12_000,
    candidates: request.candidates, capabilities: request.capabilities, budget: 3
  };
  assert.deepEqual(assessResearchActions(request, proposal, current).map((item) => item.rejection), [null, "duplicate"]);
  for (const [patch, rejected] of [
    [{ ownerId: "other" }, "owner_mismatch"],
    [{ authorized: false }, "authorization_revoked"],
    [{ nowMs: request.startedAtMs + DECISION_VALID_MS + 1 }, "expired"],
    [{ capabilities: [] }, "capability_unavailable"],
    [{ candidates: [] }, "target_unavailable"],
    [{ candidates: current.candidates.map((item) => ({ ...item, revision: "c".repeat(64) })) }, "stale_revision"],
    [{ budget: 0 }, "budget_exceeded"]
  ] as const) {
    assert.equal(assessResearchActions(request, proposal, { ...current, ...patch })[0]?.rejection, rejected);
  }
});

test("decide capabilities use the stage protocol and B09 is registered", () => {
  const capability = {
    ...capabilities.find((row) => row.jobType === "dual_habit_research")!,
    ref: "stepmark.research.synthetic-decision.decide",
    modelCode: "synthetic-decision-v1",
    stage: "decide" as const
  };
  const candidate: DecisionCandidate = {
    capabilityRef: capability.ref, targetRef: "approved-goal", revision: "d".repeat(64),
    evidenceRevision: "e".repeat(64), evidenceCount: 2, feedback: null
  };
  const action: ResearchDecisionAction = {
    kind: "request_research", capabilityRef: capability.ref, targetRef: candidate.targetRef,
    revision: candidate.revision, stage: "decide", reason: "goal_alignment"
  };
  const proposal = parseProposedDecision([action]);
  assert.equal(proposal.status, "valid");
  const syntheticRequest: DecisionRequest = {
    ...request, capabilities: [capability], candidates: [candidate]
  };
  assert.equal(assessResearchActions(syntheticRequest, proposal, {
    ownerId: request.ownerId, authorized: true, nowMs: request.startedAtMs + 1,
    capabilities: [capability], candidates: [candidate], budget: 1
  })[0]?.rejection, null);
  assert.equal(capabilities.find((row) => row.jobType === "intervention_rule")?.stage, "decide");
});

test("closed_feedback requires a real closed score for the selected model", () => {
  const base = request.candidates.find((row) => row.capabilityRef === forJob("dual_habit_research").capabilityRef)!;
  const action = { ...forJob("dual_habit_research"), reason: "closed_feedback" as const };
  const extended = {
    scoredDays: 0, meanLogLoss: null, lastScoredThrough: null,
    status: "OK", modelVersion: "0.1.0", reasonCodes: [], forecastAvailable: true,
    uncertainty: "unknown", transfer: "unknown", causalClaim: false
  } as const;
  for (const [feedback, expected] of [
    [{ ...extended, scoredDays: 1, closed: false, score: null }, "target_unavailable"],
    [{ ...extended, closed: true, score: {
      scale: "ordinal_0_4", targetsScored: 1, meanLogLoss: 0.4,
      meanBrier: null, meanRps: 0.2, coverage: null
    } }, null]
  ] as const) {
    const candidate = { ...base, feedback: feedback as unknown as DecisionCandidate["feedback"] };
    const syntheticRequest = { ...request, candidates: [candidate] };
    assert.equal(assessResearchActions(syntheticRequest, parseProposedDecision([action]), {
      ownerId: request.ownerId, authorized: true, nowMs: request.startedAtMs + 1,
      capabilities: request.capabilities, candidates: [candidate], budget: 1
    })[0]?.rejection, expected);
  }
});

test("candidate preparation has one asOf, a global limit and bounded concurrency", async () => {
  const prepareBoundedCandidates = (decisionModule as unknown as {
    prepareBoundedCandidates?: (input: {
      capabilities: typeof capabilities;
      asOfMs: number;
      prepare: (capability: (typeof capabilities)[number], asOfMs: number, limit: number) => Promise<DecisionCandidate[]>;
    }) => Promise<readonly { capabilityRef: string; candidates: readonly DecisionCandidate[] }[]>;
  }).prepareBoundedCandidates;
  assert.equal(typeof prepareBoundedCandidates, "function");
  const synthetic = Array.from({ length: 12 }, (_, index) => ({
    ...capabilities[0]!, ref: `stepmark.research.synthetic.${index}`
  }));
  const asOfMs = 123_456_789;
  let active = 0;
  let maxActive = 0;
  let created = 0;
  const batches = await prepareBoundedCandidates!({
    capabilities: synthetic,
    asOfMs,
    prepare: async (capability, actualAsOf, limit) => {
      assert.equal(actualAsOf, asOfMs);
      assert.ok(limit >= 1 && limit <= 8);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 3));
      active--;
      created += limit;
      return Array.from({ length: limit }, (_, index) => ({
        capabilityRef: capability.ref, targetRef: `target-${index}`, revision: "a".repeat(64),
        evidenceRevision: "b".repeat(64), evidenceCount: 1, feedback: null
      }));
    }
  });
  assert.equal(batches.flatMap((batch) => batch.candidates).length, 8);
  assert.equal(created, 8);
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
});

test("research result text exposes only readable owner outcomes and evidence gaps", async () => {
  const { researchResultText } = await import("../src/app/dashboard/assistant-chat-panel");
  assert.equal(researchResultText({
    jobStatus: "DONE",
    status: "OK",
    forecastAvailable: false,
    transfer: "not_applicable",
    causalClaim: false,
    decision: { decision: "recommend", selectedCandidateId: "task_decomposition", available: true },
    outcomeScore: { feedbackCount: 2, refusals: 1, meanProgress: 0.5, meanBurden: 0.25 }
  }), "建议：task_decomposition · 反馈 2 条，拒绝 1 次 · 平均进展 0.500 · 平均负担 0.250 · 不作因果结论");
  assert.equal(researchResultText({
    jobStatus: "DONE",
    status: "OK",
    causalClaim: false,
    decision: {
      decision: "no_action",
      reasonCode: "goal_paused",
      selectedCandidateId: null,
      suggestion: null,
      available: false,
      availabilityReasons: ["goal_paused"]
    }
  }), "建议：本次不采取行动 · 不作因果结论");
  assert.equal(researchResultText({
    status: "OK",
    decision: { decision: "recommend", selectedCandidateId: "stale", available: false }
  }), "");
  assert.equal(researchResultText({
    jobStatus: "DONE",
    status: "OK",
    forecastAvailable: true,
    score: { targetsScored: 4, meanBrier: 0.125, meanLogLoss: null, meanRps: null },
    transfer: "unknown",
    causalClaim: false
  }), "预测结果已生成 · 已评分 4 个目标 · 平均 Brier 0.125 · 迁移效果未知");
  assert.equal(researchResultText({ jobStatus: "DONE", status: "INSUFFICIENT", reasonCodes: ["NO_BASELINE"] }), "证据不足：NO_BASELINE");
  assert.equal(researchResultText({
    jobStatus: "DONE",
    status: "UNAVAILABLE",
    decision: { decision: "recommend", selectedCandidateId: "stale", available: true }
  }), "结果不可用");
  assert.equal(researchResultText("Independent test scored"), "Independent test scored");
});
