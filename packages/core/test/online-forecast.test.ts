import test from "node:test";
import assert from "node:assert/strict";
import { nextObservedForecast } from "../src/online-forecast.ts";

test("missing performance has no forecast, while an observed zero remains zero", () => {
  assert.equal(nextObservedForecast([]), null);
  assert.equal(nextObservedForecast([0])?.combined, 0);
  for (const invalid of [Infinity, -1, NaN, 100.01]) {
    assert.throws(() => nextObservedForecast([0, invalid]), RangeError);
  }
});

test("fixed share charges only prior predictions and tracks each baseline on identical observations", () => {
  const first = nextObservedForecast([0, 100])!;
  assert.equal(first.median, 50);
  assert.equal(first.standard, 30);
  assert.ok(Math.abs(first.combined - 52) < 1e-9);
  const history = [0, 100, 25, 75];
  const next = nextObservedForecast(history)!;
  assert.equal(next.last, 75);
  assert.equal(next.median, 75);
  assert.deepEqual(history, [0, 100, 25, 75]);
  const reverse = nextObservedForecast(history.map(x => 100 - x))!;
  assert.ok(Math.abs(reverse.combined + next.combined - 100) < 1e-9);
});

test("a shock does not immediately replace a stable level, sustained evidence can move it", () => {
  const prior = Array<number>(92).fill(50);
  const shock = nextObservedForecast([...prior, 100])!;
  const repeated = nextObservedForecast([...prior, 100, 100, 100, 100])!;
  assert.ok(shock.combined > 50 && shock.combined < 90);
  assert.ok(repeated.combined > 90 && repeated.combined <= 100);
});
