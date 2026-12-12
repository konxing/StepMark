import assert from "node:assert/strict";
import test from "node:test";
import { abilityGrowthRubricVersion } from "../src/ability-catalog.ts";
import type { AbilityGrowthObservation } from "../src/ability-growth-input.ts";
import { replayAbilityGrowth, summarizeAbilityGrowth } from "../src/ability-growth.ts";
import { identifyWrittenWeeklyTaskForm } from "../src/ability-weekly-comparison.ts";

const today = "2026-11-12";
const dateAtAge = (age: number) => new Date(Date.UTC(2026, 10, 12 - age)).toISOString().slice(0, 10);
const action = (short: boolean) => short ? "我今天独立做了一道简答题：解释交换路径。" : "我完成了一份多源材料分析报告，核对三份资料。";
function rows(mix: string, ages: number[], prefix: string, levels: [0 | 1 | 2 | 3 | 4, 0 | 1 | 2 | 3 | 4]): AbilityGrowthObservation[] {
  return [...mix].map((form, index) => {
    const short = form === "S";
    const id = `${prefix}-${index}`;
    const weeklyTaskForm = identifyWrittenWeeklyTaskForm(action(short));
    assert.ok(weeklyTaskForm);
    return { id, taskId: id, episodeKey: id, localDate: dateAtAge(ages[index % ages.length]!),
      subdimension: "accuracy", referenceScope: "written_communication", difficulty: "moderate", assistance: "independent",
      rubricVersion: abilityGrowthRubricVersion, assessmentProtocolId: "fixed", level: levels[short ? 0 : 1],
      evidenceTier: "inspectable_artifact", reviewStatus: "ai_reviewed", independentContribution: true,
      taskContext: "writing", weeklyTaskForm };
  });
}
const replay = (observations: AbilityGrowthObservation[]) => replayAbilityGrowth({
  abilityCode: "expression", throughDate: today, observations, practices: []
});
const compare = (observations: AbilityGrowthObservation[]) => summarizeAbilityGrowth(replay(observations), today);

test("a complete pooled graph cannot supply a missing cross-week match or certify transfer", () => {
  const before = rows("SSSMMM", [7, 13], "prior", [1, 2]);
  const after = rows("SSSMMM", [0, 6], "recent", [3, 4]);
  for (const row of before) if (row.weeklyTaskForm === "short_answer") row.taskContext = "analysis";
  for (const row of after) if (row.weeklyTaskForm !== "short_answer") row.taskContext = "analysis";
  const all = [...before, ...after];
  const result = compare(all);
  assert.equal(result.delta.value, null);
  assert.equal(result.weeklyComparison, null);
  assert.match(result.taskCoverageNote!, /准确性.*没有重合/);
  assert.equal(compare(all.map(row => ({ ...row, assistance: "ai_assisted" }))).taskCoverageNote, undefined);
  assert.equal(compare(all.map(row => ({ ...row, assessmentProtocolId: "legacy:unattributed" }))).taskCoverageNote, undefined);
  const historical = replay(all);
  for (const track of historical.tracks) delete track.weeklyEvidence;
  assert.deepEqual(summarizeAbilityGrowth(historical, today).displayedTrack, result.displayedTrack);

  const paired = compare([...before, ...after.map((row, i) => ({ ...row, taskContext: before[i]!.taskContext }))]);
  assert.match(paired.taskCoverageNote!, /难以分开/);
  assert.equal(paired.delta.value, 50);
  assert.deepEqual(paired.displayedTrack, result.displayedTrack);
});

test("task form must be explicit in the source action, not guessed from answer length, topic or conflicting terms", () => {
  assert.equal(identifyWrittenWeeklyTaskForm(action(true)), "short_answer");
  assert.equal(identifyWrittenWeeklyTaskForm(action(false)), "multi_source_analysis");
  for (const text of ["", "我写了一篇很短的报告。", "同事做了短答题，我还没开始。", "如果是短答题我会答。",
    "简答题和多源材料分析都练了一遍。", "我写了一份普通报告。", "我完成了分析，参考了多个来源。"]) {
    assert.equal(identifyWrittenWeeklyTaskForm(text), undefined, text);
  }
});

test("the original 20-task composition reversal cannot report a gain or change the score", () => {
  const prior = rows("LLSLLLSLLL", [11, 11, 10, 10, 9, 9, 8, 8, 7, 7], "prior", [4, 1]);
  const recent = rows("SSLSSSLSSS", [4, 4, 3, 3, 2, 2, 1, 1, 0, 0], "recent", [3, 0]);
  const all = [...prior, ...recent];
  const unknown = all.map(({ weeklyTaskForm, ...row }) => row);
  const summary = compare(all);
  assert.equal(summary.independentTaskCount, 20);
  assert.ok(Math.abs(summary.displayedTrack!.performanceBase - 50.8515005) < 1e-6);
  assert.deepEqual(summary.displayedTrack, compare(unknown).displayedTrack);
  assert.deepEqual(summary.delta, { value: null, window: "7d", comparable: false });
  assert.equal(compare(unknown).weeklyComparison, null);
});

test("matched forms receive equal weights, even when the task mix reverses", () => {
  const a = rows("LLLLSSLLLLSS", [13, 10, 7], "prior", [4, 1]);
  const b = rows("SSSSLLSSSSLL", [6, 3, 0], "recent", [3, 0]);
  const summary = compare([...a, ...b]);
  assert.equal(summary.delta.value, -25);
  assert.deepEqual(summary.weeklyComparison?.taskForms, ["多源材料分析", "短答题"]);
  assert.equal(summary.weeklyComparison?.trend[1]!.score - summary.weeklyComparison?.trend[0]!.score, -25);
  const positive = compare([...rows("LLLLSSLLLLSS", [13, 10, 7], "prior", [3, 0]),
    ...rows("SSSSLLSSSSLL", [6, 3, 0], "recent", [4, 1])]);
  assert.equal(positive.delta.value, 25);
});

test("only matched forms are shown; old, future, duplicate or differently aided work cannot fill a week", () => {
  const recent = rows("SSSS", [6, 0], "recent", [3, 0]);
  const prior = rows("SSSSLLLL", [13, 7], "prior", [2, 1]);
  assert.deepEqual(compare([...prior, ...recent]).weeklyComparison?.taskForms, ["短答题"]);
  assert.equal(compare([...prior, ...recent]).delta.value, 25);
  const nonMatches = [
    rows("LLLL", [13, 7], "prior", [2, 1]),
    rows("SSSS", [14, 90], "old", [2, 1]),
    rows("SSSS", [-2, -1], "future", [2, 1]),
    rows("SSSS", [7], "single-day", [2, 1]),
    prior.map((row) => ({ ...row, taskId: "same-task" })),
    prior.map((row) => ({ ...row, assistance: "ai_assisted" as const })),
    prior.map((row) => ({ ...row, assessmentProtocolId: "different" })),
    prior.map((row) => ({ ...row, evidenceTier: "traceable_process" as const })),
    prior.map(({ weeklyTaskForm, ...row }) => row)
  ];
  for (const other of nonMatches) assert.equal(compare([...other, ...recent]).delta.comparable, false);
});

test("an older saved snapshot keeps its score and must not resurrect the old trend", () => {
  const state = replay([...rows("SSSS", [7, 13], "prior", [2, 0]), ...rows("SSSS", [0, 6], "recent", [3, 0])]);
  const score = summarizeAbilityGrowth(state, today).displayedTrack;
  const legacy = JSON.parse(JSON.stringify(state)) as typeof state;
  for (const track of legacy.tracks) delete track.weeklyEvidence;
  const summary = summarizeAbilityGrowth(legacy, today);
  assert.deepEqual(summary.displayedTrack, score);
  assert.equal(summary.weeklyComparison, null);
});

test("equal grades cannot settle disputed task forms or contexts by assessment ID", () => {
  const all = [...rows("SSS", [7, 13], "prior", [2, 0]), ...rows("SSS", [0, 6], "recent", [3, 0])];
  const work = all.at(-1)!;
  const consensus = compare(all);
  assert.equal(consensus.delta.value, 25);
  for (const disagreement of [{ taskContext: "analysis" }, { weeklyTaskForm: "multi_source_analysis" as const }]) {
    for (const id of ["a", "z"]) {
      const alternative = { ...work, id, ...disagreement };
      const conflicted = compare([alternative, ...all]);
      assert.equal(conflicted.delta.value, null);
      assert.equal(conflicted.independentTaskCount, 6);
      assert.deepEqual(conflicted.displayedTrack, consensus.displayedTrack);
      const correction = { ...work, id: "correction", revision: 1 };
      assert.equal(compare([...all, alternative, correction]).delta.value, 25);
    }
  }
});

test("an unknown task context cannot establish a matched week even in a saved snapshot", () => {
  const all = [...rows("SSSS", [7, 13], "prior", [2, 0]), ...rows("SSSS", [0, 6], "recent", [3, 0])];
  for (const taskContext of ["unknown", "legacy", " "]) {
    const unclear = compare(all.map(row => ({ ...row, taskContext })));
    assert.equal(unclear.weeklyComparison, null);
    assert.equal(unclear.displayedTrack?.score, compare(all).displayedTrack?.score);
    const saved = replay(all);
    for (const day of saved.tracks[0]!.weeklyEvidence!) day.taskContext = taskContext;
    assert.equal(summarizeAbilityGrowth(saved, today).delta.value, null);
  }
});
