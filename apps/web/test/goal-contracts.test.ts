import test from "node:test";
import assert from "node:assert/strict";
import {
  goalCreateSchema,
  goalEvidenceCreateSchema,
  goalEvidencePatchSchema,
  goalLinkCreateSchema,
  goalPatchSchema,
  goalPlanPutSchema
} from "@stepmark/contracts";

test("goal creation accepts a simple goal without forcing stages", () => {
  const parsed = goalCreateSchema.safeParse({
    title: "读完《心理学导论》",
    goalType: "simple",
    progressMode: "quantity",
    quantityTotal: 500,
    quantityUnit: "页",
    completionCriterion: "读完全书并写出三句自己的总结"
  });
  assert.equal(parsed.success, true);
});

test("simple goals must not be force-split into stages", () => {
  const parsed = goalCreateSchema.safeParse({
    title: "买一个台灯",
    goalType: "simple",
    progressMode: "open",
    stages: [{ stageKey: "a", title: "阶段一" }]
  });
  assert.equal(parsed.success, false);
});

test("stage plans are bounded and require observable completion criteria", () => {
  const tooMany = goalPlanPutSchema.safeParse({
    reason: "重新规划",
    stages: Array.from({ length: 13 }, (_, index) => ({
      stageKey: `s${index}`,
      title: `阶段${index}`,
      completionCriterion: "可观察结果"
    }))
  });
  assert.equal(tooMany.success, false);
  const missingCriterion = goalPlanPutSchema.safeParse({
    reason: "重新规划",
    stages: [{ stageKey: "basics", title: "进程基础" }]
  });
  assert.equal(missingCriterion.success, false);
  const ok = goalPlanPutSchema.safeParse({
    expectedRevision: 0,
    reason: "拆分过难阶段",
    stages: [
      {
        stageKey: "basics",
        title: "进程基础",
        completionCriterion: "能解释进程与线程区别",
        weight: 1
      },
      {
        stageKey: "sched",
        title: "调度",
        completionCriterion: "能解释时间片调度",
        dependsOn: ["basics"],
        estimatedMinutes: 300,
        weight: 3
      }
    ]
  });
  assert.equal(ok.success, true);
  assert.equal(
    goalPlanPutSchema.safeParse({
      reason: "缺少版本",
      stages: [{ stageKey: "a", title: "阶段", completionCriterion: "结果" }]
    }).success,
    false
  );
});

test("goal patch requires optimistic revision and valid status", () => {
  assert.equal(goalPatchSchema.safeParse({ status: "PAUSED" }).success, false);
  assert.equal(goalPatchSchema.safeParse({ expectedRevision: 0, status: "SLEEP" }).success, false);
  assert.equal(goalPatchSchema.safeParse({ expectedRevision: 0, status: "PAUSED" }).success, true);
});

test("progress evidence separates absolute from delta and keeps unknown dates null", () => {
  assert.equal(
    goalEvidenceCreateSchema.safeParse({
      kind: "completed_content",
      quote: "看到第210页",
      progressKind: "absolute"
    }).success,
    false
  );
  assert.equal(
    goalEvidenceCreateSchema.safeParse({
      kind: "completed_content",
      quote: "看到第210页",
      progressValue: 210
    }).success,
    false
  );
  const absolute = goalEvidenceCreateSchema.safeParse({
    kind: "completed_content",
    quote: "看到第210页",
    progressValue: 210,
    progressKind: "absolute"
  });
  assert.equal(absolute.success, true);
  const noDate = goalEvidenceCreateSchema.safeParse({
    kind: "learning_progress",
    quote: "今天学了调度",
    occurredAt: null,
    timePrecision: "unknown"
  });
  assert.equal(noDate.success, true);
});

test("evidence correction requires a revision and withdraw flag or changed fields", () => {
  assert.equal(goalEvidencePatchSchema.safeParse({}).success, false);
  assert.equal(
    goalEvidencePatchSchema.safeParse({ expectedRevision: 1, withdraw: true }).success,
    true
  );
});

test("goal links only reference supported target types", () => {
  assert.equal(
    goalLinkCreateSchema.safeParse({ targetType: "friend", targetId: "x" }).success,
    false
  );
  assert.equal(
    goalLinkCreateSchema.safeParse({
      targetType: "habit",
      targetId: "550e8400-e29b-41d4-a716-446655440000"
    }).success,
    true
  );
});
