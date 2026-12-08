import test from "node:test";
import assert from "node:assert/strict";
import { HABIT_SOURCE_POLICY_VERSION, habitParameterReason, usableHabitParameter, usableHabitSourceValue } from "../src/server/habit-source-policy";

test("legacy automatic evidence cannot reuse old parameters or snapshots, while a new source-checked fit can", () => {
  assert.equal(usableHabitParameter({ reason: "validated" }, true), false);
  assert.equal(usableHabitSourceValue({ mean: 0.99, parameterSource: "active" }, true), false);
  assert.equal(usableHabitParameter({ reason: habitParameterReason("validated") }, true), true);
  assert.equal(usableHabitSourceValue({ mean: 0.4, sourcePolicyVersion: HABIT_SOURCE_POLICY_VERSION }, true), true);
  assert.ok(habitParameterReason("x".repeat(800)).length <= 500);
});

test("the source gate stays scoped to the affected habit, including cross-habit priors", () => {
  const affected = new Set(["legacy"]);
  const rows = [{ scopeId: "legacy", reason: "old" }, { scopeId: "normal", reason: "old" },
    { scopeId: "legacy", reason: habitParameterReason("clean validated fit") }];
  assert.deepEqual(rows.filter(row => usableHabitParameter(row, affected.has(row.scopeId))), rows.slice(1));
  assert.equal(usableHabitSourceValue({ mean: 0.2 }, false), true);
});
