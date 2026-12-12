import assert from "node:assert/strict";
import test from "node:test";
import { filterHabits, habitEvidenceSummary } from "../src/app/dashboard/habit-evidence-display";
import { habitRecordExcerpts } from "../src/server/habit-service";

test("habit search matches the displayed plan and trusts the server's feedback flag only", () => {
  const a = { title: "先列假设", action: "写下第二个解释", cue: "每天晚饭后",
    growth: { minimumAction: "写 1 个反例", trigger: "复盘时", needsFeedback: true } };
  const b = { title: "写下复盘", action: "打开 Markdown", cue: "完成任务时",
    growth: { execution: { completed: 8, eligible: 9 }, needsFeedback: false } };
  const c = { title: "复盘前深呼吸", action: "深吸气", cue: null,
    growth: { freshness: { status: "historical" as const } } };
  const rows = [a, b, c];
  assert.deepEqual(filterHabits(rows, "复盘", false), rows);
  assert.deepEqual(filterHabits(rows, "复盘", true), [a]);
  assert.deepEqual(filterHabits(rows, "  mARKdown ", false), [b]);
  assert.deepEqual(filterHabits(rows, "写 1", false), [a]);
  assert.deepEqual(filterHabits(rows, "晚饭", true), [a]);
  assert.deepEqual(filterHabits(rows, "深吸气", true), []);
  assert.deepEqual(filterHabits(rows, "", true), [a]);
  assert.deepEqual(filterHabits(rows, "", false), rows);
});

test("event history returns only bounded user excerpts with their linked reflection", () => {
  const source = "我".repeat(159) + "🙂追加";
  assert.deepEqual(habitRecordExcerpts({ sourceQuote: source, timingAmendmentQuote: "其实是昨天", internal: "hidden" },
    { sourceQuote: "开始得很自然", note: "summary" }), {
    sourceQuote: "我".repeat(159) + "🙂…", timingAmendmentQuote: "其实是昨天", reflectionQuote: "开始得很自然"
  });
  assert.deepEqual(habitRecordExcerpts(["untrusted"], null),
    { sourceQuote: null, timingAmendmentQuote: null, reflectionQuote: null });
});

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
