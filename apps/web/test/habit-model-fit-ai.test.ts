import test from "node:test";
import assert from "node:assert/strict";
import {
  parseHabitRateProposal,
  proposeHabitModelAdaptation
} from "../src/server/habit-model-fit-ai";

test("adaptation uses only training aggregates and returns bounded fitted rates", async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    provider: process.env.AI_HABIT_PROVIDER,
    key: process.env.AI_HABIT_API_KEY,
    model: process.env.AI_HABIT_MODEL
  };
  let requestBody: any;
  try {
    process.env.AI_HABIT_PROVIDER = "deepseek";
    process.env.AI_HABIT_API_KEY = "fixture-only";
    process.env.AI_HABIT_MODEL = "deepseek-flash";
    globalThis.fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body));
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rates: { alpha: 0.14, beta: 0.2 },
                adaptation: {
                  refit: true,
                  targetKeys: ["alpha", "beta"],
                  priorLayer: "user",
                  evidenceWeight: "conservative",
                  searchRadius: 0.02,
                  strategy: "fine",
                  candidateModelCode: null,
                  rationale: "steady"
                }
              })
            },
            finish_reason: "stop"
          }
        ]
      });
    };
    const rate = {
      key: "alpha" as const,
      transition: "reinforcement" as const,
      current: 0.1,
      math: 0.13,
      comparableNextRatings: 9,
      meanNextChange: 0.44
    };
    const training = { observationDays: 28, ratingCounts: [2, 5, 8, 9, 4], rates: [rate] };
    const allowedModels = ["habit-state-space-v1", "habit-evidence-baseline-v1"];
    const summaryWithExtraFields = {
      ...training,
      userId: "private-id",
      holdoutLoss: 1.3,
      rates: [{ ...rate, note: "private note" }]
    };
    const outcome = await proposeHabitModelAdaptation({
      summary: summaryWithExtraFields,
      availableModels: allowedModels,
      feedback: {
        recent: [
          {
            decision: "REJECT",
            reason: "not_better_than_last",
            testThroughMs: 1_000,
            candidateLoss: 1.2,
            incumbentLoss: 1.1,
            naiveLoss: 1.0
          }
        ]
      }
    });
    // beta is not a fitted key and alpha's 0.14 stays inside the 0.02 radius.
    assert.deepEqual(outcome.rates, { alpha: 0.14 });
    assert.deepEqual(outcome.verdict.request.targetKeys, ["alpha"]);
    assert.equal(outcome.verdict.request.searchRadius, 0.02);
    assert.equal(outcome.verdict.request.strategy, "fine");
    assert.ok(outcome.verdict.reasons.includes("unsupported_target_removed"));
    assert.equal(outcome.promptVersion, "habit-adaptation-v3");
    assert.equal(requestBody.response_format.type, "json_object");
    assert.ok(requestBody.messages[0].content.includes("JSON"));
    assert.deepEqual(JSON.parse(requestBody.messages[1].content), {
      summary: training,
      allowedModels,
      feedback: {
        recent: [
          {
            decision: "REJECT",
            reason: "not_better_than_last",
            testThroughMs: 1_000,
            candidateLoss: 1.2,
            incumbentLoss: 1.1,
            naiveLoss: 1.0
          }
        ]
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries({
      AI_HABIT_PROVIDER: originalEnv.provider,
      AI_HABIT_API_KEY: originalEnv.key,
      AI_HABIT_MODEL: originalEnv.model
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("AI rate parsing keeps only finite supported numeric proposals", () => {
  assert.deepEqual(parseHabitRateProposal({ alpha: 0.12, beta: null, rho: null }), {
    alpha: 0.12
  });
  assert.deepEqual(parseHabitRateProposal({ alpha: null, beta: null, rho: null }), {});
});

test("AI rate parsing rejects malformed or out-of-range values", () => {
  for (const raw of [
    null,
    [],
    { alpha: "0.12" },
    { alpha: 0 },
    { alpha: 0.5 },
    { alpha: Number.NaN },
    { alpha: 0.12, extra: 0.2 }
  ]) {
    assert.throws(() => parseHabitRateProposal(raw), /INVALID_AI_HABIT_RATE_PROPOSAL/);
  }
});
