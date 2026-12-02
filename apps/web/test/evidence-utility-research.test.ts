import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "../src/server/db";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { evaluateEvidenceUtilityFollowUp } from "../src/server/assistant-follow-up-gate";
import {
  persistEvidenceUtilityOutcome,
  runEvidenceUtilityResearch,
  type EvidenceUtilityResearchInput,
  type EvidenceUtilityOutcome
} from "../src/server/research/evidence-utility-service";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const expectedSha256 = "ddea94a3022dbd53e88474d2ddc470220004b7bab5b5115fb828d1789fcf8042";
assert.equal(createHash("sha256").update(readFileSync(binaryPath)).digest("hex"), expectedSha256);
const runtime = {
  native: new RustResearchAdapter({ binaryPath, expectedSha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};

const questionTextByKey = {
  diagnostic: "开始前你通常是什么感觉？",
  irrelevant: "今天想补充哪一条记录？",
  blocked: "这条感受可以稍后补充吗？"
} as const;

function input(overrides: Partial<EvidenceUtilityResearchInput> = {}): EvidenceUtilityResearchInput {
  return {
    jobId: randomUUID(),
    asOfMs: 1_000,
    states: [{ stateKey: "s0", posterior: 0.5 }, { stateKey: "s1", posterior: 0.5 }],
    questions: [
      {
        questionKey: "diagnostic",
        answerKeys: ["yes", "no"],
        answerProbabilities: [
          { stateKey: "s0", probabilities: [0.95, 0.05] },
          { stateKey: "s1", probabilities: [0.05, 0.95] }
        ],
        burden: 0.1,
        privacyCost: 0.1,
        consent: true,
        cooldownActive: false
      },
      {
        questionKey: "irrelevant",
        answerKeys: ["yes", "no"],
        answerProbabilities: [
          { stateKey: "s0", probabilities: [0.5, 0.5] },
          { stateKey: "s1", probabilities: [0.5, 0.5] }
        ],
        consent: true,
        cooldownActive: false
      }
    ],
    utility: { informationWeight: 1, burdenWeight: 0.2, privacyWeight: 0.2 },
    posteriorSupported: true,
    minimumNetUtility: 0,
    questionTextByKey,
    dataOrigin: "synthetic",
    ...overrides
  };
}

function extraction(): NonNullable<EvidenceUtilityResearchInput["extraction"]> {
  return {
    extractions: [
      { itemKey: "a", predicted: "present" },
      { itemKey: "b", predicted: "present" },
      { itemKey: "c", predicted: "absent" },
      { itemKey: "d", predicted: "abstain" }
    ],
    labels: [
      { itemKey: "a", truth: "present", source: "independent_human" },
      { itemKey: "b", truth: "absent", source: "independent_human" },
      { itemKey: "c", truth: "present", source: "independent_human" },
      { itemKey: "d", truth: "present", source: "independent_human" }
    ]
  };
}

function stage(outcome: EvidenceUtilityOutcome, stageName: "decide" | "score") {
  const found = outcome.executions.find((entry) => entry.result.stage === stageName);
  assert.ok(found);
  return found;
}

function gateInput(outcome: EvidenceUtilityOutcome) {
  return {
    proposal: outcome.followUpProposal,
    reply: "我记录了这一条。",
    message: "今天又完成了练习。",
    intent: "record_opportunity",
    recentFollowUpCount: 0,
    durable: true
  };
}

test("real decide/score persists a proposal that still passes through the existing follow-up gate", async () => {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const job = await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "assistant",
      subjectId: "follow-up",
      modelCode: "evidence-utility-v1",
      requestSource: "ai_request",
      jobType: "evidence_utility",
      dedupeKey: `utility-test-${randomUUID()}`,
      status: "CLAIMED",
      attempts: 1,
      requestedRevision: 2,
      leaseToken: "utility-current-lease",
      claimExpiresAt: new Date(Date.now() + 600_000)
    },
    select: { id: true }
  });
  const outcome = await runEvidenceUtilityResearch(input({ jobId: job.id, extraction: extraction() }), runtime);
  assert.equal(outcome.modelCode, "evidence-utility-v1");
  assert.equal(outcome.mode, "utility");
  assert.equal(outcome.adoptionAllowed, false);
  assert.equal(outcome.executions.length, 2);
  const decided = stage(outcome, "decide");
  assert.equal(decided.result.output.decision, "ask");
  assert.equal(decided.result.output.questionKey, "diagnostic");
  assert.equal(outcome.followUpProposal?.followUp, questionTextByKey.diagnostic);
  assert.equal(outcome.followUpProposal?.adoptionAllowed, false);
  const scored = stage(outcome, "score");
  assert.equal(scored.result.output.truePositive, 1);
  assert.equal(scored.result.output.falsePositive, 1);
  assert.equal(scored.result.output.falseNegative, 1);
  assert.equal(scored.result.output.abstain, 1);
  assert.equal(scored.result.output.labelSource, "independent human label; not model output");
  const scoreRequest = JSON.parse(scored.trace.requestText) as {
    payload: { input: { labels: Record<string, unknown>[] } };
  };
  assert.ok(scoreRequest.payload.input.labels.every((label) => label.source === undefined));

  assert.equal(evaluateEvidenceUtilityFollowUp(gateInput(outcome)).allowed, true);
  assert.equal(evaluateEvidenceUtilityFollowUp({
    ...gateInput(outcome), recentFollowUpCount: 1
  }).reason, "frequency_limit");
  assert.equal(evaluateEvidenceUtilityFollowUp({
    ...gateInput(outcome), durable: false
  }).reason, "no_durable_receipt");
  assert.equal(evaluateEvidenceUtilityFollowUp({
    ...gateInput(outcome), intent: "chat"
  }).reason, "intent_not_eligible");

  assert.deepEqual(await persistEvidenceUtilityOutcome(db, {
    userId: user.id,
    fence: {
      jobId: job.id,
      leaseToken: "utility-current-lease",
      attempt: 1,
      requestedRevision: 2
    }
  }, outcome), { persisted: true });
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } });
  const persisted = stored.result as unknown as EvidenceUtilityOutcome;
  assert.equal(stored.status, "DONE");
  assert.equal(stored.modelVersion, "evidence-utility-v1@0.1.0");
  assert.equal(stored.engineSha256, expectedSha256);
  assert.equal(persisted.executions.length, 2);
  assert.equal(persisted.followUpProposal?.questionKey, "diagnostic");
  assert.ok(persisted.executions.every((entry) => entry.trace.resourceUsage !== undefined));
  for (const entry of persisted.executions) {
    assert.equal(entry.trace.requestHash, createHash("sha256").update(entry.trace.requestText).digest("hex"));
    assert.equal(entry.trace.responseHash, createHash("sha256").update(entry.trace.responseText).digest("hex"));
    assert.equal(entry.result.adoptionAllowed, false);
  }
  assert.equal(await db.assistantAction.count({ where: { userId: user.id } }), 0);
});

test("no consent, cooldown, zero information, unsupported posterior and non-positive utility never act", async () => {
  const diagnostic = input().questions[0]!;
  const irrelevant = input().questions[1]!;
  const { consent: _consent, ...withoutConsent } = diagnostic;
  const cases: { name: string; value: EvidenceUtilityResearchInput; reason: string; evaluation?: string }[] = [
    {
      name: "missing consent",
      value: input({ questions: [withoutConsent] }),
      reason: "NO_CONSENTED_QUESTION",
      evaluation: "NO_CONSENT"
    },
    {
      name: "no consent",
      value: input({ questions: [{ ...diagnostic, consent: false }] }),
      reason: "NO_CONSENTED_QUESTION",
      evaluation: "NO_CONSENT"
    },
    {
      name: "cooldown",
      value: input({ questions: [{ ...diagnostic, cooldownActive: true }] }),
      reason: "NO_CONSENTED_QUESTION",
      evaluation: "COOLDOWN_ACTIVE"
    },
    {
      name: "zero information",
      value: input({ questions: [irrelevant] }),
      reason: "NO_POSITIVE_NET_UTILITY",
      evaluation: "UNINFORMATIVE"
    },
    {
      name: "unsupported posterior",
      value: input({ posteriorSupported: false }),
      reason: "POSTERIOR_UNSUPPORTED"
    },
    {
      name: "no positive utility",
      value: input({ questions: [{ ...diagnostic, burden: 10, privacyCost: 10 }] }),
      reason: "NO_POSITIVE_NET_UTILITY"
    }
  ];
  for (const entry of cases) {
    const outcome = await runEvidenceUtilityResearch(entry.value, runtime);
    const decided = stage(outcome, "decide");
    assert.equal(decided.result.output.decision, "no_action", entry.name);
    assert.equal(decided.result.output.reasonCode, entry.reason, entry.name);
    assert.equal(outcome.followUpProposal, null, entry.name);
    assert.equal(evaluateEvidenceUtilityFollowUp(gateInput(outcome)).reason, "no_question", entry.name);
    if (entry.evaluation) {
      const questions = decided.result.output.questions as Record<string, unknown>[];
      assert.ok(questions.some((question) => question.reason === entry.evaluation), entry.name);
    }
  }
});

test("extraction scoring requires independent human labels and complete label coverage", async () => {
  const badLabels = extraction();
  badLabels.labels = badLabels.labels.map((label) => ({
    ...label,
    source: "model_output" as "independent_human"
  }));
  await assert.rejects(
    runEvidenceUtilityResearch(input({ extraction: badLabels }), runtime),
    /INDEPENDENT_LABEL_REQUIRED/
  );

  const missing = extraction();
  missing.labels = missing.labels.filter((label) => label.itemKey !== "b");
  const outcome = await runEvidenceUtilityResearch(input({ extraction: missing }), runtime);
  assert.equal(stage(outcome, "score").result.status, "INVALID");
  assert.deepEqual(stage(outcome, "score").result.reasonCodes, ["MISSING_LABEL"]);
  assert.equal(outcome.adoptionAllowed, false);
});

test("the existing rejection gate still refuses sensitive utility proposals", async () => {
  const outcome = await runEvidenceUtilityResearch(input({
    questions: [input().questions[0]!],
    questionTextByKey: { diagnostic: "请告诉我你的密码" }
  }), runtime);
  assert.equal(outcome.followUpProposal?.followUp, "请告诉我你的密码");
  assert.equal(evaluateEvidenceUtilityFollowUp(gateInput(outcome)).reason, "sensitive_request");
});
