import test from "node:test";
import assert from "node:assert/strict";
import { buildHabitDynamics } from "../src/server/habit-dynamics.js";
import { buildAbilityEvidenceStates } from "../src/server/ability-evidence.js";

test("habit adapter derives legacy states and preserves explicit unknown", () => {
  const result = buildHabitDynamics({
    nowMs: Date.UTC(2026, 10, 28),
    total: { eligible: 1, completed: 1 },
    events: [
      {
        occurredAt: new Date("2026-11-25T12:00:00Z"),
        eligible: true,
        completed: true,
        outcomeState: null,
        contextTag: "after_dinner"
      },
      {
        occurredAt: new Date("2026-11-26T12:00:00Z"),
        eligible: true,
        completed: false,
        outcomeState: "UNKNOWN",
        contextTag: "after_dinner"
      },
      {
        occurredAt: new Date("2026-11-27T12:00:00Z"),
        eligible: false,
        completed: false,
        outcomeState: null,
        contextTag: null
      }
    ],
    reflections: [
      {
        createdAt: new Date("2026-11-25T12:00:00Z"),
        occurredAt: new Date("2026-11-25T12:00:00Z"),
        opportunityKey: "daily:2026-11-25",
        initiationLevel: 3,
        executionLevel: 2
      }
    ]
  });
  assert.equal(result.stability.eligible, 1);
  assert.equal(result.stability.completed, 1);
  assert.equal(result.stability.rate, 1);
  assert.equal(result.initiation.level, 3);
  assert.equal(result.execution.level, 2);
  assert.equal(result.history.completed, 1);
});

test("undated reflections do not fabricate a longitudinal observation time", () => {
  const result = buildHabitDynamics({
    nowMs: Date.UTC(2026, 10, 28),
    total: { eligible: 0, completed: 0 },
    events: [],
    reflections: [
      {
        createdAt: new Date("2026-11-25T12:00:00Z"),
        occurredAt: null,
        observedAt: null,
        timePrecision: "unknown",
        opportunityKey: null,
        initiationLevel: 4,
        executionLevel: null
      }
    ]
  });
  assert.equal(result.initiation.level, null);
});

test("habit adapter does not treat AI annotations as direct ratings", () => {
  const result = buildHabitDynamics({
    nowMs: Date.UTC(2026, 10, 28),
    total: { eligible: 0, completed: 0 },
    events: [],
    reflections: [
      {
        createdAt: new Date("2026-11-25T12:00:00Z"),
        occurredAt: null,
        opportunityKey: null,
        initiationLevel: null,
        executionLevel: null,
        aiLevel: 4
      }
    ]
  });
  assert.equal(result.initiation.level, null);
});

test("work evidence without task identity stays provisional", () => {
  const states = buildAbilityEvidenceStates(
    [
      {
        id: "00000000-0000-4000-8000-000000000003",
        taskId: null,
        domain: "thinking",
        abilityCode: "thinking",
        subdimension: "hypothesis_testing",
        behaviorLevel: 4,
        assistanceLevel: "independent",
        independentContribution: true,
        taskDifficulty: "moderate",
        reviewStatus: "user_confirmed",
        confidence: 1,
        rubric: "core-v1",
        observedOn: new Date("2026-11-25T12:00:00Z")
      }
    ],
    Date.UTC(2026, 10, 28)
  );
  assert.equal(states.find((state) => state.abilityCode === "thinking")?.level, null);
});

test("ability adapter separates provisional AI-assisted work from verified independent evidence", () => {
  const states = buildAbilityEvidenceStates(
    [
      {
        id: "00000000-0000-4000-8000-000000000001",
        taskId: "task-1",
        domain: "thinking",
        abilityCode: "thinking",
        subdimension: "hypothesis_testing",
        behaviorLevel: 4,
        assistanceLevel: "ai_assisted",
        independentContribution: false,
        taskDifficulty: "moderate",
        reviewStatus: "provisional",
        confidence: 0.9,
        rubric: "core-v1",
        observedOn: new Date("2026-11-25T12:00:00Z")
      },
      {
        id: "00000000-0000-4000-8000-000000000002",
        taskId: "task-2",
        domain: "observation",
        abilityCode: "observation",
        subdimension: "detail_detection",
        behaviorLevel: 2,
        assistanceLevel: "independent",
        independentContribution: true,
        taskDifficulty: "moderate",
        reviewStatus: "system_verified",
        confidence: 1,
        rubric: "core-v1",
        observedOn: new Date("2026-11-25T12:00:00Z")
      }
    ],
    Date.UTC(2026, 10, 28)
  );
  assert.equal(states.find((state) => state.abilityCode === "thinking")?.level, null);
  assert.equal(states.find((state) => state.abilityCode === "thinking")?.provisionalCount, 1);
  assert.equal(states.find((state) => state.abilityCode === "observation")?.level, 2);
});
