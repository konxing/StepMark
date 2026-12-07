import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import {
  loadSourcedHabitObservations,
  readHabitObservationSnapshot
} from "../src/server/quant-snapshots";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";
const nowMs = 30 * DAY;

function fakeDb() {
  const reflectionFindMany = async (query: any) => {
    if (query.where.aiStatus === "COMPLETED") {
      return [
        {
          id: "chat-ok",
          note: "看到电脑就自然而然打开了笔记",
          aiQuote: "自然而然打开了笔记",
          aiLevel: 4,
          event: { occurredAt: new Date(3 * DAY), opportunityKey: "daily:1970-01-04" }
        },
        {
          // Quote is not present in the note: not grounded, must be dropped.
          id: "chat-ungrounded",
          note: "今天状态一般",
          aiQuote: "今天状态很好",
          aiLevel: 4,
          event: { occurredAt: new Date(4 * DAY), opportunityKey: "daily:1970-01-05" }
        },
        {
          // Undated opportunity key cannot provide a day.
          id: "chat-no-day",
          note: "看到书就很自然地开始阅读",
          aiQuote: "很自然地开始阅读",
          aiLevel: 3,
          event: { occurredAt: new Date(5 * DAY), opportunityKey: "weekly:1" }
        },
        {
          // Future event is not evidence yet.
          id: "chat-future",
          note: "看到电脑就自然而然打开了笔记",
          aiQuote: "自然而然打开了笔记",
          aiLevel: 4,
          event: { occurredAt: new Date(40 * DAY), opportunityKey: "daily:1970-02-10" }
        }
      ];
    }
    if (query.where.eventId === null) {
      return [
        {
          id: "self-standalone",
          initiationLevel: 3,
          revision: 2,
          observedAt: new Date(2 * DAY)
        }
      ];
    }
    return [
      {
        id: "self-linked",
        initiationLevel: 2,
        revision: 7,
        event: { id: "event-linked", revision: 4, occurredAt: new Date(1 * DAY) }
      }
    ];
  };
  const db: any = {
    habitReflection: { findMany: reflectionFindMany }
  };
  return db as PrismaClient;
}

test("only consented, grounded, completed chat statements become chat-coded observations", async () => {
  const sourced = await loadSourcedHabitObservations(fakeDb(), userId, habitId, 500, nowMs);

  assert.deepEqual(
    sourced.self_rating.map((row) => row.level),
    [2, 3]
  );
  assert.deepEqual(
    sourced.chat_coded.map((row) => row.level),
    [4]
  );
  assert.ok(!JSON.stringify(sourced).includes("自然而然打开了笔记"));
  assert.ok(!JSON.stringify(sourced).includes("weekly"));
});

test("source queries bound evidence by occurrence, and chat requires consent and grounding", async () => {
  const queries: any[] = [];
  const db: any = {
    habitReflection: {
      findMany: async (query: any) => {
        queries.push(query);
        return [];
      }
    }
  };
  await loadSourcedHabitObservations(db as PrismaClient, userId, habitId, 500, nowMs);
  const chat = queries.find((query) => query.where.aiStatus === "COMPLETED");
  const standalone = queries.find((query) => query.where.eventId === null);
  const linked = queries.find((query) => query.where.event?.is);
  const cutoff = { lte: new Date(nowMs) };
  assert.equal(chat.where.aiConsent, true);
  assert.equal(chat.where.aiPromptVersion, "conversation-intent-v1");
  assert.deepEqual(chat.where.event, { eligible: true, completed: true, occurredAt: cutoff });
  assert.deepEqual(linked.where.event.is.occurredAt, cutoff);
  assert.deepEqual(standalone.where.observedAt, { ...cutoff, not: null });
});

test("the evidence manifest includes linked event identity and revision", async () => {
  const snapshot = await readHabitObservationSnapshot(fakeDb(), userId, habitId, 500, nowMs);
  const linked = snapshot.evidence.find((row) => row.id === "self-linked");
  assert.ok(linked);
  assert.equal(linked.revision, 7);
  assert.equal(linked.eventId, "event-linked");
  assert.equal(linked.eventRevision, 4);
});
