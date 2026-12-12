import assert from "node:assert/strict";
import test from "node:test";
import { replayDiaryLevel } from "../src/research-robust-level.ts";

const diary = (values: number[]) => values.map((score, day) => ({ score, day }));
test("the ordinary filter matches EWMA exactly for regular daily sampling", () => {
  const series = diary([25, 80, 25, 0, 100, 85, 7, 60, 60, 60]);
  let mean = series[0]!.score;
  const predictions = replayDiaryLevel(series);
  for (const [i, row] of series.entries()) {
    mean += 0.3 * (row.score - mean);
    assert.ok(Math.abs(predictions[i]!.kalman - mean) < 1e-12);
    assert.deepEqual(predictions.slice(0, i + 1), replayDiaryLevel(series.slice(0, i + 1)));
  }
});

test("WoLF uses squared precision weights, resists one outlier, still tracks repeated shifts", () => {
  const spike = replayDiaryLevel(diary([0, 100]))[1]!;
  assert.ok(Math.abs(spike.wolf - 100 * 3 / (3 + 7 * 17)) < 1e-12);
  assert.ok(spike.wolf < spike.kalman);
  const sustained = replayDiaryLevel(diary([0, ...Array<number>(60).fill(100)]));
  assert.ok(sustained.at(-1)!.wolf > 99);
  const gap = replayDiaryLevel([{ day: 0, score: 0 }, { day: 14, score: 100 }]);
  assert.ok(gap[1]!.wolf > spike.wolf);
  assert.deepEqual(replayDiaryLevel([{ day: 0, score: 75 }, { day: 90, score: 75 }])[1],
    { kalman: 75, wolf: 75 });
});

test("no fabricated report at boundaries and no duplicate, unordered or invalid observations", () => {
  assert.deepEqual(replayDiaryLevel([]), []);
  for (const score of [0, 100]) assert.deepEqual(replayDiaryLevel(diary([score])), [{ kalman: score, wolf: score }]);
  for (const score of [NaN, Infinity, -1, 101]) assert.throws(() => replayDiaryLevel(diary([score])));
  for (const day of [0, -1, 0.1, NaN]) assert.throws(() => replayDiaryLevel([{ day: 0, score: 25 }, { day, score: 0 }]));
});
