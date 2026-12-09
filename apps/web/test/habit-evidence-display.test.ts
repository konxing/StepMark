import assert from "node:assert/strict";
import test from "node:test";
import { habitEvidenceSummary } from "../src/app/dashboard/habit-evidence-display";

test("list and chat sidebar describe one completion without treating two source records as days or automaticity", () => {
  const habit = { _count: { events: 2 }, growth: { execution: { completed: 1, eligible: 1 },
    naturalInitiation: { evidenceDays: 0, directRatingDays: 0, inferredDays: 0 }, freshness: { status: "unknown" as const } } };
  const label = habitEvidenceSummary(habit.growth);
  assert.equal(label.execution, "完成 1 次 / 1 次已记录机会");
  assert.equal(label.initiation, "自然启动未评估 · 新鲜度未知");
  assert.equal(habitEvidenceSummary({ ...habit.growth, naturalInitiation: { evidenceDays: 1, directRatingDays: 1, inferredDays: 0 },
    freshness: { status: "historical" } }).initiation, "自然启动：本人自评 1 天 · 对话估计 0 天 · 历史证据 · 待近期反馈");
  assert.equal(habitEvidenceSummary(null).execution, "完成与机会证据待读取");
  assert.equal(habitEvidenceSummary(undefined).initiation, "自然启动未评估 · 新鲜度未知");
});
