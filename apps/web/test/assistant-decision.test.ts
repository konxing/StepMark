import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateDescribeResult } from "@stepmark/core/ai-native";
import {
  assessResearchActions,
  DECISION_VALID_MS,
  parseProposedDecision,
  type DecisionRequest,
  type ResearchDecisionAction
} from "../src/server/assistant-decision";
import { parseAssistantProposalPayload, proposeAssistantCommand } from "../src/server/assistant-provider";
import { assistantResearchCatalog } from "../src/server/research/research-capabilities";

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
  candidates: capabilities.map(({ ref, subjectType }) => ({
    capabilityRef: ref, targetRef: subjectType === "ability" ? "all" : "daily-reading",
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
function forTarget(targetRef: string): ResearchDecisionAction {
  const candidate = request.candidates.find((row) => row.targetRef === targetRef)!;
  return {
    kind: "request_research", capabilityRef: candidate.capabilityRef, targetRef,
    revision: candidate.revision, stage: "select", reason: "goal_alignment"
  };
}

test("native capability, model registry and real jobs must agree", () => {
  assert.deepEqual(capabilities.map((row) => row.jobType).sort(), ["ability_measurement", "dual_habit_research"]);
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
      choices: [{ message: { content: JSON.stringify({ ...reply, actions: [forTarget(habit ? "daily-reading" : "all")] }) } }]
    });
  });
  for (const [message, target] of [["检查阅读习惯", "daily-reading"], ["评估独立任务的能力表现", "all"]]) {
    const proposed = await proposeAssistantCommand(message!, [], false, [], [], request);
    assert.deepEqual(proposed.decision.actions, [forTarget(target!)]);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("legacy payloads work and unsupported or untrusted decision fields stay inert", () => {
  assert.equal(parseAssistantProposalPayload(reply, "test").decision.status, "legacy");
  const noAction = [{ kind: "no_action", reason: "insufficient_evidence" }];
  assert.deepEqual(parseProposedDecision(noAction), { status: "valid", actions: noAction });
  const valid = forTarget("all");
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
  const action = forTarget("all");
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
