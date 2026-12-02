import test from "node:test";
import assert from "node:assert/strict";
import { ABILITY_RESEARCH_CAPABILITIES } from "../src/server/research/research-capabilities";
import { parseAiResearchPlan } from "../src/server/research/research-ai-planner";
import { resolveResearchPlan } from "../src/server/research/research-planner";

const input = {
  jobType: "ability_measurement" as const,
  modelCode: "ability-dynamic-irt-v1",
  abilityCode: "all",
  capabilities: ABILITY_RESEARCH_CAPABILITIES
};

test("AI research selection is accepted only inside the executable describe intersection", () => {
  const plan = parseAiResearchPlan({
    modelCode: "ability-irt-research-v1",
    mode: "measurement",
    stage: "select",
    rationale: "The declared measurement mode matches this four-ability evidence job."
  }, input);
  assert.equal(plan.modelCode, "ability-irt-research-v1");
  assert.equal(plan.mode, "measurement");
  assert.equal(plan.stage, "select");
  assert.equal(plan.adoptionAllowed, false);
});

test("pending, wrong-mode and malformed AI selections fail closed", () => {
  for (const candidate of [
    {
      modelCode: "ability-context-v1",
      mode: "measurement",
      stage: "select",
      rationale: "This pending model must not be selected."
    },
    {
      modelCode: "ability-irt-research-v1",
      mode: "volatility",
      stage: "select",
      rationale: "The mode does not match the measurement job."
    },
  ]) {
    assert.throws(() => parseAiResearchPlan(candidate, input), /RESEARCH_PLAN_MISMATCH/);
  }
  assert.throws(
    () => parseAiResearchPlan({
      modelCode: "ability-irt-research-v1",
      mode: "measurement",
      stage: "decide",
      rationale: "The stage is outside this planner contract."
    }, input),
    /INVALID_AI_RESEARCH_PLAN/
  );
  assert.throws(
    () => parseAiResearchPlan({ modelCode: null, mode: "measurement" }, input),
    /INVALID_AI_RESEARCH_PLAN/
  );
});

test("planning distinguishes AI selection, no-provider mode and rejected-AI fallback", async () => {
  const withoutAi = await resolveResearchPlan(input);
  assert.equal(withoutAi.source, "deterministic_no_provider");
  assert.equal(withoutAi.plan.mode, "measurement");

  const ai = await resolveResearchPlan(input, async (received) => {
    assert.equal(received.capabilities, input.capabilities);
    return {
      modelCode: "ability-irt-research-v1",
      mode: "measurement",
      stage: "select",
      rationale: "AI selected the declared measurement capability."
    };
  });
  assert.equal(ai.source, "ai");
  assert.equal(ai.plan.rationale, "AI selected the declared measurement capability.");

  for (const planner of [
    async () => ({
      modelCode: "ability-context-v1",
      mode: "measurement" as const,
      stage: "select" as const,
      rationale: "Attempt to select a pending model."
    }),
    async () => { throw new Error("AI_TIMEOUT"); }
  ]) {
    const fallback = await resolveResearchPlan(input, planner);
    assert.equal(fallback.source, "deterministic_after_ai_failure");
    assert.equal(fallback.plan.modelCode, "ability-irt-research-v1");
    assert.equal(fallback.plan.mode, "measurement");
    assert.match(fallback.plan.rationale, /AI proposal was not executed/i);
  }
});
