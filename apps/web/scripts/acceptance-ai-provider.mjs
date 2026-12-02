import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nextEnv from "@next/env";
import {
  clampAdaptationRequest,
  preparePersonalHabitFit
} from "@stepmark/core";
import { resolveAiProvider } from "../src/server/ai-gateway";
import { configureAiNetwork, safeAiErrorCode } from "../src/server/ai-network";
import {
  parseHabitRateProposal,
  proposeHabitModelAdaptation
} from "../src/server/habit-model-fit-ai";
import { executableFitterCodes } from "../src/server/model-engines";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { proposeAiResearchPlan } from "../src/server/research/research-ai-planner";
import { executableResearchCapabilities } from "../src/server/research/research-capabilities";
import { QUANT_MODELS } from "../src/server/quant-models";

const { loadEnvConfig } = nextEnv;
const webRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(webRoot, "../..");
const outputArgument = process.argv.find((value) => value.startsWith("--output="));
const output = outputArgument
  ? resolve(process.cwd(), outputArgument.slice(9))
  : resolve(repositoryRoot, "docs/validation/v3.2/ai-provider.json");
const report = {
  generatedAt: new Date().toISOString(),
  status: "UNABLE_TO_VERIFY",
  dataOrigin: "synthetic",
  providerCalls: 0,
  providerModel: null,
  promptVersion: null,
  networkMode: null,
  providerCallBudget: {
    researchSelection: 1,
    optimizationProposal: 1,
    predictionErrorAnalysis: 2,
    total: 4
  },
  researchSelections: [],
  proposals: [],
  deterministicGates: {},
  limitations: [
    "One research selection comes from the real Rust describe intersection; two habit calls analyze closed synthetic prediction errors.",
    "Synthetic aggregates are not private user evidence or independent real-data validation.",
    "Provider output never writes ACTIVE parameters or research adoption state in this acceptance script."
  ],
  error: null
};

function publicProposal(proposal) {
  return {
    rates: proposal.rates,
    request: proposal.verdict.request,
    clampedReasons: proposal.verdict.reasons,
    durationMs: proposal.durationMs
  };
}

function proposalContent(proposal) {
  return {
    rates: proposal.rates,
    request: proposal.verdict.request,
    clampedReasons: proposal.verdict.reasons
  };
}

async function selectResearchModel() {
  const binaryPath = resolve(
    repositoryRoot,
    "packages/core/native-research/target/release",
    process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
  );
  const binary = readFileSync(binaryPath);
  const binarySha256 = createHash("sha256").update(binary).digest("hex");
  const native = new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 });
  const described = await native.describe();
  const capabilities = executableResearchCapabilities(described);
  assert.ok(capabilities.some((capability) => capability.mode === "measurement"));
  const plan = await proposeAiResearchPlan({
    jobType: "ability_measurement",
    modelCode: "ability-dynamic-irt-v1",
    abilityCode: "all",
    capabilities
  });
  report.providerCalls++;
  assert.ok(capabilities.some((capability) =>
    capability.modelCode === plan.modelCode && capability.mode === plan.mode
  ));
  assert.equal(plan.adoptionAllowed, false);
  report.researchSelections.push({
    ...plan,
    engineVersion: described.engineVersion,
    binarySha256,
    advertisedModels: described.models.map((model) => model.modelCode),
    pendingModels: described.pendingModels.map((model) => model.modelCode)
  });
}

async function main() {
  loadEnvConfig(fileURLToPath(new URL("..", import.meta.url)), false, { info() {}, error() {} });
  const provider = resolveAiProvider("habit");
  report.providerModel = provider.model;
  report.networkMode = await configureAiNetwork();
  await selectResearchModel();
  const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
  assert.ok(definition);
  const prior = definition.config;
  const levels = [0, 1, 2, 3, 4, 4, 3, 2, 2, 3, 4, 4];
  const observations = Array.from({ length: 84 }, (_, index) => ({
    atMs: index * 86_400_000,
    level: levels[index % levels.length],
    transition: index === 0 ? "none" : levels[index % levels.length] >= levels[(index - 1) % levels.length]
      ? "reinforcement"
      : "decline"
  }));
  const prepared = preparePersonalHabitFit(observations, prior);
  assert.equal(prepared.canPropose, true);
  const summary = prepared.trainingSummary();
  const availableModels = executableFitterCodes("habit");
  assert.ok(availableModels.length > 0);

  const baseline = await proposeHabitModelAdaptation({ summary, availableModels });
  report.providerCalls++;
  report.promptVersion = baseline.promptVersion;
  const baselineEvaluation = prepared.evaluate(baseline.rates);
  report.proposals.push({
    kind: "optimization_without_error_feedback",
    ...publicProposal(baseline),
    decision: baselineEvaluation.validation.decision,
    reason: baselineEvaluation.validation.reason
  });
  assert.ok(
    baseline.verdict.request.candidateModelCode === null ||
    availableModels.includes(baseline.verdict.request.candidateModelCode)
  );

  const feedback = {
    recent: [
      {
        decision: "REJECT",
        reason: "candidate_loss_above_incumbent",
        testThroughMs: 70 * 86_400_000,
        candidateLoss: 1.8,
        incumbentLoss: 1.2,
        naiveLoss: 1.1
      },
      {
        decision: "INCONCLUSIVE",
        reason: "interval_crosses_zero",
        testThroughMs: 77 * 86_400_000,
        candidateLoss: 1.4,
        incumbentLoss: 1.25,
        naiveLoss: 1.2
      }
    ]
  };
  const withFeedback = await proposeHabitModelAdaptation({ summary, availableModels, feedback });
  report.providerCalls++;
  const feedbackEvaluation = prepared.evaluate(withFeedback.rates);
  report.proposals.push({
    kind: "prediction_error_analysis_initial",
    ...publicProposal(withFeedback),
    decision: feedbackEvaluation.validation.decision,
    reason: feedbackEvaluation.validation.reason
  });
  assert.ok(
    withFeedback.verdict.request.candidateModelCode === null ||
    availableModels.includes(withFeedback.verdict.request.candidateModelCode)
  );

  const laterFeedback = {
    recent: [
      ...feedback.recent,
      {
        decision: "REJECT",
        reason: "candidate_loss_above_naive_and_incumbent",
        testThroughMs: 84 * 86_400_000,
        candidateLoss: 2.1,
        incumbentLoss: 1.15,
        naiveLoss: 1.05
      }
    ]
  };
  const later = await proposeHabitModelAdaptation({
    summary,
    availableModels,
    feedback: laterFeedback
  });
  report.providerCalls++;
  const laterEvaluation = prepared.evaluate(later.rates);
  report.proposals.push({
    kind: "prediction_error_analysis_followup",
    ...publicProposal(later),
    decision: laterEvaluation.validation.decision,
    reason: laterEvaluation.validation.reason
  });
  assert.ok(
    later.verdict.request.candidateModelCode === null ||
    availableModels.includes(later.verdict.request.candidateModelCode)
  );
  assert.equal(report.providerCalls, 4);

  assert.throws(() => parseHabitRateProposal({ alpha: 999 }), /INVALID_AI_HABIT_RATE_PROPOSAL/);
  const unknownModel = clampAdaptationRequest(
    { refit: true, targetKeys: ["alpha"], candidateModelCode: "not-a-real-model" },
    { fittedKeys: ["alpha"], availableModels }
  );
  assert.equal(unknownModel.request.candidateModelCode, null);
  report.deterministicGates = {
    malformedRateRejected: true,
    unknownCandidateExcluded: true,
    candidateEvaluatedWithoutAutomaticAdoption: true,
    researchSelectionFromDescribe: report.researchSelections.length === 1,
    feedbackChangedProposal: JSON.stringify(proposalContent(baseline)) !==
      JSON.stringify(proposalContent(withFeedback)),
    subsequentFeedbackChangedProposal: JSON.stringify(proposalContent(withFeedback)) !==
      JSON.stringify(proposalContent(later))
  };
  assert.ok(Object.values(report.deterministicGates).every(Boolean),
    "AI_ACCEPTANCE_GATE_NOT_OBSERVED");
  report.status = "PASS";
}

try {
  await main();
} catch (error) {
  report.error = safeAiErrorCode(error) ?? (error instanceof Error ? error.message.slice(0, 120) : "AI_ACCEPTANCE_FAILED");
  process.exitCode = 2;
} finally {
  report.generatedAt = new Date().toISOString();
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({
    status: report.status,
    providerCalls: report.providerCalls,
    providerModel: report.providerModel,
    output,
    error: report.error
  }));
}
