import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const panel = readFileSync(join(root, "src/app/dashboard/goal-panel.tsx"), "utf8");
const client = readFileSync(join(root, "src/app/dashboard/dashboard-client.tsx"), "utf8");
const chat = readFileSync(join(root, "src/app/dashboard/assistant-chat-panel.tsx"), "utf8");
const css = readFileSync(join(root, "src/app/styles/dashboard.css"), "utf8");

test("goal panel never renders a percentage without server-derived evidence", () => {
  assert.ok(panel.includes("derived.percent !== null"), "percent must come from derived evidence");
  assert.ok(panel.includes("尚无进展记录"), "no-evidence state must be explicit");
  assert.ok(!panel.includes("Math.random"), "no fabricated progress");
});

test("goal panel exposes the required quick actions and discuss entry", () => {
  for (const label of ["与 AI 讨论", "详情", "暂停", "恢复", "完成", "归档"]) {
    assert.ok(panel.includes(label), `missing quick action ${label}`);
  }
  assert.ok(panel.includes("stepmark:discuss-goal"), "discuss must prefill the assistant");
  assert.ok(panel.indexOf("与 AI 讨论") < panel.indexOf('className="goal-more"'), "discussion should be a visible action on each active goal");
  assert.ok(chat.includes("stepmark:discuss-goal"), "assistant must accept the prefill event");
  assert.ok(panel.includes("title: goal.title"), "the composer needs a human-readable label");
  assert.ok(chat.includes("selectedGoal.title") && chat.includes("取消关联目标"));
  assert.ok(chat.includes("canDiscussGoal(") && chat.includes("withoutGoalPrefill("));
  assert.ok(chat.includes("draftOwner !== consentUser"), "wait for the owner's stored draft before saving or accepting deep links");
});

test("dashboard mounts the goal panel and chat refreshes it after goal changes", () => {
  assert.ok(
    /<GoalPanel\s+revision=\{goalRevision\}\s+onViewHabit=/u.test(client),
    "dashboard must mount the panel"
  );
  assert.ok(chat.includes("data.goal"), "assistant must refresh when a goal changed");
});

test("inactive goals are collapsible and evidence corrections are visibly marked", () => {
  assert.ok(panel.includes("已完成、取消与归档"), "inactive group must be collapsible");
  assert.ok(panel.includes("已撤回") && panel.includes("已更正"), "review status must be visible");
  assert.ok(css.includes(".goal-panel-heading"), "styles must exist");
});

test("status changes go through the revision-checked PATCH contract", () => {
  assert.ok(panel.includes("expectedRevision: goal.revision"), "optimistic revision must be sent");
  assert.ok(panel.includes("cancelConfirmation"), "cancel must require confirmation");
});
