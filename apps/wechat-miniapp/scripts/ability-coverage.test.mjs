import test from "node:test";
import assert from "node:assert/strict";
import abilityDisplay from "../lib/ability-display.js";

test("coverage advice only expands in details and never fills a missing weekly delta", () => {
  const item = { abilityCode: "expression", title: "表达能力", scale: "0_100", overallScore: null,
    displayedTrack: { score: 0, label: "准确性" }, model: { version: "2" },
    coverage: { labels: ["准确性"], missingLabels: [], observed: 1, required: 4 },
    delta: { comparable: false, value: null }, evidence: [], tracks: [], relatedHabits: [] };
  const taskCoverageNote = "两周的题型与情境组合没有重合。";
  const [legacy, current] = abilityDisplay.displayAbilityDetails([item, { ...item, taskCoverageNote }]);
  assert.equal(legacy.taskCoverageNote, "");
  assert.equal(current.taskCoverageNote, taskCoverageNote);
  assert.equal(current.delta, "");
  assert.equal(current.detailScoreText, "0.00 / 100");
  assert.equal(abilityDisplay.displayAbilities([{ ...item, taskCoverageNote }], ["expression"])[0].taskCoverageNote, undefined);
  const weeklyMaterialNote = "同材料复练 3 次。";
  const matched = { ...item, weeklyMaterialNote, delta: { comparable: true, value: 25 } };
  const [available, missing] = abilityDisplay.displayAbilityDetails([matched, { ...item, weeklyMaterialNote }]);
  assert.equal(available.delta, "+25.00");
  assert.equal(available.weeklyMaterialNote, weeklyMaterialNote);
  assert.equal(missing.weeklyMaterialNote, "");
  assert.equal(abilityDisplay.displayAbilities([matched], ["expression"])[0].weeklyMaterialNote, undefined);
});
