import test from "node:test";
import assert from "node:assert/strict";
import { chatRequestHistory, mergeChatHistory, upsertChatMessage } from "../src/app/dashboard/assistant-message-state";

test("a slow history page preserves turns sent while it was loading", () => {
  const current = [{ id: "new:user", role: "user" as const, text: "new" }];
  const merged = mergeChatHistory(current, [{ id: "old:assistant", role: "assistant" as const, text: "old" }]);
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
