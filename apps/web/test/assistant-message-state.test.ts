import test from "node:test";
import assert from "node:assert/strict";
import { chatRequestHistory, mergeChatHistory, upsertChatMessage } from "../src/app/dashboard/assistant-message-state";
import { canDiscussGoal, freezeChatRequest, permitsOriginalRequest, revokesCardConsent, withoutGoalPrefill } from "../src/app/dashboard/assistant-send-state";

test("a sticker display change from another tab keeps pending plans, revoking consent clears them", () => {
  const initial = { consent: true, personalGrowth: false, researchConsent: false, encouragementEnabled: true };
  const hidden = { ...initial, encouragementEnabled: false };
  assert.equal(revokesCardConsent(initial, hidden), false);
  assert.equal(revokesCardConsent({ ...initial, personalGrowth: true }, hidden), true);
  assert.equal(revokesCardConsent({ ...initial, researchConsent: true }, hidden), true);
  assert.equal(revokesCardConsent(initial, { ...hidden, consent: false }), true);
});

test("coaching style belongs to this account and freezes for retries only with growth consent", () => {
  const preferences = { userId: "owner", consent: true, recordEvidence: false, researchConsent: false,
    coachingStyle: "steps" as const, personalGrowth: true };
  const input = { ...preferences, message: "我今天先做什么？", history: [], encouragement: true };
  const body = freezeChatRequest(input);
  assert.equal(body.coachingStyle, "steps");
  assert.ok(!("encouragement" in body));
  assert.ok(!("coachingStyle" in freezeChatRequest({ ...input, personalGrowth: false })));
  const pending = { body, receiptOnly: false };
  assert.equal(permitsOriginalRequest(pending, preferences), true);
  assert.equal(permitsOriginalRequest(pending, { ...preferences, coachingStyle: "questions" }), false);
  assert.equal(permitsOriginalRequest(pending, { ...preferences, personalGrowth: false }), false);
  assert.equal(permitsOriginalRequest(pending, { ...preferences, userId: "other" }), false);
});

test("goal discussion waits for account drafts and never reassigns user text or an outstanding request", () => {
  const ready = { draft: "", draftsReady: true, locked: false, habitFeedback: null };
  const goal = { id: "goal-a", title: "练琴", text: "聊聊我的目标「练琴」" };
  assert.equal(canDiscussGoal(ready), true);
  assert.equal(canDiscussGoal({ ...ready, draftsReady: false }), false);
  assert.equal(canDiscussGoal({ ...ready, draft: "我刚走了五公里" }), false);
  assert.equal(canDiscussGoal({ ...ready, locked: true }), false);
  assert.equal(canDiscussGoal({ ...ready, habitFeedback: "阅读" }), false);
  assert.equal(canDiscussGoal({ ...ready, draft: goal.text, selectedGoal: goal }), true);
  assert.equal(canDiscussGoal({ ...ready, draft: goal.text + "补充", selectedGoal: goal }), false);
  assert.equal(withoutGoalPrefill(goal.text, goal), "");
  assert.equal(withoutGoalPrefill("昨天读了十页", goal), "昨天读了十页");
});

test("a slow history page preserves turns sent while it was loading", () => {
  const current = [{ id: "new:user", role: "user" as const, text: "new" }];
  const merged = mergeChatHistory<import("../src/app/dashboard/assistant-message-state").ChatMessage>(current,
    [{ id: "old:assistant", role: "assistant", text: "old" }]);
  assert.deepEqual(merged.map(item => item.id), ["old:assistant", "new:user"]);
});

test("recovery replaces a partial answer in its original turn", () => {
  const partial = [{ id: "request:assistant", turnId: "request", role: "assistant" as const, text: "partial" }];
  const recovered = upsertChatMessage(partial, { ...partial[0]!, text: "complete" });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]!.text, "complete");
  assert.equal(mergeChatHistory(recovered, partial)[0]!.text, "complete");
});

test("long-material context retains the tail and excludes attached receipts", () => {
  const text = "材料".repeat(1600) + "末尾关键事实";
  const history = chatRequestHistory([{ id: "turn:user", role: "user", text },
    { id: "analysis:receipt", role: "assistant", text: "已保存", kind: "status" }]);
  assert.equal(history[0]!.text, text);
  assert.equal(history.length, 1);
});
