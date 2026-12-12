import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveHistoricalSourcedObservations,
  deriveSourcedObservations,
  pairedSourceConflict
} from "../src/server/quant-habit-observation-source";

const DAY = 86_400_000;

test("conflicting latest chat levels leave a gap across live and historical streams, independent of IDs", () => {
  const entry = (id: string, atMs: number, level: number) =>
    ({ id, atMs, level, availableAtMs: atMs + 1, source: "chat_coded" as const });
  for (const [left, right] of [[0, 4], [4, 0]] as const) {
    const rows = [entry("initial", DAY, 3), entry("old", 2 * DAY, 1),
      entry("a", 2 * DAY + 100, left), entry("z", 2 * DAY + 100, right),
      entry("dup", 2 * DAY + 100, right), entry("new", 3 * DAY, 4)];
    const live = deriveSourcedObservations(rows).chat_coded;
    assert.deepEqual(live.map(row => row.level), [3, 4]);
    assert.deepEqual(deriveHistoricalSourcedObservations(rows, 4 * DAY).chat_coded, live);
    assert.deepEqual(deriveSourcedObservations([...rows].reverse()).chat_coded, live);
    assert.deepEqual(deriveSourcedObservations([...rows, entry("clarified", 2 * DAY + 200, 2)])
      .chat_coded.map(row => row.level), [3, 2, 4]);
  }
});

test("historical chat conflicts respect the next prediction boundary and invalid future rows are excluded", () => {
  const rows = [
    { id: "early", atMs: DAY, availableAtMs: DAY + 1, level: 1, source: "chat_coded" as const },
    { id: "late", atMs: DAY, availableAtMs: 2 * DAY, level: 4, source: "chat_coded" as const },
    { id: "next", atMs: 2 * DAY, availableAtMs: 2 * DAY + 1, level: 3, source: "chat_coded" as const },
    { id: "bad", atMs: 5 * DAY, availableAtMs: 2 * DAY, level: 0, source: "chat_coded" as const }
  ];
  assert.deepEqual(deriveHistoricalSourcedObservations(rows, 3 * DAY).chat_coded.map(row => row.level), [1, 3]);
});

test("same-day cross-source disagreement is measured on comparable pairs only", () => {
  const derived = deriveSourcedObservations([
    { id: "s1", atMs: 1 * DAY, level: 4, source: "self_rating" },
    { id: "s2", atMs: 2 * DAY, level: 3, source: "self_rating" },
    { id: "s3", atMs: 3 * DAY, level: 2, source: "self_rating" },
    { id: "c1", atMs: 1 * DAY + 3_600_000, level: 2, source: "chat_coded" },
    { id: "c2", atMs: 2 * DAY + 3_600_000, level: 3, source: "chat_coded" },
    { id: "c4", atMs: 4 * DAY, level: 1, source: "chat_coded" }
  ]);
  const conflict = pairedSourceConflict(derived.self_rating, derived.chat_coded);
  assert.equal(conflict.pairs, 2);
  assert.equal(conflict.conflicts, 1);
  assert.equal(conflict.ratio, 0.5);

  const none = pairedSourceConflict(derived.self_rating, []);
  assert.equal(none.pairs, 0);
  assert.equal(none.ratio, 0);
});

test("self ratings and chat-coded statements stay separate observation series", () => {
  const derived = deriveSourcedObservations([
    { id: "a", atMs: 1 * DAY, level: 4, source: "self_rating" },
    { id: "b", atMs: 2 * DAY, level: 3, source: "self_rating" },
    { id: "c", atMs: 3 * DAY, level: 2, source: "chat_coded" },
    // A later same-day chat statement replaces the earlier one for that UTC day.
    { id: "d", atMs: 3 * DAY + 6 * 3_600_000, level: 1, source: "chat_coded" }
  ]);

  assert.deepEqual(
    derived.self_rating.map((row) => [row.atMs / DAY, row.level, row.transition]),
    [
      [1, 4, "none"],
      [2, 3, "none"]
    ]
  );
  assert.equal(derived.chat_coded.length, 1);
  assert.equal(derived.chat_coded[0]!.level, 1);
  // Chat levels never leak into the self-rating series.
  assert.ok(derived.self_rating.every((row) => row.level !== 1));
});

test("transitions derive within one source only and invalid rows are dropped", () => {
  const derived = deriveSourcedObservations([
    { id: "a", atMs: 1 * DAY, level: 2, source: "self_rating" },
    { id: "b", atMs: 2 * DAY, level: 4, source: "chat_coded" },
    { id: "c", atMs: 2 * DAY, level: 4, source: "self_rating" },
    { id: "d", atMs: 3 * DAY, level: 3, source: "chat_coded" },
    { id: "e", atMs: null, level: 3, source: "chat_coded" },
    { id: "f", atMs: 4 * DAY, level: 9, source: "self_rating" }
  ]);

  assert.deepEqual(
    derived.self_rating.map((row) => row.level),
    [2, 4]
  );
  // Chat transitions are computed from chat rows only: 4 then 3 is a one-step drop.
  assert.deepEqual(
    derived.chat_coded.map((row) => [row.level, row.transition]),
    [
      [4, "none"],
      [3, "none"]
    ]
  );
});
