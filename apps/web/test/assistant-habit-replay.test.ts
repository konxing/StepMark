import test from "node:test";
import assert from "node:assert/strict";
import type { Prisma } from "../src/generated/prisma/client";
import { authorizeAssistantCommand, type ParsedAssistantCommand } from "../src/server/assistant-command";
import { executeAssistantHabitAction } from "../src/server/assistant-habit-actions";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import HabitOpportunityHistory from "../src/app/dashboard/habit-opportunity-history";
import { groundConversationDateCorrection, groundConversationReflectionEvent,
  validatedConversationRetelling } from "../src/server/assistant-habit-event-context";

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

test("completion, feeling, restatement and day amendment retain one event and one linked note", async () => {
  const userId = "00000000-0000-4000-8000-000000000001";
  const habit = { id: "00000000-0000-4000-8000-000000000002", title: "先列假设" };
  const id = "00000000-0000-4000-8000-000000000003";
  const turn = [{ role: "assistant" as const, text: "先列假设进行得怎么样？" }];
  const plan: ParsedAssistantCommand = { intent: "record_opportunity", habitId: habit.id,
    title: null, action: null, cue: null, status: "done", when: "today", initiationLevel: null,
    confidence: .95, quote: null, reply: "", requestRefit: false };
  type Event = { id: string; habitId: string; opportunityKey: string; revision: number; completed: boolean;
    eligible: boolean; occurredAt: Date; context: { sourceQuote: string; timingAmendmentQuote?: string } };
  type Note = { eventId: string; observedAt: Date; note: string };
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
      findMany: empty,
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
  const message = "今天做了";
  const command = authorizeAssistantCommand(plan, message, [habit], turn);
  const first = await executeAssistantHabitAction({ ...args, command, message });
  assert.equal(first?.change?.eventId, id);
  const repeat = await executeAssistantHabitAction({ ...args, command, message });
  assert.equal(repeat?.change, null);
  const feeling = "补一句感受，这次开始得很自然。";
  const note = groundConversationReflectionEvent(authorizeAssistantCommand({ ...plan, intent: "record_reflection",
    when: null, status: null, quote: "开始得很自然" }, feeling, [habit], turn), [{ ...events[0]!, followsCompletion: true }]);
  const second = await executeAssistantHabitAction({ ...args, command: note, message: feeling });
  assert.equal(second?.change?.eventId, id);
  const previous = { ...habit, eventId: second!.change!.eventId! };
  const third = validatedConversationRetelling("刚才说的是同一次", previous, events);
  assert.equal(third?.change, null);
  const date = "其实是昨天";
  const correction = groundConversationDateCorrection(authorizeAssistantCommand(plan, date, [habit], turn),
    plan, date, { ...habit, eventId: third!.habitContext.eventId }, events);
  const last = await executeAssistantHabitAction({ ...args, command: correction, message: date });
  assert.equal(last?.change?.eventId, id);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.opportunityKey, "daily:2026-12-07");
  assert.equal(events[0]!.context.sourceQuote, message);
  assert.equal(events[0]!.context.timingAmendmentQuote, date);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.note, feeling);
  assert.equal(notes[0]!.observedAt.getTime(), events[0]!.occurredAt.getTime());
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
