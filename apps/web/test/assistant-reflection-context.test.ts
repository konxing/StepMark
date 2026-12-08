import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import type { AssistantHistory } from "@stepmark/contracts";
import { authorizeAssistantCommand, verifiedInitiationEvidence, type ParsedAssistantCommand } from "../src/server/assistant-command";
import { completedConversationHabit, groundConversationReflectionEvent, readAssistantHabitEventContext } from "../src/server/assistant-habit-event-context";
import { canEnrichUnscoredConversationReflection } from "../src/server/assistant-habit-actions";

const owner = "00000000-0000-4000-8000-000000000001";
const habit = { id: "00000000-0000-4000-8000-000000000002", title: "先列假设" };
const eventId = "00000000-0000-4000-8000-000000000003";
const completedText = "昨天上午完成了先列假设。";
const message = "现在大多会自己开始。";
const history: AssistantHistory = [{ role: "user", text: completedText }, { role: "assistant", text: "开始先列假设时感觉如何？" }];
const proposal: ParsedAssistantCommand = { intent: "record_reflection", habitId: habit.id,
  title: null, action: null, cue: null, status: null, when: null, initiationLevel: 3,
  confidence: .9, quote: "大多会自己开始", reply: "收到。", requestRefit: false };
const event = { id: eventId, habitId: habit.id, opportunityKey: "session:2026-12-07:morning", revision: 0,
  eligible: true, completed: true, context: { sourceQuote: completedText } };

function store(rows = [event]) {
  return { habitEvent: { findMany: async ({ where }: any) => {
    assert.equal(where.habit.userId, owner);
    assert.equal(where.habitId, habit.id);
    return rows;
  } } } as unknown as PrismaClient;
}

test("an undated natural feeling follows the exact owned completion and preserves its actual day", async () => {
  const command = authorizeAssistantCommand(proposal, message, [habit], history);
  assert.equal(command.intent, "record_reflection");
  const events = await readAssistantHabitEventContext(store(), owner, "2026-12-08", message, [habit], history);
  const grounded = groundConversationReflectionEvent(command, events);
  assert.deepEqual(grounded.reflectionEvent, { id: eventId, day: "2026-12-07" });
  assert.equal(grounded.when, null);
  assert.equal(verifiedInitiationEvidence(grounded, message)?.level, 3);
});

test("feelings alone, unfinished events, ambiguous occurrences and another target provide no completion proof", async () => {
  const command = authorizeAssistantCommand(proposal, message, [habit], history);
  const cases = [
    { rows: [event], history: [{ role: "assistant" as const, text: "先列假设感觉如何？" }] },
    { rows: [{ ...event, completed: false }], history },
    { rows: [event, { ...event, id: owner, opportunityKey: "session:2026-12-07:afternoon" }], history }
  ];
  for (const sample of cases) {
    const events = await readAssistantHabitEventContext(store(sample.rows), owner, "2026-12-08", message, [habit], sample.history);
    assert.equal(groundConversationReflectionEvent(command, events).reflectionEvent, undefined);
  }
  assert.equal(groundConversationReflectionEvent(command, [{ ...event, habitId: owner, followsCompletion: true }]).reflectionEvent, undefined);
  assert.equal(groundConversationReflectionEvent({ ...command, eventId: owner }, [{ ...event, followsCompletion: true }]).reflectionEvent, undefined);
});

test("an anonymous completion carries its unique conversation habit only through the actual saved source", async () => {
  const text = "今天上午做了。";
  const turns: AssistantHistory = [{ role: "assistant", text: "已建立先列假设。" },
    { role: "user", text }, { role: "assistant", text: "收到，这次两栏各写了什么？" }];
  const feeling = "这次开始得很自然。";
  const raw = { ...proposal, habitId: null, quote: "开始得很自然" };
  const rows = [{ ...event, context: { sourceQuote: text } }];
  const events = await readAssistantHabitEventContext(store(rows), owner, "2026-12-08", feeling, [habit], turns);
  const allowed = authorizeAssistantCommand(raw, feeling, [habit], turns, completedConversationHabit(events));
  assert.equal(allowed.intent, "record_reflection");
  assert.equal(groundConversationReflectionEvent(allowed, events).reflectionEvent?.id, eventId);
  for (const rows of [[], [{ ...event, completed: false, context: { sourceQuote: text } }],
    [{ ...event, context: { sourceQuote: "另一段对话" } }]]) {
    const events = await readAssistantHabitEventContext(store(rows), owner, "2026-12-08", feeling, [habit], turns);
    assert.equal(authorizeAssistantCommand(raw, feeling, [habit], turns, completedConversationHabit(events)).intent, "clarify");
  }
  const other = { id: owner, title: "晚间阅读" };
  const ambiguous = [...turns];
  ambiguous[0] = { role: "assistant", text: "先列假设或晚间阅读都可以反馈。" };
  assert.deepEqual(await readAssistantHabitEventContext(store(rows), owner, "2026-12-08", feeling, [habit, other], ambiguous), []);
  assert.equal(authorizeAssistantCommand({ ...raw, habitId: other.id }, feeling, [habit, other], turns,
    completedConversationHabit(events)).intent, "clarify");
  assert.equal(authorizeAssistantCommand({ ...raw, intent: "record_opportunity", status: "done", when: "today" },
    "今天上午做了。", [habit], turns, completedConversationHabit(events)).intent, "clarify");
});

test("an explicit just-completed report can carry a provisional natural-language feeling without a numeric question", () => {
  const text = "刚才做了先列假设，现在大多会自己开始。";
  const command = authorizeAssistantCommand({ ...proposal, intent: "record_opportunity", status: "done" }, text, [habit]);
  assert.equal(command.intent, "record_opportunity");
  assert.equal(command.when, "today");
  assert.equal(verifiedInitiationEvidence(command, text)?.level, 3);
  assert.equal(verifiedInitiationEvidence({ ...command, initiationLevel: 4 }, text), null);
});

test("a specific follow-up may take an unscored conversation event slot without replacing a user's rating", () => {
  const previous = { initiationLevel: null, aiLevel: null, aiPromptVersion: "conversation-intent-v1", reviewStatus: "provisional" };
  assert.equal(canEnrichUnscoredConversationReflection(previous), true);
  assert.equal(canEnrichUnscoredConversationReflection({ ...previous, initiationLevel: 2 }), false);
  assert.equal(canEnrichUnscoredConversationReflection({ ...previous, aiLevel: 3 }), false);
  assert.equal(canEnrichUnscoredConversationReflection({ ...previous, reviewStatus: "rejected" }), false);
});
