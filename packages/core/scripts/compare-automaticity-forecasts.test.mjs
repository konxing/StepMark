import test from "node:test";
import assert from "node:assert/strict";
import { comparePerson } from "./compare-automaticity-forecasts.mjs";

test("the candidate and all baselines predict before seeing an outcome", () => {
  const history = [40, 45, 35, 47, 50, 51, 52];
  const a = comparePerson([...history, 10, 20, 30]);
  const b = comparePerson([...history, 100, 20, 30]);
  assert.equal(a.chosen, b.chosen);
  for (const model of Object.keys(a.errors)) {
    assert.equal(a.errors[model].length, 3);
    assert.equal(a.errors[model][0] + 10, b.errors[model][0] + 100);
  }
});
