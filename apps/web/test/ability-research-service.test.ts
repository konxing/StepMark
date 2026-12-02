import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PrismaClient } from "../src/generated/prisma/client";
import {
  parseTaskCalibration,
  runAbilityVolatilityResearch
} from "../src/server/ability-research-service";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const firstTaskId = "00000000-0000-4000-8000-000000000101";
const secondTaskId = "00000000-0000-4000-8000-000000000102";
const start = Date.parse("2026-01-01T00:00:00.000Z");
const asOfMs = Date.parse("2026-12-01T00:00:00.000Z");
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const runtime = {
  native: new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};

function evidence(taskId: string, count: number, dayOffset = 0) {
  return Array.from({ length: count }, (_, index) => {
    const observedOn = new Date(start + (index + dayOffset) * DAY);
    return {
      id: `${taskId}-${index}`,
      revision: 0,
      abilityCode: "thinking",
      behaviorLevel: index % 5,
      observedOn,
      createdAt: new Date(observedOn.getTime() + 60_000),
      taskId,
      rubric: "rubric-v1",
      reportDay: observedOn.toISOString().slice(0, 10),
      subdimension: "logic",
      assistanceLevel: "independent",
      independentContribution: true,
      taskDifficulty: "moderate",
      reviewStatus: "system_verified",
      confidence: 1
    };
  });
}

function task(id: string, calibration: unknown) {
  return { id, calibration, rubricVersion: "rubric-v1", skillCode: "logic" };
}

function fakeDb(rows: unknown[], tasks: unknown[]) {
  return {
    workEvidence: { findMany: async () => rows },
    task: { findMany: async () => tasks }
  } as unknown as PrismaClient;
}

const calibratedTask = task(firstTaskId, {
  calibrationVersion: "logic-form-a-cal-v1",
  rubricVersion: "rubric-v1",
  effectiveFrom: "2025-12-01T00:00:00.000Z"
});

test("calibration metadata requires a version, matching rubric and an effective date", () => {
  assert.deepEqual(
    parseTaskCalibration(
      {
        calibrationVersion: "logic-form-a-cal-v1",
        rubricVersion: "rubric-v1",
        effectiveFrom: "2025-12-01T00:00:00.000Z"
      },
      "rubric-v1"
    ),
    {
      version: "logic-form-a-cal-v1",
      rubricVersion: "rubric-v1",
      effectiveFromMs: Date.parse("2025-12-01T00:00:00.000Z")
    }
  );
  for (const raw of [
    null,
    {},
    { calibrationVersion: "v1", rubricVersion: "other", effectiveFrom: "2025-12-01" },
    { calibrationVersion: "v1", rubricVersion: "rubric-v1", effectiveFrom: "not-a-date" },
    { calibrationVersion: "BAD VERSION!", rubricVersion: "rubric-v1", effectiveFrom: "2025-12-01" }
  ]) {
    assert.equal(parseTaskCalibration(raw, "rubric-v1"), null);
  }
  assert.equal(parseTaskCalibration({}, null), null);
});

test("work evidence without task calibration returns Rust INSUFFICIENT, never TS theta", async () => {
  const outcome = await runAbilityVolatilityResearch(
    fakeDb(evidence(firstTaskId, 30), [task(firstTaskId, null)]),
    { userId, abilityCode: "thinking", asOfMs },
    runtime
  );
  assert.equal(outcome.result.status, "INSUFFICIENT");
  assert.ok(outcome.result.reasonCodes.includes("CALIBRATION_INACTIVE"));
  assert.equal(outcome.result.output.theta, undefined);
  assert.equal(outcome.result.adoptionAllowed, false);
});

test("the real Rust volatility path studies 30 observations on one calibration scale", async () => {
  const outcome = await runAbilityVolatilityResearch(
    fakeDb(evidence(firstTaskId, 30), [calibratedTask]),
    { userId, abilityCode: "thinking", asOfMs },
    runtime
  );
  assert.equal(outcome.result.status, "OK");
  assert.equal(outcome.result.output.observations, 30);
  const locked = outcome.result.output.lockedParameters as { calibrated?: boolean };
  assert.equal(locked.calibrated, true);
  assert.ok(Number(outcome.result.output.holdoutDays) >= 8);
  assert.equal(outcome.result.output.usable, outcome.result.output.q !== null);
});

test("observations before the calibration effective date cannot activate calibrated fitting", async () => {
  const future = task(firstTaskId, {
    calibrationVersion: "logic-form-a-cal-v1",
    rubricVersion: "rubric-v1",
    effectiveFrom: "2027-01-01T00:00:00.000Z"
  });
  const outcome = await runAbilityVolatilityResearch(
    fakeDb(evidence(firstTaskId, 30), [future]),
    { userId, abilityCode: "thinking", asOfMs },
    runtime
  );
  assert.equal(outcome.result.status, "INSUFFICIENT");
  assert.ok(outcome.result.reasonCodes.includes("CALIBRATION_INACTIVE"));
  const request = JSON.parse(outcome.trace.requestText) as {
    payload: { input: { parameters: { calibrated: boolean } } };
  };
  assert.equal(request.payload.input.parameters.calibrated, false);
});

test("different calibration versions select the largest group instead of merging scales", async () => {
  const otherTask = task(secondTaskId, {
    calibrationVersion: "logic-form-b-cal-v1",
    rubricVersion: "rubric-v1",
    effectiveFrom: "2025-12-01T00:00:00.000Z"
  });
  const outcome = await runAbilityVolatilityResearch(
    fakeDb(
      [...evidence(firstTaskId, 30), ...evidence(secondTaskId, 10)],
      [calibratedTask, otherTask]
    ),
    { userId, abilityCode: "thinking", asOfMs },
    runtime
  );
  assert.equal(outcome.result.status, "OK");
  assert.equal(outcome.result.output.observations, 30);
  const calibration = outcome.result.output.calibration as { calibrationVersion?: string };
  assert.equal(calibration.calibrationVersion, "logic-form-a-cal-v1");
  const request = JSON.parse(outcome.trace.requestText) as {
    payload: { input: { observations: { taskId: string }[] } };
  };
  assert.equal(request.payload.input.observations.length, 30);
  assert.ok(request.payload.input.observations.every((row) => row.taskId === firstTaskId));
});
