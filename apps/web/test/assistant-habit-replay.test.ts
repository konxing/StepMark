import test from "node:test";
import assert from "node:assert/strict";
import type { Prisma, PrismaClient } from "../src/generated/prisma/client";
import { authorizeAssistantCommand, type ParsedAssistantCommand } from "../src/server/assistant-command";
import { executeAssistantHabitAction } from "../src/server/assistant-habit-actions";
import { buildHabitDynamics, type HabitDynamicsEvent } from "../src/server/habit-dynamics";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import HabitOpportunityHistory from "../src/app/dashboard/habit-opportunity-history";
import { groundConversationDateCorrection, groundConversationReflectionEvent,
  readAssistantHabitEventContext, validatedConversationRetelling } from "../src/server/assistant-habit-event-context";

test("an opportunity with unknown outcome stays unknown and can be corrected to a confirmed miss", async () => {
  const event = { id: "unreported", eligible: true, completed: false, outcomeState: "UNKNOWN",
    occurredAt: "2026-12-08T08:00:00Z", opportunityKey: "daily:2026-12-08", revision: 0 };
  const noop = () => {};
  const html = renderToStaticMarkup(createElement(HabitOpportunityHistory, {
    events: [event], expanded: true, correcting: null, history: null, historyBusy: false,
    onToggle: noop, onCorrect: noop, onReadHistory: noop, onCloseHistory: noop
  }));
  assert.match(html, /状态未明确/u);
  assert.doesNotMatch(html, /disabled=""[^>]*>改为未执行/u);
});

function habitReplay() {
  const userId = "00000000-0000-4000-8000-000000000001";
  const habit = { id: "00000000-0000-4000-8000-000000000002", title: "先列假设" };
  const id = "00000000-0000-4000-8000-000000000003";
  const turn = [{ role: "assistant" as const, text: "先列假设进行得怎么样？" }];
  const plan: ParsedAssistantCommand = { intent: "record_opportunity", habitId: habit.id,
    title: null, action: null, cue: null, status: "done", when: "today", initiationLevel: null,
    confidence: .95, quote: null, reply: "", requestRefit: false };
  type Event = HabitDynamicsEvent & { id: string; habitId: string; opportunityKey: string; revision: number;
    context: { sourceQuote: string; timingAmendmentQuote?: string; opportunityAliases?: string[] } };
  type Note = { eventId: string | null; observedAt: Date | null; observedLocalDate?: string | null; timePrecision?: string; note: string };
  const events: Event[] = [], notes: Note[] = [], corrections: unknown[] = [], audit: unknown[] = [];
  const empty = async () => [];
  // Exercise the production action with an in-memory transaction. No queue or database.
  const tx = {
    habit: { findFirst: async ({ select, where }: { select: { title?: boolean }; where: { userId: string } }) => {
      assert.equal(where.userId, userId);
      return select.title ? habit : null;
    } },
    habitEvent: {
      findUnique: async ({ where }: { where: { habitId_opportunityKey: { opportunityKey: string } } }) =>
        events.find(item => item.opportunityKey === where.habitId_opportunityKey.opportunityKey) ?? null,
      findFirst: async ({ where }: { where: { id: string; habitId: string } }) =>
        events.find(item => item.id === where.id && item.habitId === where.habitId),
      findMany: async ({ where }: { where: { habitId: string; OR: { opportunityKey?: string | { startsWith: string } }[] } }) =>
        events.filter(item => item.habitId === where.habitId && where.OR.some(({ opportunityKey }) =>
          typeof opportunityKey === "string" ? item.opportunityKey === opportunityKey
            : opportunityKey && item.opportunityKey.startsWith(opportunityKey.startsWith))),
      create: async ({ data }: { data: Event }) => {
        const eventId = events.length ? "00000000-0000-4000-8000-000000000004" : id;
        events.push({ ...data, id: eventId, revision: 0 });
        return { id: eventId };
      },
      updateMany: async ({ where, data }: { where: { id: string; revision: number }; data: Event }) => {
        assert.equal(where.id, id);
        assert.equal(where.revision, events[0]!.revision);
        events[0] = { ...events[0]!, ...data, revision: where.revision + 1 };
        return { count: 1 };
      }
    },
    habitReflection: { count: async () => 0, findUnique: async () => null, findMany: empty,
      create: async ({ data }: { data: Note }) => { notes.push(data); return { id: "note" }; },
      updateMany: async ({ where, data }: { where: { eventId: string }; data: Partial<Note> }) => {
        assert.equal(where.eventId, notes[0]!.eventId);
        Object.assign(notes[0]!, data);
      } },
    habitEventCorrection: { create: async ({ data }: { data: unknown }) => corrections.push(data) },
    auditLog: { create: async ({ data }: { data: unknown }) => audit.push(data) },
    predictionRecord: { updateMany: empty }, quantStateSnapshot: { updateMany: empty },
    personalModelParameter: { updateMany: empty, findMany: empty }, habitAssociation: { findMany: empty },
    modelVersion: { upsert: async () => ({ id: "model" }) }
  } as unknown as Prisma.TransactionClient;
  const args = { tx, userId, localDate: "2026-12-08", model: "synthetic" };
  return { args, tx, habit, id, plan, turn, events, notes, corrections, audit, empty };
}

test("a standalone feeling keeps an unknown day unless the user gives one", async () => {
  const { args, habit, plan, notes } = habitReplay();
  for (const day of ["", "昨天"]) {
    const message = `我${day}感觉先列假设开始时很自然`;
    const command = authorizeAssistantCommand({ ...plan, intent: "record_reflection", when: null,
      status: null, quote: "开始时很自然" }, message, [habit]);
    const result = await executeAssistantHabitAction({ ...args, command, message });
    assert.equal(result?.change?.kind, "reflection_recorded");
    assert.equal(notes.at(-1)?.eventId, null);
  }
  assert.equal(notes[0]!.observedAt, null);
  assert.equal(notes[0]!.observedLocalDate, null);
  assert.equal(notes[0]!.timePrecision, "unknown");
  assert.equal(notes[1]!.observedLocalDate, "2026-12-07");
  assert.equal(notes[1]!.timePrecision, "day");
});

test("a verified receipt disambiguates identical completion quotes on different days", async () => {
  const { args, habit, id, plan } = habitReplay();
  const message = "补一句感受，这次开始得很自然。";
  const history = [{ role: "user" as const, text: "今天做了" },
    { role: "assistant" as const, text: "上一轮已核对的习惯记录：「先列假设」。" }];
  const rows = [8, 7].map(day => ({ id: day === 8 ? id : "previous", habitId: habit.id,
    opportunityKey: `daily:2026-12-0${day}`, context: { sourceQuote: "今天做了" }, eligible: true, completed: true, revision: 0 }));
  const command = authorizeAssistantCommand({ ...plan, intent: "record_reflection", when: null,
    status: null, quote: "开始得很自然" }, message, [habit], history);
  async function linked(previousId?: string) {
    const db = { habitEvent: { findMany: async () => rows } } as unknown as PrismaClient;
    return groundConversationReflectionEvent(command, await readAssistantHabitEventContext(
      db, args.userId, args.localDate, message, [habit], history, previousId)).reflectionEvent;
  }
  assert.deepEqual(await linked(id), { id, day: "2026-12-08" });
  assert.equal(await linked(), undefined);
  rows.shift();
  assert.equal(await linked(id), undefined, "a stale receipt must not select another day by matching text");
});

test("date-only changes reject overlapping occurrences but preserve distinct sessions", async () => {
  for (const [today, yesterday, aliases, distinct] of [
    ["daily:2026-12-08", "session:2026-12-07:morning", ["daily:2026-12-07"], false],
    ["daily:2026-12-08", "session:2026-12-07:morning", [], false],
    ["session:2026-12-08:morning", "daily:2026-12-07", [], false],
    ["session:2026-12-08:morning", "session:2026-12-07:evening", ["session:2026-12-07:morning"], false],
    ["session:2026-12-08:morning", "session:2026-12-07:evening", ["daily:2026-12-07"], true],
    ["session:2026-12-08:morning:2", "session:2026-12-07:morning:1", [], true]
  ] as const) {
    const { args, habit, id, plan, turn, events, notes, corrections, audit } = habitReplay();
    const source = { id, habitId: habit.id, opportunityKey: today, revision: 0, eligible: true, completed: true,
      contextTag: null, outcomeState: "DONE" as const,
      occurredAt: new Date("2026-12-08T02:00:00Z"), context: { sourceQuote: "今天做了" } };
    events.push(source, { ...source, id: "yesterday", opportunityKey: yesterday,
      context: { sourceQuote: "昨天做了", opportunityAliases: [...aliases] } });
    notes.push({ eventId: id, observedAt: source.occurredAt, note: "开始很自然" });
    const message = "其实是昨天";
    const command = groundConversationDateCorrection(authorizeAssistantCommand(plan, message, [habit], turn),
      plan, message, { ...habit, eventId: id }, events);
    const result = await executeAssistantHabitAction({ ...args, command, message });
    assert.equal(result?.actionStatus, distinct ? undefined : "needs_clarification", today + " / " + yesterday);
    assert.equal(result?.change?.eventId, distinct ? id : undefined);
    assert.equal(events[0]!.opportunityKey, distinct ? today.replace("08", "07") : today);
    assert.equal(events[1]!.opportunityKey, yesterday);
    assert.equal(corrections.length, distinct ? 1 : 0);
    assert.equal(audit.length, distinct ? 1 : 0);
  }
});

test("only a new completion earns a sticker, including when the receipt also records a feeling", async () => {
  for (const [status, message] of [
    ["missed", "今天有机会但没做"], ["no_cue", "今天没有触发机会"],
    ["done", "今天做了，别给我发表情包"], ["done", "今天做了，不需要鼓励"],
    ["done", "今天做了，但我很难过"]
  ] as const) {
    const { args, habit, plan, turn, events } = habitReplay();
    const command = authorizeAssistantCommand({ ...plan, status }, message, [habit], turn);
    const result = await executeAssistantHabitAction({ ...args, command, message });
    assert.equal(events.length, 1, message);
    assert.equal(result?.encouragement, undefined, message);
  }
  const { args, habit, plan, turn } = habitReplay();
  const message = "今天做了，开始得很自然。";
  const command = authorizeAssistantCommand({ ...plan, quote: "开始得很自然", requestRefit: true }, message, [habit], turn);
  const first = await executeAssistantHabitAction({ ...args, command, message });
  assert.equal(first?.change?.kind, "reflection_recorded");
  assert.match(first.encouragement!, /^(?:highFive|starEyes|strength)$/u);
});

test("a new completion uses the user's own description for the sticker", async () => {
  for (const [message, sticker] of [
    ["今天做了", "highFive"], ["今天做了，终于坚持下来了", "strength"], ["今天做了，特别开心", "starEyes"]
  ] as const) {
    const { args, habit, plan, turn } = habitReplay();
    const command = authorizeAssistantCommand(plan, message, [habit], turn);
    assert.equal((await executeAssistantHabitAction({ ...args, command, message }))?.encouragement, sticker);
  }
});

test("completion, feeling, restatement and day amendment retain one event and one linked note", async () => {
  const { args, tx, habit, id, plan, turn, events, notes, corrections, audit, empty } = habitReplay();
  const message = "今天做了";
  const command = authorizeAssistantCommand(plan, message, [habit], turn);
  const first = await executeAssistantHabitAction({ ...args, command, message });
  assert.equal(first?.change?.eventId, id);
  assert.match(first.encouragement!, /^(?:highFive|starEyes|strength)$/u);
  const repeat = await executeAssistantHabitAction({ ...args, command, message });
  assert.equal(repeat?.change, null);
  assert.equal(repeat?.encouragement, undefined);
  const feeling = "补一句感受，这次开始得很自然。";
  const note = groundConversationReflectionEvent(authorizeAssistantCommand({ ...plan, intent: "record_reflection",
    when: null, status: null, quote: "开始得很自然" }, feeling, [habit], turn), [{ ...events[0]!, followsCompletion: true }]);
  const second = await executeAssistantHabitAction({ ...args, command: note, message: feeling });
  assert.equal(second?.change?.eventId, id);
  assert.equal(second?.encouragement, undefined);
  assert.equal(notes[0]!.timePrecision, "day");
  assert.equal(notes[0]!.observedLocalDate, null, "the linked event owns the date, even after correction");
  const previous = { ...habit, eventId: second!.change!.eventId! };
  const third = validatedConversationRetelling("刚才说的是同一次", previous, events);
  assert.equal(third?.change, null);
  const date = "其实是昨天";
  const correction = groundConversationDateCorrection(authorizeAssistantCommand(plan, date, [habit], turn),
    plan, date, { ...habit, eventId: third!.habitContext.eventId }, events);
  const last = await executeAssistantHabitAction({ ...args, command: correction, message: date });
  assert.equal(last?.change?.eventId, id);
  assert.equal(last?.encouragement, undefined);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.opportunityKey, "daily:2026-12-07");
  assert.equal(events[0]!.context.sourceQuote, message);
  assert.equal(events[0]!.context.timingAmendmentQuote, date);
  const detail = (event: HabitDynamicsEvent) => buildHabitDynamics({
    nowMs: Date.UTC(2026, 11, 8), total: { completed: 1, eligible: 1 }, events: [event], reflections: []
  });
  assert.equal(detail(events[0]!).stability.completed, 1);
  assert.equal(events[0]!.contextTag, null);
  assert.equal(detail({ ...events[0]!, contextTag: "" }).stability.completed, 1);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.note, feeling);
  assert.equal(notes[0]!.observedAt?.getTime(), events[0]!.occurredAt.getTime());
  assert.equal(corrections.length, 1);
  assert.equal(audit.length, 1);
  const next = await executeAssistantHabitAction({ ...args, command, message });
  assert.equal(next?.change?.kind, "opportunity_recorded");
  assert.equal(events.length, 2);
  assert.notEqual(events[1]!.id, events[0]!.id);
  assert.equal(events[1]!.opportunityKey, "daily:2026-12-08");
  await assert.rejects(executeAssistantHabitAction({ ...args, command, message,
    tx: { ...tx, habitEvent: { findUnique: async () => null, findMany: empty,
      create: async () => { throw new Error("write failed"); } } } as unknown as Prisma.TransactionClient }), /write failed/);
});
