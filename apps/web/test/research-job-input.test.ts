import test from "node:test";
import assert from "node:assert/strict";
import {
  parseEvidenceUtilityInputPayload,
  parseHabitAbilityInputPayload,
  parseVersionedResearchInputPayload
} from "../src/server/research/research-job-input";

const utility = {
  states: [
    { stateKey: "uncertain", posterior: 0.4 },
    { stateKey: "ready", posterior: 0.6 }
  ],
  questions: [{
    questionKey: "starting-feeling",
    answerKeys: ["yes", "no"],
    answerProbabilities: [
      { stateKey: "uncertain", probabilities: [0.9, 0.1] },
      { stateKey: "ready", probabilities: [0.2, 0.8] }
    ],
    burden: 0.1,
    privacyCost: 0,
    consent: true,
    cooldownActive: false
  }],
  utility: { informationWeight: 1, burdenWeight: 0.2, privacyWeight: 0.2 },
  posteriorSupported: true,
  minimumNetUtility: 0,
  probabilityTolerance: 0.000001,
  extraction: {
    extractions: [{ itemKey: "item-a", predicted: "present" }],
    labels: [{ itemKey: "item-a", truth: "present", source: "independent_human" }]
  },
  questionTextByKey: { "starting-feeling": "开始前你通常是什么感觉？" },
  dataOrigin: "authorized_product_sample"
} as const;

test("B02/B04 accept only the versioned research envelope", () => {
  assert.deepEqual(parseVersionedResearchInputPayload({ schemaVersion: 1 }), { schemaVersion: 1 });
  for (const invalid of [null, {}, { schemaVersion: 2 }, { schemaVersion: 1, note: "raw" }]) {
    assert.throws(() => parseVersionedResearchInputPayload(invalid), /RESEARCH_INPUT_INVALID/);
  }
});

test("B10 reads ability identity only from its strict payload and whitelist", () => {
  const valid = { schemaVersion: 1, abilityCode: "thinking", habitIndicator: "practice_volume" };
  assert.deepEqual(parseHabitAbilityInputPayload(valid), valid);
  for (const invalid of [
    null,
    { ...valid, abilityCode: "all" },
    { ...valid, abilityCode: "dedupeKey:prediction" },
    { ...valid, habitIndicator: "unknown" },
    { ...valid, message: "raw user message" }
  ]) {
    assert.throws(() => parseHabitAbilityInputPayload(invalid), /RESEARCH_INPUT_INVALID/);
  }
});

test("B08 round-trips the complete calibrated DTO without Worker-owned fields", () => {
  const parsed = parseEvidenceUtilityInputPayload({ schemaVersion: 1, ...utility });
  assert.deepEqual(parsed.states, utility.states);
  assert.deepEqual(parsed.questions, utility.questions);
  assert.deepEqual(parsed.questionTextByKey, utility.questionTextByKey);
  assert.deepEqual(parsed.extraction, utility.extraction);
  assert.equal(parsed.posteriorSupported, true);
  assert.equal(parsed.schemaVersion, 1);

  const { posteriorSupported: _required, ...withoutSupport } = utility;
  for (const invalid of [
    { ...utility },
    { schemaVersion: 1, ...withoutSupport },
    { schemaVersion: 1, ...utility, jobId: "caller-owned" },
    { schemaVersion: 1, ...utility, asOfMs: 123 },
    { schemaVersion: 1, ...utility, message: "raw user message" },
    { schemaVersion: 1, ...utility, note: "raw note" },
    { schemaVersion: 1, ...utility, apiKey: "secret" }
  ]) {
    assert.throws(() => parseEvidenceUtilityInputPayload(invalid), /RESEARCH_INPUT_INVALID/);
  }
});

test("B08 rejects unsupported posterior masquerading as a calibrated distribution", () => {
  assert.throws(() => parseEvidenceUtilityInputPayload({
    schemaVersion: 1,
    ...utility,
    states: [{ stateKey: "uncertain", posterior: 0.1 }, { stateKey: "ready", posterior: 0.1 }]
  }), /RESEARCH_INPUT_INVALID/);
  assert.throws(() => parseEvidenceUtilityInputPayload({
    schemaVersion: 1,
    ...utility,
    questions: [{ ...utility.questions[0], answerProbabilities: [{
      stateKey: "uncertain", probabilities: [1, 0]
    }] }]
  }), /RESEARCH_INPUT_INVALID/);
});
