import test from "node:test";
import assert from "node:assert/strict";
import type { HabitStateParameters } from "@stepmark/core";
import { QUANT_MODELS } from "../src/server/quant-models";
import { prepareExecutableHabitFit, prepareHabitModelFit } from "../src/server/habit-fit-engine";

const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1")!;
const prior = definition.config as unknown as HabitStateParameters;

test("the registered state-space fitter is the only executable habit engine", async () => {
  const prepared = await prepareHabitModelFit([], prior);
  assert.equal(typeof prepared.canPropose, "boolean");
  assert.equal(prepared.canPropose, false);
  assert.equal(typeof prepared.trainingSummary, "function");
  assert.deepEqual(prepared.nativeTraces(), []);
});

test("comparison baselines and research models cannot be executed as fitters", async () => {
  await assert.rejects(
    async () => prepareExecutableHabitFit("habit-evidence-baseline-v1", [], prior),
    /MODEL_NOT_EXECUTABLE/
  );
  await assert.rejects(
    async () => prepareExecutableHabitFit("ability-dynamic-irt-v1", [], prior),
    /MODEL_NOT_EXECUTABLE/
  );
  await assert.rejects(
    async () => prepareExecutableHabitFit("not-a-model", [], prior),
    /MODEL_NOT_EXECUTABLE/
  );
});

test("an explicitly selected native engine fails without a TypeScript fallback", async () => {
  let calls = 0;
  const native = {
    engineVersion: "stepmark-habit-fit-c17-v1",
    prepare: async () => {
      calls++;
      throw Object.assign(new Error("NATIVE_BINARY_UNAVAILABLE"), {
        code: "NATIVE_BINARY_UNAVAILABLE"
      });
    }
  };
  await assert.rejects(
    async () =>
      prepareExecutableHabitFit("habit-state-space-v1", [], prior, {}, native, {
        timeoutMs: 1000,
        maxThreads: 1,
        memoryBudgetMb: 128
      }),
    (error: { code?: string }) => error.code === "NATIVE_BINARY_UNAVAILABLE"
  );
  assert.equal(calls, 1);
});
