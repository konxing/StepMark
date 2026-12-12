import assert from "node:assert/strict";
import test from "node:test";
import { abilityCatalog, abilityCodes, abilityGrowthRubricVersion } from "../src/ability-catalog.ts";
import { groupAbilityGrowthPractices, type AbilityGrowthObservation, type AbilityGrowthPractice } from "../src/ability-growth-input.ts";
import { abilityGrowthParameters, abilityGrowthVarianceAt, replayAbilityGrowth, summarizeAbilityGrowth } from "../src/ability-growth.ts";

const date = (offset: number) => new Date(Date.UTC(2026, 0, 1 + offset)).toISOString().slice(0, 10);
const scope = {
  rubricVersion: abilityGrowthRubricVersion, difficulty: "moderate", assistance: "independent", referenceScope: "problem_solving"
} as const;
const observation = (id: string, day: number, overrides: Partial<AbilityGrowthObservation> = {}): AbilityGrowthObservation => ({
  ...scope, id, taskId: id, episodeKey: id, localDate: date(day), subdimension: "hypothesis_testing",
  level: 3, evidenceTier: "inspectable_artifact", reviewStatus: "ai_reviewed", independentContribution: true,
  taskContext: "debugging", ...overrides
});
const baseline = [observation("a", 1), observation("b", 1), observation("c", 2)];
const practice = (id: string, day: number, subdimension = "hypothesis_testing", habitId = "analysis"): AbilityGrowthPractice => ({
  episodeKey: id, localDate: date(day), habitId, dose: 1, quality: "reviewed_revision",
  targets: [{ ...scope, abilityCode: "thinking", subdimension, weight: 1 }]
});
function replay(observations: readonly AbilityGrowthObservation[], practices: readonly AbilityGrowthPractice[], through: number) {
  return replayAbilityGrowth({ abilityCode: "thinking", observations, practices, throughDate: date(through) });
}

test("a partial score counts only the tasks and days supporting the visible dimension", () => {
  const state = replay([...baseline, observation("other", 4, { subdimension: "logical_reasoning" })], [practice("p", 5)], 5);
  const summary = summarizeAbilityGrowth(state, date(5));
  assert.equal(summary.displayedTrack?.subdimension, "hypothesis_testing");
  assert.equal(summary.independentTaskCount, 3);
  assert.equal(summary.observedDayCount, 2);
  assert.equal(summary.performanceBase, summary.displayedTrack?.performanceBase);
  assert.ok(summary.pendingPractice > 0);
  assert.equal(summary.performanceBase! + summary.pendingPractice, summary.displayedTrack?.score);
});

function pointsAt(state: ReturnType<typeof replay>) {
  return summarizeAbilityGrowth(state, state.evidenceThrough ?? date(0)).displayedTrack?.score ?? null;
}

test("assessor changes keep separate tracks and cannot borrow old cold-start evidence", () => {
  const oldRows = baseline.map((row) => ({ ...row, assessmentProtocolId: "old", level: 2 as const }));
  const newRows = baseline.map((row) => ({ ...row, id: `new-${row.id}`, assessmentProtocolId: "new", level: 4 as const }));
  const complete = replayAbilityGrowth({ abilityCode: "thinking", observations: [...oldRows, ...newRows], practices: [],
    throughDate: date(2), assessmentProtocolId: "new" });
  assert.equal(complete.tracks.length, 2);
  assert.equal(pointsAt(complete), 100);
  assert.equal(complete.tracks.find((track) => track.assessmentProtocolId === "old")?.performanceBase, 50);
  assert.equal(summarizeAbilityGrowth(complete, date(2)).independentTaskCount, 3);
  const starting = replayAbilityGrowth({ abilityCode: "thinking", observations: [...oldRows, newRows[0]!], practices: [],
    throughDate: date(2), assessmentProtocolId: "new" });
  assert.equal(pointsAt(starting), null);
  assert.equal(summarizeAbilityGrowth(starting, date(2)).delta.comparable, false);
});

test("replay forgets a retired assessor's unavailable dimension, including during cold start", () => {
  const old = baseline.map(row => ({ ...row, assessmentProtocolId: "old" }));
  const prior = replayAbilityGrowth({ abilityCode: "thinking", observations: old, practices: [],
    throughDate: date(2), assessmentProtocolId: "old" });
  const current = baseline.map(row => ({ ...row, assessmentProtocolId: "new", subdimension: "logical_reasoning" }));
  const switchTo = (rows: AbilityGrowthObservation[]) => replayAbilityGrowth({
    abilityCode: "thinking", observations: [...old, ...rows], practices: [], throughDate: date(2),
    assessmentProtocolId: "new", displayScope: prior.displayScope, displaySubdimension: prior.displaySubdimension
  });
  const starting = switchTo(current.slice(0, 1));
  assert.equal(starting.displaySubdimension, null);
  assert.equal(pointsAt(starting), null);
  const scored = switchTo(current);
  assert.equal(scored.displayScope?.assessmentProtocolId, "new");
  assert.equal(scored.displaySubdimension, "logical_reasoning");
  assert.equal(summarizeAbilityGrowth(scored, date(2)).displayedTrack?.subdimension, scored.displaySubdimension);
});

test("a saved default follows a valid score while an explicit sparse selection stays unscored", () => {
  const later = baseline.map((_, i) => observation("logical-" + i, i + 3, { subdimension: "logical_reasoning" }));
  const remembered = { displayScope: scope, displaySubdimension: "logical_reasoning" };
  const resume = (rows: AbilityGrowthObservation[]) => replayAbilityGrowth({
    abilityCode: "thinking", observations: [...baseline, ...rows], practices: [], throughDate: date(5), ...remembered
  });
  assert.equal(resume(later).displaySubdimension, "logical_reasoning", "retain a valid preference over an earlier score");
  const corrected = resume(later.slice(0, 1));
  assert.equal(corrected.displaySubdimension, "hypothesis_testing");
  assert.equal(summarizeAbilityGrowth(corrected, date(5), later[0]!).displayedTrack, null);
});

test("a removed default scope cannot hide another scored scope or override explicit viewing conditions", () => {
  const removed = { ...scope, assistance: "ai_assisted" as const };
  const state = replayAbilityGrowth({ abilityCode: "thinking", observations: baseline, practices: [],
    throughDate: date(2), displayScope: removed, displaySubdimension: "hypothesis_testing" });
  assert.equal(state.displayScope?.assistance, "independent");
  assert.equal(pointsAt(state), 75);
  assert.equal(summarizeAbilityGrowth(state, date(2), removed).displayedTrack, null);
});

test("archived practice predictions do not consume the current assessor's bounded budget", () => {
  const oldRows = baseline.map((row) => ({ ...row, assessmentProtocolId: "old", level: 2 as const }));
  const newRows = baseline.map((row, i) => ({ ...row, id: `new-${row.id}`, taskId: `new-${row.id}`, episodeKey: `new-${row.id}`,
    localDate: date(60 + Math.floor(i / 2)), assessmentProtocolId: "new", level: 2 as const }));
  const assigned = (id: string, day: number, protocol: string): AbilityGrowthPractice => {
    const entry = practice(id, day);
    return { ...entry, targets: entry.targets.map((target) => ({ ...target, assessmentProtocolId: protocol })) };
  };
  const practices = [...Array.from({ length: 40 }, (_, i) => assigned(`old-${i}`, i + 3, "old")), assigned("new-practice", 62, "new")];
  const state = replayAbilityGrowth({ abilityCode: "thinking", observations: [...oldRows, ...newRows], practices,
    throughDate: date(62), assessmentProtocolId: "new" });
  assert.ok(state.tracks.find((track) => track.assessmentProtocolId === "old")!.pendingPractice > .99);
  assert.ok(state.pendingPractice > 0 && state.pendingPractice <= .25);
  const sameDay = replayAbilityGrowth({ abilityCode: "thinking", observations: [...oldRows, ...newRows],
    practices: [...practices, assigned("old-on-switch-day", 62, "old")], throughDate: date(62), assessmentProtocolId: "new" });
  assert.equal(sameDay.pendingPractice, state.pendingPractice);
  assert.equal(replayAbilityGrowth({ abilityCode: "thinking", observations: [...oldRows, ...newRows],
    practices: [...practices, practices.at(-1)!], throughDate: date(62), assessmentProtocolId: "new" }).pendingPractice, state.pendingPractice);
  const currentGainDisabled = replayAbilityGrowth({ abilityCode: "thinking", observations: [...oldRows, ...newRows], practices,
    throughDate: date(62), assessmentProtocolId: "new", parameters: { ...abilityGrowthParameters, practiceGain: 0 } });
  assert.equal(currentGainDisabled.pendingPractice, 0);
  assert.equal(currentGainDisabled.tracks.find((track) => track.assessmentProtocolId === "old")!.pendingPractice,
    state.tracks.find((track) => track.assessmentProtocolId === "old")!.pendingPractice);
});

test("same-day practices on an unsaturated archived protocol cannot dilute the active protocol's daily budget", () => {
  const observations = ["old", "new"].flatMap(assessmentProtocolId =>
    baseline.map(row => ({ ...row, assessmentProtocolId, level: 0 as const })));
  const assigned = (id: string, assessmentProtocolId: string) => {
    const entry = practice(id, 3, "hypothesis_testing", id);
    return { ...entry, targets: entry.targets.map(target => ({ ...target, assessmentProtocolId })) };
  };
  const current = assigned("current", "new");
  const archived = assigned("archived", "old");
  const run = (practices: AbilityGrowthPractice[]) => replayAbilityGrowth({ abilityCode: "thinking", observations,
    practices, throughDate: date(3), assessmentProtocolId: "new" });
  assert.equal(run([current]).pendingPractice, 0.2);
  assert.equal(run([current, archived]).pendingPractice, run([current]).pendingPractice);
  assert.equal(run([archived, current, assigned("another", "new")]).pendingPractice, 0.25);
});

test("an explicit subdimension without enough evidence never borrows another score or trend", () => {
  const scored = [1, 1, 2, 8, 8, 9].map((day, index) =>
    observation("week-" + index, day, { level: index < 3 ? 2 : 3, weeklyTaskForm: "short_answer" }));
  const requested = observation("single", 4, { subdimension: "logical_reasoning" });
  const state = replay([...scored, requested], [], 11);
  const summary = summarizeAbilityGrowth(state, date(11), requested);
  assert.equal(summary.displayedTrack, null);
  assert.equal(summary.evidenceStatus, "insufficient");
  assert.equal(summary.weeklyComparison, null);
  assert.equal(summary.independentTaskCount, 1);
  assert.equal(summary.observedDayCount, 1);
  assert.equal(summary.lastPerformanceAt, date(4));
  const original = summarizeAbilityGrowth(state, date(11));
  assert.equal(original.displayedTrack?.subdimension, "hypothesis_testing");
  assert.equal(original.delta.value, 25);
});

test("one physical practice retains its first recorded protocol across later habit links", () => {
  const assigned = (protocol: string, availableAtMs: number): AbilityGrowthPractice => {
    const entry = practice("one-episode", 3, "hypothesis_testing", `${protocol}-habit`);
    return { ...entry, availableAtMs, targets: entry.targets.map((target) => ({ ...target, assessmentProtocolId: protocol })) };
  };
  const first = assigned("old", 100);
  const repeated = assigned("new", 200);
  const original = groupAbilityGrowthPractices("thinking", [first], date(3));
  assert.equal(original[0]?.dose, 1);
  assert.deepEqual(groupAbilityGrowthPractices("thinking", [first, repeated], date(3)), original);
  assert.deepEqual(groupAbilityGrowthPractices("thinking", [repeated, first], date(3)), original);
  const earlierPartial = { ...first, quality: "concrete" as const };
  const laterComplete = { ...first, availableAtMs: 300 };
  for (const rows of [[earlierPartial, repeated, laterComplete], [laterComplete, repeated, earlierPartial],
    [repeated, laterComplete, earlierPartial]]) {
    assert.deepEqual(groupAbilityGrowthPractices("thinking", rows, date(3)), original);
  }
});

test("the catalog defines behavioral anchors and all ten abilities cold-start without points", () => {
  assert.equal(abilityCodes.length, 10);
  for (const abilityCode of abilityCodes) {
    const catalog = abilityCatalog[abilityCode];
    for (const dimension of catalog.subdimensions) {
      assert.deepEqual(dimension.anchors.map(({ level }) => level), [0, 1, 2, 3, 4]);
      assert.ok(dimension.scope && dimension.applicableTasks && dimension.minimumMaterial && dimension.exclusions);
    }
    const state = replayAbilityGrowth({ abilityCode, observations: [], practices: [practice("p", 1)], throughDate: date(30) });
    const summary = summarizeAbilityGrowth(state, date(30));
    assert.equal(summary.overallScore, null);
    assert.equal(summary.displayedTrack, null);
    assert.equal(state.pendingPractice, 0);
  }
});

test("equal practice doses with different source weights cannot change other targets when reordered", () => {
  const full = practice("episode", 3);
  const half = { ...full, targets: full.targets.map(target => ({ ...target, weight: 0.5 })) };
  const feedback = { ...full, quality: "feedback" as const };
  const other = practice("episode", 3, "logical_reasoning");
  const entries = [half, feedback, other];
  const original = groupAbilityGrowthPractices("thinking", [feedback, other], date(3));
  assert.deepEqual(groupAbilityGrowthPractices("thinking", entries, date(3)), original);
  assert.deepEqual(groupAbilityGrowthPractices("thinking", [...entries].reverse(), date(3)), original);
  assert.equal(replay(baseline, entries, 3).pendingPractice, replay(baseline, [...entries].reverse(), 3).pendingPractice);
});

test("cold start requires independent tasks, more than one day and directly inspectable material", () => {
  const duplicate = observation("additional-message", 2, { taskId: "b", episodeKey: "b" });
  const traceOnly = baseline.map((row) => ({ ...row, evidenceTier: "traceable_process" as const }));
  const sameDay = baseline.map((row) => ({ ...row, localDate: date(2) }));
  for (const sample of [[...baseline.slice(0, 2), duplicate], traceOnly, sameDay]) {
    assert.equal(pointsAt(replay(sample, [practice("p", 2)], 2)), null);
  }
  const source = { sourceRef: "trace", excerpt: "控制变化条件后重复检查", criterion: "核验过程" };
  assert.equal(pointsAt(replay(traceOnly.map((row) => ({ ...row, supports: [source] })), [], 2)), 75);
  const state = replay(baseline, [practice("before", 1), practice("same", 2)], 2);
  assert.equal(pointsAt(state), 75);
  assert.equal(state.tracks[0]!.variance, 225);
  assert.equal(state.pendingPractice, 0);
  assert.equal(summarizeAbilityGrowth(state, date(2)).overallScore, null);
});

test("equally ranked conflicting assessments cannot create a score by ID or revive older task aliases", () => {
  const before = baseline.slice(0, 2);
  const low = observation("opinion", 2, { taskId: "task", episodeKey: "episode", level: 0, revision: 1 });
  const high = { ...low, id: "alternative", episodeKey: "alias", level: 4 as const };
  const stale = { ...high, id: "superseded", taskId: "older-task", revision: 0 };
  for (const rows of [[low, high], [low, { ...high, id: "z" }], [high, low, stale],
    [low, { ...high, taskId: "other-task", episodeKey: low.episodeKey }]]) {
    assert.equal(pointsAt(replay([...before, ...rows], [], 2)), null);
  }
  const corrected = { ...stale, id: "correction", revision: 2, level: 2 as const };
  for (const winner of [corrected, { ...corrected, reviewStatus: "human_reviewed" as const, revision: 0 }]) {
    const result = replay([...before, low, stale, high, winner], [], 2);
    assert.equal(pointsAt(result), 62.5);
    assert.equal(result.tracks[0]?.independentTaskCount, 3);
  }
  assert.equal(pointsAt(replay([...before, low, { ...low, id: "copy" }], [], 2)), 37.5);
});

test("a disputed task cannot silently become an extra practice prediction", () => {
  const first = observation("opinion-a", 3, { taskId: "task", episodeKey: "work", level: 0 });
  const other = { ...first, id: "opinion-b", episodeKey: "alias", level: 4 as const };
  const entries = [practice("work", 3), practice("alias", 3)];
  const result = replay([...baseline, first, other], entries, 3);
  assert.equal(pointsAt(result), 75);
  assert.equal(result.pendingPractice, 0);
  assert.equal(result.tracks[0]?.independentTaskCount, 3);
});

test("conflicting evidence tiers cannot assign observation precision by assessment ID", () => {
  const work = observation("work", 3, { level: 0 });
  for (const id of ["a-alt", "z-alt"]) {
    const alternative = { ...work, id, evidenceTier: "traceable_process" as const };
    const result = replay([...baseline, work, alternative], [practice("work", 3)], 3);
    assert.equal(pointsAt(result), 75);
    assert.equal(result.tracks[0]!.independentTaskCount, 3);
    assert.equal(result.pendingPractice, 0);
    const correction = { ...work, id: "review", reviewStatus: "human_reviewed" as const };
    assert.equal(pointsAt(replay([...baseline, work, alternative, correction], [], 3)),
      pointsAt(replay([...baseline, work], [], 3)));
  }
});

test("two unresolved dates for one work cannot place it in an arbitrary scoring window", () => {
  const work = observation("work", 3, { level: 0 });
  const alternative = { ...work, id: "redated", localDate: date(10) };
  assert.equal(pointsAt(replay([...baseline, work, alternative], [], 3)), pointsAt(replay([...baseline, work], [], 3)));
  const disputed = replay([...baseline, work, alternative], [], 10);
  assert.equal(disputed.tracks[0]!.lastPerformanceAt, date(2));
  assert.equal(pointsAt(disputed), 75);
  const correction = { ...alternative, id: "correction", revision: 1 };
  assert.equal(replay([...baseline, work, alternative, correction], [], 10).tracks[0]!.lastPerformanceAt, date(10));
});

test("a disputed context cannot supply the second context needed for established evidence", () => {
  const rows = Array.from({ length: 12 }, (_, i) => observation("work-" + i, i * 3));
  const alternative = { ...rows.at(-1)!, id: "alternative", taskContext: "analysis" };
  const track = replay([...rows, alternative], [], 33).tracks[0]!;
  assert.equal(track.independentTaskCount, 12);
  assert.equal(track.evidenceStatus, "forming");
  const confirmed = { ...alternative, id: "correction", revision: 1 };
  assert.equal(replay([...rows, alternative, confirmed], [], 33).tracks[0]!.evidenceStatus, "established");
});

test("a duplicate without support cannot hide the only trace supporting the agreed grade", () => {
  const traces = baseline.map(row => ({ ...row, evidenceTier: "traceable_process" as const }));
  const support = { sourceRef: "trace", excerpt: "控制变化条件后重复检查", criterion: "核验过程" };
  for (const id of ["a-trace", "z-trace"]) {
    const supported = { ...traces.at(-1)!, id, supports: [support] };
    const state = replay([...traces, supported], [], 2);
    assert.equal(pointsAt(state), 75);
    assert.equal(state.tracks[0]!.independentTaskCount, 3);
    assert.equal(state.tracks[0]!.latestEvidence[0]!.id, id);
    const replacement = { ...traces.at(-1)!, id: "new", revision: 1 };
    assert.equal(pointsAt(replay([...traces, supported, replacement], [], 2)), null);
  }
});

test("replay deduplicates work and practices and budgets small predictions across the ability", () => {
  const observations = abilityCatalog.thinking.subdimensions.flatMap(({ code }) =>
    baseline.map((row) => ({ ...row, subdimension: code })));
  const practices = abilityCatalog.thinking.subdimensions.flatMap(({ code }, index) =>
    Array.from({ length: 40 }, (_, day) => practice(`${index}-${day}`, day + 3, code, code)));
  const first = replay(observations, practices, 3);
  assert.ok(Math.abs(first.pendingPractice - 0.25) < 1e-12);
  const later = replay(observations, practices, 55);
  assert.ok(Math.abs(later.pendingPractice - 1) < 1e-12);
  assert.equal(summarizeAbilityGrowth(later, date(55)).independentTaskCount, 3);
  assert.ok(Math.abs(summarizeAbilityGrowth(later, date(55)).overallScore! - 75.2) < 1e-12);
  const reversed = replay([...observations, observations[0]!].reverse(), [...practices, ...practices].reverse(), 55);
  assert.deepEqual(reversed, later);
  assert.equal(replay(baseline, [practice("same-episode", 3)], 3).pendingPractice, 0.05);
  const withPerformance = replay([...baseline, observation("same-episode", 3)], [practice("same-episode", 3)], 3);
  assert.equal(withPerformance.pendingPractice, 0);
});

test("performance replaces part of pending practice and age leaves the score in place", () => {
  const prior = replay(baseline, [practice("different-episode", 3)], 3);
  const observations = [...baseline, observation("later", 5, { level: 4 })];
  const updated = replay(observations, [practice("different-episode", 3)], 5);
  assert.ok(pointsAt(updated)! - pointsAt(prior)! > 0.25);
  assert.ok(updated.tracks[0]!.performanceBase! > 75);
  assert.ok(updated.pendingPractice > 0 && updated.pendingPractice < prior.pendingPractice);
  const stale = summarizeAbilityGrowth(updated, date(105));
  assert.equal(stale.displayedTrack?.score, pointsAt(updated));
  assert.equal(stale.stale, true);
  assert.ok(abilityGrowthVarianceAt(updated.tracks[0]!, date(105))! > updated.tracks[0]!.variance!);
  assert.equal(replay(observations, [practice("different-episode", 3), practice("too-late", 105)], 105).pendingPractice,
    updated.pendingPractice);
  const corrected = replay(observations.map((row) => row.id === "later" ? { ...row, level: 2 } : row), [], 5);
  assert.ok(pointsAt(corrected)! < 75);
});

test("practice-only changes and unchanged-source reassessment are never weekly performance gains", () => {
  const changed = replay(baseline, [practice("recent-practice", 10)], 10);
  assert.ok(changed.pendingPractice > 0);
  assert.ok(pointsAt(changed)! > 75);
  assert.deepEqual(summarizeAbilityGrowth(changed, date(10)).delta, { value: null, window: "7d", comparable: false });
  const reassessed = replay([...baseline, { ...baseline[2]!, id: "reassessment", revision: 1, level: 4 }],
    [practice("recent-practice", 10)], 10);
  const summary = summarizeAbilityGrowth(reassessed, date(10));
  assert.equal(summary.independentTaskCount, 3);
  assert.equal(summary.lastPerformanceAt, date(2));
  assert.equal(summary.delta.comparable, false);
  // Old snapshots lack attributable task-form evidence. Do not infer it
  // from a score history which may contain practice predictions.
  delete changed.tracks[0]!.weeklyEvidence;
  assert.equal(summarizeAbilityGrowth(changed, date(10)).delta.comparable, false);
});

test("weekly performance change excludes the separate unverified practice contribution", () => {
  const observations = [1, 1, 2, 8, 8, 9].map((day, index) =>
    observation(`week-${index}`, day, { level: index < 3 ? 2 : 3, weeklyTaskForm: "short_answer" }));
  const updated = replay(observations, [practice("earlier-practice", 7), practice("later-practice", 11)], 11);
  const summary = summarizeAbilityGrowth(updated, date(11));
  assert.ok(summary.pendingPractice > 0);
  assert.deepEqual(summary.delta, { value: 25, window: "7d", comparable: true });
  assert.equal(replay(observations, [], 11).tracks[0]!.performanceBase, updated.tracks[0]!.performanceBase);
  assert.deepEqual(summarizeAbilityGrowth(replay(observations, [], 11), date(11)).delta, summary.delta);
});

test("missing context does not count as a second independent context for established evidence", () => {
  for (const absent of ["unknown", "legacy", " "]) {
    const rows = Array.from({ length: 12 }, (_, i) =>
      observation("work-" + i, i * 3, { taskContext: i % 2 === 0 ? "analysis" : absent }));
    const track = replay(rows, [], 33).tracks[0]!;
    assert.equal(track.performanceBase, 75);
    assert.equal(track.evidenceStatus, "forming");
  }
});

test("unclipped ability estimates agree with independent batch least squares at every prefix", t => {
  // Independent numerical check of the implemented equations, not calibration.
  // Fit the whole path with penalties (x0 - initial)^2 / 225,
  // (xt - xt-1)^2 / (0.25 * days), and (xt - observed)^2 / noise.
  const tiers = [["inspectable_artifact", 225], ["objective_outcome", 100], ["traceable_process", 400]] as const;
  let seed = 20261212;
  const draw = (size: number) => {
    seed = seed * 16807 % 2147483647;
    return Math.floor(seed * size / 2147483647);
  };
  const level = () => draw(5) as 0 | 1 | 2 | 3 | 4;
  let worstScoreError = 0, worstVarianceError = 0;
  for (let trial = 0; trial < 256; trial++) {
    const initial = level();
    const rows = baseline.map(row => ({ ...row, level: initial }));
    let day = 2;
    const diagonal = [1 / 225], rhs = [25 * initial / 225], offDiagonal = [0];
    for (let j = 1; j <= 8; j++) {
      const days = 1 + draw(21), observed = level(), [evidenceTier, noise] = tiers[draw(tiers.length)]!;
      day += days;
      rows.push({ ...observation("new-" + j, day, { evidenceTier, reviewStatus: "system_verified" }), level: observed });
      const precision = 1 / (days * 0.25);
      diagonal[j - 1] = diagonal[j - 1]! + precision;
      diagonal.push(precision + 1 / noise);
      offDiagonal.push(-precision);
      rhs.push(25 * observed / noise);
      // Eliminate all earlier states from the tridiagonal normal equations.
      const a = diagonal.slice(), b = rhs.slice();
      for (let i = 1; i <= j; i++) {
        const factor = offDiagonal[i]! / a[i - 1]!;
        a[i] = a[i]! - factor * offDiagonal[i]!;
        b[i] = b[i]! - factor * b[i - 1]!;
      }
      const track = replay(rows, [], day).tracks[0]!;
      assert.ok(track.variance !== null && track.variance > 9 && track.variance < 625 && track.performanceBase !== null);
      worstScoreError = Math.max(worstScoreError, Math.abs(track.performanceBase - b[j]! / a[j]!));
      worstVarianceError = Math.max(worstVarianceError, Math.abs(track.variance - 1 / a[j]!));
    }
  }
  t.diagnostic(`2048 prefixes, max absolute error: score ${worstScoreError}, variance ${worstVarianceError}`);
  assert.ok(worstScoreError < 1e-9 && worstVarianceError < 1e-9);
});

test("repeated comparable performances usually stabilize a track while new results can revise it", () => {
  const consistent = Array.from({ length: 12 }, (_, index) =>
    observation(`consistent-${index}`, 3 * index, { taskContext: index % 2 === 0 ? "analysis" : "debugging" }));
  const established = replay(consistent, [], 33).tracks[0]!;
  assert.equal(established.evidenceStatus, "established");
  assert.ok(established.variance! < 64);
  const revised = replay([
    ...consistent, observation("contrary1", 34, { level: 1 }), observation("contrary2", 38, { level: 1 })
  ], [], 38).tracks[0]!;
  assert.equal(revised.evidenceStatus, "forming");
  assert.ok(established.performanceBase! - revised.performanceBase! > 0.25);
});

test("conflicting probabilities for a forecast cannot satisfy a calibration band by changing input order", () => {
  const records = Array.from({ length: 24 }, (_, i) => ({
    episodeKey: "forecast-" + i, issuedAt: date(0), resolvedAt: date(1), probability: i < 4 ? 0.1 : i < 14 ? 0.5 : 0.9
  }));
  const eligible = (forecastRecords: typeof records) => replayAbilityGrowth({
    abilityCode: "prediction", throughDate: date(3), practices: [],
    observations: [observation("batch", 3, { subdimension: "calibration", referenceScope: "resolved_forecasts",
      reviewStatus: "system_verified", evidenceTier: "objective_outcome", forecastRecords })]
  }).tracks.length;
  const first = records[0]!;
  assert.equal(eligible([...records, first]), 1);
  assert.equal(eligible([...records.slice(0, 23), first]), 0);
  const conflict = { ...first, probability: 0.9 };
  assert.equal(eligible([...records, conflict]), 0);
  assert.equal(eligible([conflict, ...records]), 0);
});

test("scope, assistance, versions and sparse forecast records cannot silently substitute for required coverage", () => {
  const joined = [
    ...baseline,
    ...baseline.map((row) => ({ ...row, assistance: "ai_assisted" as const, subdimension: "logical_reasoning" })),
    ...baseline.map((row) => ({ ...row, rubricVersion: "older-v1", subdimension: "problem_decomposition" }))
  ];
  const state = replay(joined, [], 5);
  assert.equal(state.tracks.length, 3);
  const summary = summarizeAbilityGrowth(state, date(5), scope);
  assert.equal(summary.overallScore, null);
  assert.equal(summary.coverage.observed, 1);
  const prediction = replayAbilityGrowth({
    abilityCode: "prediction", throughDate: date(5), practices: [],
    observations: baseline.map((row) => ({
      ...row, subdimension: "calibration", referenceScope: "resolved_forecasts",
      reviewStatus: "system_verified", evidenceTier: "objective_outcome",
      forecastRecords: [{ episodeKey: row.episodeKey, issuedAt: date(0), resolvedAt: row.localDate, probability: 0.4 }]
    }))
  });
  assert.equal(prediction.tracks.length, 0);
});
