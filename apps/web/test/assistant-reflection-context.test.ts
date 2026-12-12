import test from "node:test";
import assert from "node:assert/strict";
import type { Prisma, PrismaClient } from "../src/generated/prisma/client";
import type { AssistantHistory } from "@stepmark/contracts";
import { authorizeAssistantCommand, verifiedInitiationEvidence, type ParsedAssistantCommand } from "../src/server/assistant-command";
import { completedConversationHabit, groundConversationReflectionEvent, readAssistantHabitEventContext,
  groundConversationDateCorrection, requireHabitRecordingConsent, readPreviousConversationHabit,
  validatedConversationRetelling } from "../src/server/assistant-habit-event-context";
import { canEnrichUnscoredConversationReflection, executeAssistantHabitAction } from "../src/server/assistant-habit-actions";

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

test("a verified same-occurrence retelling is read-only and only its server-marked chat receipt carries context", async () => {
  const text = "我再补充一下，刚说的就是上午那一次，不是又做了一次。";
  const previous = { ...habit, eventId };
  const acknowledgement = validatedConversationRetelling(text, previous, [event]);
  assert.ok(acknowledgement);
  assert.equal(acknowledgement.analysisIntent, "chat");
  assert.equal(acknowledgement.change, null);
  assert.deepEqual(acknowledgement.habitContext, { habitId: habit.id, habitTitle: habit.title, eventId });
  assert.ok(validatedConversationRetelling("补充的是同一次，并非另一次。", previous, [event]));
  assert.ok(validatedConversationRetelling("刚才说的是同一次", previous, [event]));
  assert.equal(validatedConversationRetelling("刚才说的是同一次，今天又做了一次", previous, [event]), undefined);
  for (const message of ["上午又做了一次。", "刚说的就是昨天下午那一次，不是又做了一次。",
    "刚才日期说错了，是昨天上午做的，不是今天上午。", "上午同一次，不是又做了一次，现在开始得很自然。",
    "上午同一次，不是又做了一次，其实没有做。", "下午那一次，不是又做了一次。"])
    assert.equal(validatedConversationRetelling(message, previous, [event]), undefined);
  for (const events of [[], [{ ...event, completed: false }], [{ ...event, habitId: owner }]])
    assert.equal(validatedConversationRetelling(text, previous, events), undefined);
  assert.equal(validatedConversationRetelling(text, habit, [event]), undefined);

  let receipt: Record<string, unknown> = acknowledgement;
  const previousRequest = "00000000-0000-4000-8000-000000000004";
  const db = { assistantAction: { findUnique: async ({ where }: { where: { userId_requestId: unknown } }) => {
    assert.deepEqual(where.userId_requestId, { userId: owner, requestId: previousRequest });
    return { intent: "conversation", result: { userMessage: text, analysisReceipt: receipt } };
  } } } as unknown as PrismaClient;
  const body = { requestId: owner, consentToAI: true as const, responseMode: "conversation" as const,
    localDate: "2026-12-08", message: "刚才日期说错了，是昨天上午做的，不是今天上午。",
    history: [{ role: "user" as const, text }], historyRefs: [`${previousRequest}:user`] };
  assert.deepEqual(await readPreviousConversationHabit(db, owner, body, [habit]), previous);
  receipt = { ...acknowledgement, workEvidenceAdded: 1, goal: { goalId: owner } };
  assert.deepEqual(await readPreviousConversationHabit(db, owner, body, [habit]), previous);
  assert.equal(await readPreviousConversationHabit(db, owner, { ...body, message: "其实是昨天" }, [habit]), undefined);
  receipt = { analysisIntent: "chat", habitContext: acknowledgement.habitContext };
  assert.equal(await readPreviousConversationHabit(db, owner, body, [habit]), undefined);
  receipt = { ...acknowledgement, change: { habitId: habit.id, habitTitle: habit.title, eventId } };
  assert.equal(await readPreviousConversationHabit(db, owner, body, [habit]), undefined);
  receipt = { ...acknowledgement, progress: { repetitions: 1 } };
  assert.equal(await readPreviousConversationHabit(db, owner, body, [habit]), undefined);
});

test("an authorized ungraded feeling replaces only an unscored event slot and a completion quote creates no feeling slot", async () => {
  const text = "这次开始得很自然。";
  const allowed = authorizeAssistantCommand({ ...proposal, initiationLevel: 3, confidence: .72, quote: "开始得很自然" }, text, [habit], history);
  assert.equal(allowed.intent, "record_reflection");
  const command = groundConversationReflectionEvent(allowed, [{ ...event, followsCompletion: true }]);
  assert.equal(verifiedInitiationEvidence(command, text), null);
  let previous = { id: "prior-note", eventId: eventId as string | null, revision: 0, initiationLevel: null as number | null,
    aiLevel: null as number | null, aiPromptVersion: "conversation-intent-v1", reviewStatus: "provisional", note: completedText };
  const created: Record<string, unknown>[] = [];
  let released = 0;
  let priorPresent = true;
  const tx = {
    habit: { findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
      assert.equal(where.id, habit.id); assert.equal(where.userId, owner); return habit;
    } },
    habitEvent: {
      findFirst: async ({ where }: { where: { id: string; habitId: string; habit: { userId: string }; completed: boolean } }) => {
        assert.equal(where.id, eventId); assert.equal(where.habitId, habit.id);
        assert.equal(where.habit.userId, owner); assert.equal(where.completed, true); return event;
      },
      findUnique: async () => event
    },
    habitReflection: {
      count: async () => 0,
      findUnique: async () => priorPresent ? previous : null,
      updateMany: async ({ where }: { where: Record<string, unknown> }) => {
        assert.equal(where.id, previous.id); assert.equal(where.habitId, habit.id); assert.equal(where.eventId, eventId);
        assert.equal(where.revision, previous.revision); assert.equal(where.initiationLevel, null); assert.equal(where.aiLevel, null);
        assert.equal(where.aiPromptVersion, "conversation-intent-v1"); assert.equal(where.reviewStatus, "provisional");
        released++; previous.eventId = null; previous.reviewStatus = "superseded"; previous.revision++;
        return { count: 1 };
      },
      create: async ({ data }: { data: Record<string, unknown> }) => { created.push(data); return { id: `note-${created.length}` }; }
    }
  } as unknown as Prisma.TransactionClient;
  const args = { tx, userId: owner, localDate: "2026-12-08", message: text, command, model: "fixture" };
  const result = await executeAssistantHabitAction(args);
  assert.equal(result?.change?.eventId, eventId);
  assert.equal(result?.habitContext?.eventId, eventId);
  assert.equal(created[0]?.eventId, eventId);
  assert.equal(created[0]?.note, text);
  assert.equal(created[0]?.initiationLevel, null);
  assert.equal(created[0]?.aiLevel, null);
  assert.equal(previous.note, completedText);
  assert.equal(previous.reviewStatus, "superseded");
  assert.equal(previous.revision, 1);
  for (const rating of [{ initiationLevel: 2, aiLevel: null }, { initiationLevel: null, aiLevel: 3 }]) {
    previous = { ...previous, ...rating, eventId, reviewStatus: "provisional" };
    assert.equal((await executeAssistantHabitAction(args))?.change?.eventId, undefined);
    assert.equal(previous.eventId, eventId);
  }
  assert.equal(released, 1);
  const before = created.length;
  priorPresent = false;
  const completion = authorizeAssistantCommand({ ...proposal, intent: "record_opportunity", status: "done", when: "yesterday",
    initiationLevel: null, quote: completedText }, completedText, [habit]);
  const repeat = await executeAssistantHabitAction({ ...args, command: completion, message: completedText });
  assert.equal(created.length, before);
  assert.equal(repeat?.change, null);
  assert.equal(repeat?.habitContext?.eventId, eventId);
});

test("a date-only amendment cannot select a different occurrence or invent a completion", async () => {
  const update = { ...proposal, intent: "record_opportunity" as const, status: "done" as const,
    eventId, opportunityRelation: "correct" as const, initiationLevel: null, quote: null };
  const text = "其实是昨天";
  const previous = { ...habit, eventId };
  const today = { ...event, opportunityKey: "session:2026-12-08:morning" };
  const command = authorizeAssistantCommand(update, text, [habit], history);
  assert.equal(command.intent, "clarify", "a bare proposal is never proof");
  const resolve = (events: typeof today[], prior = previous, message = text) =>
    groundConversationDateCorrection(command, update, message, prior, events);
  assert.equal(resolve([today]).intent, "record_opportunity");
  assert.equal(resolve([today]).eventId, eventId);
  assert.equal(resolve([today]).when, "yesterday");
  for (const events of [[], [{ ...today, completed: false }], [{ ...today, eligible: false }],
    [{ ...today, habitId: owner }], [{ ...today, id: owner }]]) {
    assert.equal(resolve(events).intent, "clarify");
  }
  assert.equal(resolve([today], { ...previous, eventId: owner }).intent, "clarify");
  assert.equal(resolve([today], previous, "其实是昨天？").intent, "clarify");
  assert.equal(resolve([today], previous, "其实是昨天或今天").intent, "clarify");
  const correction = resolve([today]);
  for (const action of [correction, authorizeAssistantCommand(proposal, message, [habit], history)]) {
    assert.equal(requireHabitRecordingConsent(action, false, text).intent, "clarify");
    for (const refusal of ["不要记录", "今天做了，先别记了", "今天做了，不用记了", "今天做了，暂时不记录"]) {
      assert.equal(requireHabitRecordingConsent(action, true, refusal).intent, "clarify", refusal);
    }
    assert.equal(requireHabitRecordingConsent(action, true, "今天做了，不用记住步骤也能开始"), action);
    assert.equal(requireHabitRecordingConsent(action, true, text), action);
  }
  for (const [source, destination] of [[null, null], [today, { ...event, id: owner }]]) {
    const tx = { habit: { findFirst: async () => habit }, habitEvent: {
      findUnique: async () => destination, findFirst: async () => source
    } } as unknown as Prisma.TransactionClient;
    const result = await executeAssistantHabitAction({ tx, userId: owner, localDate: "2026-12-08",
      message: text, command: correction, model: "fixture" });
    assert.equal(result?.actionStatus, "needs_clarification");
    assert.equal(result?.change, null);
  }
});
