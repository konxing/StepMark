import test from "node:test";
import assert from "node:assert/strict";
import { readComBHypotheses, writeComBHypotheses } from "../src/server/habit-com-b";

const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";

function fakeDb(owned = true) {
  const writes: any[] = [];
  const rows: any[] = [];
  const db: any = {
    habit: { findFirst: async () => (owned ? { id: habitId } : null) },
    habitComBHypothesis: {
      createMany: async ({ data }: any) => {
        writes.push(...data);
        rows.push(...data);
        return { count: data.length };
      },
      findMany: async () => rows
    }
  };
  return { db, writes };
}

test("sourced hypotheses persist for the owner with unknown kept as unknown", async () => {
  const { db, writes } = fakeDb();
  const result = await writeComBHypotheses(db, {
    userId,
    habitId,
    hypotheses: [
      {
        dimension: "opportunity",
        state: "hinders",
        source: "chat_coded",
        quote: "加班到十点"
      },
      { dimension: "opportunity", state: "unknown", source: "chat_coded" }
    ]
  });
  assert.ok(result);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].userId, userId);
  assert.equal(writes[0].habitId, habitId);
  assert.equal(writes[0].quote, "加班到十点");
  assert.equal(result.features.features.opportunity.value, 0);
  assert.equal(result.features.features.opportunity.hasUnknown, true);
  assert.equal(result.features.features.capability.observed, false);
});

test("another user's habit cannot receive or expose hypotheses", async () => {
  const { db } = fakeDb(false);
  assert.equal(
    await writeComBHypotheses(db, {
      userId,
      habitId,
      hypotheses: [{ dimension: "capability", state: "supports", source: "self_report" }]
    }),
    null
  );
  assert.equal(await readComBHypotheses(db, { userId, habitId }), null);
});

test("reads derive features from stored rows without inventing labels", async () => {
  const { db } = fakeDb();
  await writeComBHypotheses(db, {
    userId,
    habitId,
    hypotheses: [
      { dimension: "automaticity", state: "supports", source: "chat_coded" },
      { dimension: "automaticity", state: "hinders", source: "self_report" }
    ]
  });
  const read = await readComBHypotheses(db, { userId, habitId });
  assert.ok(read);
  assert.equal(read.hypotheses.length, 2);
  assert.equal(read.features.features.automaticity.value, null);
  assert.equal(read.features.features.automaticity.conflict, true);
});
