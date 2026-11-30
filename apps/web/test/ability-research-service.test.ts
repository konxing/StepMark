import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import {
  parseTaskCalibration,
  runAbilityVolatilityResearch
} from "../src/server/ability-research-service";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const start = Date.parse("2026-01-01T00:00:00.000Z");

function evidence(taskId: string, count: number, dayOffset = 0) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${taskId}-${index}`,
    behaviorLevel: (index % 5) as number,
    observedOn: new Date(start + (index + dayOffset) * DAY),
    createdAt: new Date(start),
    taskId,
    rubric: "rubric-v1"
  }));
}

function task(id: string, calibration: unknown) {
  return { id, calibration, rubricVersion: "rubric-v1" };
}

function fakeDb(rows: unknown[], tasks: unknown[]) {
  return {
    workEvidence: { findMany: async () => rows },
    task: { findMany: async () => tasks }
  } as unknown as PrismaClient;
}

const calibratedTask = task("t1", {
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

test("work evidence without task calibration is never reported as calibrated theta", async () => {
  const report = await runAbilityVolatilityResearch(
    fakeDb(evidence("t1", 30), [task("t1", null)]),
    { userId, abilityCode: "thinking" }
  );

  assert.equal(report.calibration.status, "uncalibrated");
  assert.equal(report.calibrated, false);
  assert.equal(report.usable, false);
  assert.equal(report.reason, "insufficient_or_uncalibrated_evidence");
  assert.equal(report.theta, undefined);
});

test("only the largest single calibration group is studied and compared on that scale", async () => {
  const report = await runAbilityVolatilityResearch(fakeDb(evidence("t1", 30), [calibratedTask]), {
    userId,
    abilityCode: "thinking"
  });

  assert.equal(report.calibration.status, "calibrated");
  assert.equal(report.calibration.taskId, "t1");
  assert.equal(report.calibration.calibrationVersion, "logic-form-a-cal-v1");
  assert.equal(report.calibrated, true);
  assert.equal(report.observations, 30);
  assert.ok(report.holdoutDays >= 8);
  assert.equal(report.usable, report.q !== null);
});

test("observations before the calibration effective date are excluded", async () => {
  const future = task("t1", {
    calibrationVersion: "logic-form-a-cal-v1",
    rubricVersion: "rubric-v1",
    effectiveFrom: "2027-01-01T00:00:00.000Z"
  });
  const report = await runAbilityVolatilityResearch(fakeDb(evidence("t1", 30), [future]), {
    userId,
    abilityCode: "thinking"
  });
  assert.equal(report.calibration.status, "uncalibrated");
  assert.equal(report.calibration.excludedRows, 30);
  assert.equal(report.observations, 0);
  assert.equal(report.usable, false);
});

test("evidence from different calibration versions is grouped, not merged", async () => {
  const otherTask = task("t2", {
    calibrationVersion: "logic-form-b-cal-v1",
    rubricVersion: "rubric-v1",
    effectiveFrom: "2025-12-01T00:00:00.000Z"
  });
  const report = await runAbilityVolatilityResearch(
    fakeDb([...evidence("t1", 30), ...evidence("t2", 10)], [calibratedTask, otherTask]),
    { userId, abilityCode: "thinking" }
  );
  assert.equal(report.calibration.status, "mixed_scales");
  assert.equal(report.calibration.taskId, "t1");
  assert.equal(report.calibration.usableRows, 30);
  assert.equal(report.calibration.excludedRows, 10);
  assert.equal(report.observations, 30);
});
