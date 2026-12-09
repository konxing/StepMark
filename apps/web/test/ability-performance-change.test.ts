import assert from "node:assert/strict";
import test from "node:test";
import { abilityGrowthRubricVersion, replayAbilityGrowth, summarizeAbilityGrowth, type AbilityGrowthObservation } from "@stepmark/core";
import { projectAbilityPerformanceChange } from "../src/server/ability-growth-summary";

test("reassessing an unchanged current-week source cannot turn a higher AI estimate into weekly improvement", () => {
  const row = (id: string, localDate: string, level: 2 | 4): AbilityGrowthObservation => ({
    id, taskId: id, episodeKey: id, localDate, level, subdimension: "hypothesis_testing",
    rubricVersion: abilityGrowthRubricVersion, assistance: "independent", difficulty: "moderate", referenceScope: "problem_solving",
    evidenceTier: "inspectable_artifact", reviewStatus: "ai_reviewed", independentContribution: true, taskContext: "analysis"
  });
  const seeds = [row("a", "2026-11-01", 2), row("b", "2026-11-01", 2), row("c", "2026-11-02", 2)];
  const summary = (level: 2 | 4) => summarizeAbilityGrowth(replayAbilityGrowth({
    abilityCode: "thinking", observations: [...seeds, row("same-current-week-source", "2026-12-08", level)],
    practices: [], throughDate: "2026-12-09"
  }), "2026-12-09");
  const original = summary(2), revised = summary(4);
  assert.equal(original.independentTaskCount, revised.independentTaskCount);
  assert.equal(original.lastPerformanceAt, revised.lastPerformanceAt);
  assert.ok(revised.delta.value! > 0);
  for (const reason of ["source_correction", "model_revision"]) {
    const visible = projectAbilityPerformanceChange(revised.delta, [{ date: "2026-12-08", score: revised.displayedTrack!.score }],
      { reason, scopeChanged: false });
    assert.equal(visible.delta.comparable, false);
    assert.equal(visible.delta.value, null);
    assert.deepEqual(visible.trend, []);
  }
  assert.equal(projectAbilityPerformanceChange(revised.delta, [], { reason: "new_performance", scopeChanged: false }).delta.comparable, true);
});
