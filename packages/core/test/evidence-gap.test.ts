import test from "node:test";
import assert from "node:assert/strict";
import { scoreEvidenceGap } from "../src/evidence-gap.js";

const NOW = 1_000 * 86_400_000;

test("sparse evidence scores a higher gap than well-covered evidence", () => {
  const sparse = scoreEvidenceGap(
    {
      observedDays: 2,
      targetDays: 12,
      comparableRatings: 2,
      expectedRatings: 12,
      conflictRatio: 0,
      unknownRate: 0.5,
      relevance: 1,
      lastPromptAtMs: null,
      cooldownMs: 0
    },
    NOW
  );
  const covered = scoreEvidenceGap(
    {
      observedDays: 14,
      targetDays: 12,
      comparableRatings: 20,
      expectedRatings: 12,
      conflictRatio: 0,
      unknownRate: 0,
      relevance: 1,
      lastPromptAtMs: null,
      cooldownMs: 0
    },
    NOW
  );
  assert.ok(sparse.score > covered.score);
  assert.equal(sparse.shouldAsk, true);
  assert.equal(covered.shouldAsk, false);
  assert.ok(sparse.reasons.includes("low_coverage"));
  assert.ok(sparse.reasons.includes("few_comparable_ratings"));
  assert.ok(covered.reasons.length === 0);
});

test("conflicting or unknown evidence raises the gap for relevant questions", () => {
  const clean = scoreEvidenceGap(
    {
      observedDays: 12,
      targetDays: 12,
      comparableRatings: 12,
      expectedRatings: 12,
      conflictRatio: 0,
      unknownRate: 0,
      relevance: 1,
      lastPromptAtMs: null,
      cooldownMs: 0
    },
    NOW
  );
  const conflicted = scoreEvidenceGap(
    {
      observedDays: 12,
      targetDays: 12,
      comparableRatings: 12,
      expectedRatings: 12,
      conflictRatio: 1,
      unknownRate: 1,
      relevance: 1,
      lastPromptAtMs: null,
      cooldownMs: 0
    },
    NOW
  );
  assert.ok(conflicted.score > clean.score);
  assert.ok(conflicted.reasons.includes("conflicting_evidence"));
  assert.ok(conflicted.reasons.includes("unknown_states"));
});

test("cooldown and irrelevance suppress a question even when gaps exist", () => {
  const cooling = scoreEvidenceGap(
    {
      observedDays: 1,
      targetDays: 12,
      comparableRatings: 1,
      expectedRatings: 12,
      conflictRatio: 1,
      unknownRate: 1,
      relevance: 1,
      lastPromptAtMs: NOW - 60_000,
      cooldownMs: 86_400_000
    },
    NOW
  );
  assert.equal(cooling.shouldAsk, false);
  assert.ok(cooling.reasons.includes("cooldown_active"));
  const irrelevant = scoreEvidenceGap(
    {
      observedDays: 1,
      targetDays: 12,
      comparableRatings: 1,
      expectedRatings: 12,
      conflictRatio: 1,
      unknownRate: 1,
      relevance: 0.1,
      lastPromptAtMs: null,
      cooldownMs: 0
    },
    NOW
  );
  assert.equal(irrelevant.shouldAsk, false);
});

test("invalid signals are rejected instead of producing a silent score", () => {
  assert.throws(
    () =>
      scoreEvidenceGap(
        {
          observedDays: -1,
          targetDays: 12,
          comparableRatings: 0,
          expectedRatings: 12,
          conflictRatio: 0,
          unknownRate: 0,
          relevance: 1,
          lastPromptAtMs: null,
          cooldownMs: 0
        },
        NOW
      ),
    RangeError
  );
});
