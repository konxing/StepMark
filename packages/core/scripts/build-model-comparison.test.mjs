import test from "node:test";
import assert from "node:assert/strict";
import { buildComparison } from "./build-model-comparison.mjs";

test("comparison report preserves synthetic and not-run status", () => {
  const result = buildComparison([
    {
      id: "state-space",
      synthetic: true,
      status: "completed",
      baseline: "last-observation",
      metrics: { candidate: 0.8, baseline: 1.2 },
      decision: "research_only",
      limitations: ["synthetic only"]
    },
    {
      id: "half-life-real",
      synthetic: false,
      status: "not_run",
      reason: "no licensed individual retrieval dataset"
    }
  ]);
  assert.equal(result.summary.completed, 1);
  assert.equal(result.summary.notRun, 1);
  assert.match(result.markdown, /synthetic only/);
  assert.match(result.markdown, /no licensed individual retrieval dataset/);
  assert.match(result.markdown, /## 实际指标/);
  assert.match(result.markdown, /candidate/);
  assert.match(result.markdown, /0\.8/);
});

test("ADOPT requires holdout metrics", () => {
  assert.throws(
    () =>
      buildComparison([
        {
          id: "bad",
          synthetic: false,
          status: "completed",
          decision: "ADOPT",
          metrics: {}
        }
      ]),
    /holdout/i
  );
});
