import test from "node:test";
import assert from "node:assert/strict";
import { authorizeAssistantCommand } from "../src/server/assistant-command.js";

const habits = [
  { id: "00000000-0000-4000-8000-000000000001", title: "晚间阅读" },
  { id: "00000000-0000-4000-8000-000000000002", title: "每日运动" }
];
const history = [
  { role: "user" as const, text: "最近每天晚上都会看书。" },
  { role: "assistant" as const, text: "现在开始晚间阅读的时候，还需要刻意提醒自己吗？" }
];
const plan = {
  intent: "record_reflection",
  habitId: null,
  title: null,
  action: null,
  cue: "吃完饭",
  status: null,
  when: null,
  initiationLevel: 3,
  confidence: 0.9,
  quote: "基本不用了，吃完饭就很自然地拿起书了",
  reply: "已记录"
};

test("ellipsis resolves against prior assistant question without inventing a date", () => {
  const result = authorizeAssistantCommand(
    plan,
    "基本不用了，吃完饭就很自然地拿起书了。",
    habits,
    history
  );
  assert.equal(result.intent, "record_reflection");
  assert.equal(result.target?.title, "晚间阅读");
  assert.equal(result.when, null);
});

test("history alone cannot authorize a write", () => {
  const result = authorizeAssistantCommand(plan, "嗯。", habits, history);
  assert.equal(result.intent, "clarify");
});

test("a quote that is not in the current message cannot be saved", () => {
  const result = authorizeAssistantCommand(
    { ...plan, quote: "基本不用了" },
    "吃完饭后我会看书。",
    habits,
    history
  );
  assert.equal(result.intent, "clarify");
});

test("a current dated completion can refer to the one habit in the immediately discussed context", () => {
  const result = authorizeAssistantCommand(
    { ...plan, intent: "record_opportunity", status: "done", when: "today", quote: null },
    "今天做了。",
    habits,
    history
  );
  assert.equal(result.intent, "record_opportunity");
  assert.equal(result.target?.id, habits[0]!.id);
});

test("a named completion with multiple owned habits takes precedence over older topics", () => {
  const action = {
    ...plan,
    intent: "record_opportunity",
    status: "done",
    when: "today",
    quote: null
  };
  for (const habitId of [null, habits[1]!.id]) {
    const result = authorizeAssistantCommand(
      { ...action, habitId },
      "今天完成了每日运动。",
      habits,
      history
    );
    assert.equal(result.intent, "record_opportunity");
    assert.equal(result.target?.id, habits[1]!.id);
  }
  assert.equal(
    authorizeAssistantCommand(
      { ...action, habitId: habits[0]!.id },
      "今天完成了每日运动。",
      habits,
      history
    ).intent,
    "clarify"
  );
  assert.equal(
    authorizeAssistantCommand(
      { ...action, habitId: habits[0]!.id },
      "今天完成了每日运动和晚间阅读。",
      habits,
      history
    ).intent,
    "clarify"
  );
});

test("third-party feelings cannot be stored as the user's reflection", () => {
  const result = authorizeAssistantCommand(
    { ...plan, quote: "朋友说他很自然" },
    "朋友说他很自然。",
    habits,
    history
  );
  assert.equal(result.intent, "clarify");
});

test("quoted feelings cannot be stored as the user's own reflection", () => {
  const result = authorizeAssistantCommand(
    { ...plan, quote: "很自然" },
    "他说“很自然”。",
    habits,
    history
  );
  assert.equal(result.intent, "clarify");
});

test("ambiguous history cannot select a habit", () => {
  const result = authorizeAssistantCommand(plan, "基本不用了，吃完饭就很自然地拿起书了。", habits, [
    { role: "user", text: "我晚上看书，也跑步。" },
    { role: "assistant", text: "晚间阅读和每日运动，哪个更自然？" }
  ]);
  assert.equal(result.intent, "clarify");
});
