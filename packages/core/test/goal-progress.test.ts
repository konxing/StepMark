import test from "node:test";
import assert from "node:assert/strict";
import {
  goalSummary,
  masterySummary,
  personalPlanningStats,
  quantityProgress,
  stageProgress,
  type GoalEvidenceInput,
  type GoalStageInput
} from "../src/goal-progress.ts";

function evidence(partial: Partial<GoalEvidenceInput>): GoalEvidenceInput {
  return {
    progressValue: null,
    progressKind: null,
    understandingLevel: null,
    issueText: null,
    reviewStatus: "active",
    createdAtMs: 0,
    ...partial
  };
}

test("absolute progress uses the latest active value and matches the 210/500 example", () => {
  const rows = [
    evidence({ progressValue: 100, progressKind: "absolute", createdAtMs: 1 }),
    evidence({ progressValue: 210, progressKind: "absolute", createdAtMs: 2 }),
    evidence({
      progressValue: 480,
      progressKind: "absolute",
      reviewStatus: "corrected",
      createdAtMs: 3
    })
  ];
  assert.deepEqual(quantityProgress(rows, 500), { completed: 210, percent: 42 });
});

test("delta progress sums active values and clamps to total", () => {
  const rows = [
    evidence({ progressValue: 20, progressKind: "delta", createdAtMs: 1 }),
    evidence({ progressValue: 30, progressKind: "delta", createdAtMs: 2 }),
    evidence({
      progressValue: 999,
      progressKind: "delta",
      reviewStatus: "withdrawn",
      createdAtMs: 3
    })
  ];
  assert.deepEqual(quantityProgress(rows, 40), { completed: 40, percent: 100 });
});

test("no evidence or no positive total means no percentage, never a fabricated one", () => {
  assert.equal(quantityProgress([], 500), null);
  assert.equal(quantityProgress([evidence({ progressValue: 3, progressKind: "delta" })], 0), null);
  assert.equal(quantityProgress([evidence({ progressValue: 3, progressKind: "delta" })], -1), null);
  assert.equal(quantityProgress([evidence({})], 10), null);
});

test("mixed absolute and delta evidence uses the latest absolute baseline plus later increments", () => {
  const rows = [
    evidence({ progressValue: 100, progressKind: "absolute", createdAtMs: 1 }),
    evidence({ progressValue: 20, progressKind: "delta", createdAtMs: 2 }),
    evidence({ progressValue: 210, progressKind: "absolute", createdAtMs: 3 }),
    evidence({ progressValue: 5, progressKind: "delta", createdAtMs: 4 })
  ];
  assert.deepEqual(quantityProgress(rows, 500), { completed: 215, percent: 43 });
});

test("stage progress weights stages and reports current stage", () => {
  const stages: GoalStageInput[] = [
    { stageKey: "basics", status: "COMPLETED", weight: 1, orderIndex: 0 },
    { stageKey: "sched", status: "ACTIVE", weight: 3, orderIndex: 1 },
    { stageKey: "net", status: "PENDING", weight: 1, orderIndex: 2 }
  ];
  const byStage = new Map<string, GoalEvidenceInput[]>([
    ["sched", [evidence({ progressValue: 0.5, progressKind: "absolute" })]]
  ]);
  const result = stageProgress(stages, byStage);
  assert.equal(result.percent, 50);
  assert.equal(result.completedStages, 1);
  assert.equal(result.totalStages, 3);
  assert.equal(result.currentStageKey, "sched");
});

test("stage progress without complete weights shows facts instead of a fake percent", () => {
  const stages: GoalStageInput[] = [
    { stageKey: "a", status: "COMPLETED", weight: 1, orderIndex: 0 },
    { stageKey: "b", status: "ACTIVE", weight: null, orderIndex: 1 }
  ];
  const result = stageProgress(stages, new Map());
  assert.equal(result.percent, null);
  assert.equal(result.completedStages, 1);
  assert.equal(result.currentStageKey, "b");
});

test("expanded scope keeps completed work instead of erasing it", () => {
  const before: GoalStageInput[] = [
    { stageKey: "a", status: "COMPLETED", weight: 1, orderIndex: 0 },
    { stageKey: "b", status: "ACTIVE", weight: 1, orderIndex: 1 }
  ];
  const after: GoalStageInput[] = [
    ...before,
    { stageKey: "c", status: "PENDING", weight: 1, orderIndex: 2 },
    { stageKey: "d", status: "PENDING", weight: 1, orderIndex: 3 }
  ];
  const empty = new Map<string, GoalEvidenceInput[]>();
  const first = stageProgress(before, empty);
  const expanded = stageProgress(after, empty);
  assert.equal(first.percent, 50);
  assert.equal(expanded.percent, 25);
  assert.equal(expanded.completedStages, 1);
});

test("mastery summary never turns finished chapters into mastery and keeps open issues", () => {
  const rows = [
    evidence({ understandingLevel: 2, createdAtMs: 1 }),
    evidence({ understandingLevel: null, issueText: "CFS 还没搞明白", createdAtMs: 2 }),
    evidence({ understandingLevel: 3, reviewStatus: "withdrawn", createdAtMs: 3 })
  ];
  const result = masterySummary(rows);
  assert.equal(result.highestLevel, 2);
  assert.deepEqual(result.openIssues, ["CFS 还没搞明白"]);
});

test("goal summary for mastery and open goals has no fabricated percent but keeps latest progress time", () => {
  const summary = goalSummary({
    progressMode: "mastery",
    quantityTotal: null,
    stages: [],
    evidence: [evidence({ understandingLevel: 1, createdAtMs: 123 })],
    evidenceByStage: new Map()
  });
  assert.equal(summary.percent, null);
  assert.equal(summary.latestProgressAtMs, 123);
  const open = goalSummary({
    progressMode: "open",
    quantityTotal: null,
    stages: [],
    evidence: [],
    evidenceByStage: new Map()
  });
  assert.equal(open.percent, null);
  assert.equal(open.latestProgressAtMs, null);
});

test("quantity goal summary combines progress, issues and current stage", () => {
  const stages: GoalStageInput[] = [
    { stageKey: "read", status: "ACTIVE", weight: 1, orderIndex: 0 }
  ];
  const summary = goalSummary({
    progressMode: "quantity",
    quantityTotal: 500,
    stages,
    evidence: [
      evidence({ progressValue: 210, progressKind: "absolute", createdAtMs: 7 }),
      evidence({ issueText: "第三章例子看不懂", createdAtMs: 9 })
    ],
    evidenceByStage: new Map()
  });
  assert.equal(summary.percent, 42);
  assert.equal(summary.completed, 210);
  assert.equal(summary.currentStageKey, "read");
  assert.deepEqual(summary.openIssues, ["第三章例子看不懂"]);
});

test("personal planning stats require enough evidence and never promise a finish date", () => {
  assert.equal(personalPlanningStats([evidence({ createdAtMs: 1 })]), null);
  const day = 86_400_000;
  const rows = [
    evidence({ progressKind: "delta", progressValue: 10, createdAtMs: 0 }),
    evidence({ progressKind: "delta", progressValue: 20, createdAtMs: day }),
    evidence({
      progressKind: "delta",
      progressValue: 30,
      createdAtMs: 3 * day,
      issueText: "时间不够"
    })
  ];
  const stats = personalPlanningStats(rows);
  assert.ok(stats);
  assert.equal(stats.avgIntervalDays, 1.5);
  assert.equal(stats.avgDelta, 20);
  assert.deepEqual(stats.topIssues, ["时间不够"]);
});
