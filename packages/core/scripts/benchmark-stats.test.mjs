import test from "node:test";
import assert from "node:assert/strict";
import { percentile, summarizeLatencies } from "./benchmark-stats.mjs";

test("percentile uses nearest-rank on a sorted copy", () => {
  const values = [5, 1, 4, 2, 3];
  assert.equal(percentile(values, 50), 3);
  assert.equal(percentile(values, 95), 5);
  assert.equal(percentile(values, 100), 5);
  assert.equal(percentile([7], 1), 7);
  assert.deepEqual(values, [5, 1, 4, 2, 3]);
  assert.throws(() => percentile([], 50), /empty/);
  assert.throws(() => percentile([1], 0), /invalid percentile/);
  assert.throws(() => percentile([1], 101), /invalid percentile/);
});

test("latency summary reports integer percentiles and totals", () => {
  const summary = summarizeLatencies([10, 20, 30, 40, 50]);
  assert.deepEqual(summary, {
    count: 5,
    minMs: 10,
    p50Ms: 30,
    p95Ms: 50,
    p99Ms: 50,
    maxMs: 50,
    meanMs: 30,
    totalMs: 150
  });
});
