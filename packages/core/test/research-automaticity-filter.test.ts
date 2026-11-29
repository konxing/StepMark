import test from "node:test";
import assert from "node:assert/strict";
import {
  filterAutomaticityDiary,
  fitAutomaticityFilter
} from "../src/research-automaticity-filter.js";

const config = { processVariance: 0.12, gapWeight: 0.25, outlierCutoff: 2.5 };
const diary = (scores: number[]) => scores.map((automaticity, day) => ({ day, automaticity }));

test("future diary scores cannot change the fitted weights or their own prediction", () => {
  const prefix = [32, 40, 30, 45, 42, 44, 49, 53, 48, 57, 60, 55];
  const a = fitAutomaticityFilter(diary([...prefix, 80, 90]), prefix.length, config);
  const b = fitAutomaticityFilter(diary([...prefix, 20, 10]), prefix.length, config);
  assert.deepEqual(a.weights, b.weights);
  assert.equal(a.fittedPrediction[prefix.length], b.fittedPrediction[prefix.length]);
  assert.ok(a.fittedPrediction[prefix.length + 1]! > b.fittedPrediction[prefix.length + 1]!);
  assert.ok(Math.abs(a.weights.reduce((sum, weight) => sum + weight, 0) - 1) < 1e-12);
});

test("one extreme score has less influence with robust weighting", () => {
  const rows = diary([...Array(25).fill(60), 100, 60]);
  const robust = filterAutomaticityDiary(rows, config);
  const permissive = filterAutomaticityDiary(rows, { ...config, outlierCutoff: 10 });
  assert.equal(robust[25], 60);
  assert.ok(robust[26]! < permissive[26]!);
});

test("a gap preserves the forecast level and allows a subsequent observation greater influence", () => {
  const rows = diary([60, 60, 55, 58, 56, 55]);
  const short = filterAutomaticityDiary(rows, config);
  const long = filterAutomaticityDiary(
    rows.map((row) => ({
      ...row,
      day: row.day < 4 ? row.day : row.day + 30
    })),
    config
  );
  assert.equal(short[4], long[4]);
  assert.ok(long[5]! < short[5]!);
});

test("cold-start weights use the population prior and reject invalid dates or scores", () => {
  const { weights } = fitAutomaticityFilter(diary([40, 70]), 1, config);
  assert.ok(weights.every((weight, index) => Math.abs(weight - [0.2, 0.6, 0.2][index]!) < 1e-12));
  assert.throws(() => filterAutomaticityDiary(diary([40, 110]), config), /invalid/);
  assert.throws(
    () =>
      filterAutomaticityDiary(
        [
          { day: 1, automaticity: 30 },
          { day: 1, automaticity: 50 }
        ],
        config
      ),
    /unordered/
  );
});
