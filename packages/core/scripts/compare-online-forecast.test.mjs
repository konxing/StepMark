import test from "node:test";
import assert from "node:assert/strict";
import { compareDiaries, scoreDiary } from "./compare-online-forecast.mjs";

test("ninety observed days leave exactly twenty-seven matched targets", () => {
  const diary = Array.from({ length: 90 }, (_, day) => ({ day, score: 70 }));
  assert.equal(scoreDiary(diary).combined.length, 27);
});

test("matching uses strictly earlier days and preserves the zero-error tie", () => {
  const diary = Array.from({ length: 20 }, (_, i) => ({ day: i + 1, score: 0 }));
  assert.equal(scoreDiary(diary.slice(1)), null);
  assert.throws(() => scoreDiary([...diary, diary[19]]), /INVALID_DIARY/);
  const original = compareDiaries([diary, diary.slice(1)]);
  assert.equal(original.eligible, 1);
  assert.equal(original.targets, 6);
  assert.equal(original.stableWin, false);
  const boundary = diary.map((r, i) => ({ ...r, score: i === 14 ? 0 : 100 }));
  assert.equal(scoreDiary(boundary).weighted12[0], 100);
  assert.equal(compareDiaries([boundary]).targets, 6);
  const altered = scoreDiary(diary.map((r, i) => i < 14 ? r : { ...r, score: 100 }));
  for (const series of Object.values(altered)) {
    assert.equal(series.length, 6);
    assert.equal(series[0], -100);
  }
});
