import assert from "node:assert/strict";
import test from "node:test";
import { initiationForecastHistory, type InitiationEvidence } from "@stepmark/core";
import { compareOnlineForecast } from "../src/server/research/online-comparison";
import { compareHabitInitiation } from "../src/server/research/habit-initiation-comparison";

const day = 86_400_000, start = Date.UTC(2026, 0, 1);
const diary: InitiationEvidence[] = Array.from({ length: 80 }, (_, i) => ({
  atMs: start + i * day, recordedAtMs: start + i * day + 1,
  level: 2, confidence: 1, source: "self_report"
}));
const now = start + 80 * day;

test("direct initiation uses the original anchors and ignores repetitions, AI labels and unavailable ratings", () => {
  const duplicate = { ...diary[50]! };
  const mixed = [...diary, duplicate, { ...duplicate, level: 4 as const, source: "chat_coded" as const },
    { ...duplicate, level: 4 as const, recordedAtMs: now + day }];
  assert.deepEqual(compareHabitInitiation(mixed, now), compareHabitInitiation(diary, now));
  const history = initiationForecastHistory(mixed, now);
  assert.equal(history.series.length, 80);
  assert.equal(history.series[50]?.value, 35);
  assert.equal(compareHabitInitiation(mixed, now)?.combinedMae, 0);
  assert.equal(compareHabitInitiation(mixed, now)?.next, null);
});

test("backfills cannot supply unseen history and old evidence is not a current prediction", () => {
  assert.equal(compareHabitInitiation(diary.map(row => ({ ...row, recordedAtMs: now })), now), null);
  assert.equal(compareHabitInitiation(diary.map(row => ({ ...row, source: "chat_coded" })), now), null);
  assert.equal(compareHabitInitiation(diary, now + 60 * day), null);
  assert.equal(compareHabitInitiation(diary.slice(-23), now), null);
});

test("only a consistent win over every baseline can return a numeric next forecast, including zero", () => {
  // Construct errors directly to exercise the admission rule, not a performance claim.
  const forecast = { last: 55, median: 45, standard: 51, slow: 52, fast: 53, combined: 50 };
  const rows = Array.from({ length: 8 }, () => ({ value: 50, forecast, currentModel: 48 }));
  assert.equal(compareOnlineForecast(rows, { ...forecast, combined: 0 })?.next, 0);
  assert.equal(compareOnlineForecast(rows.slice(1), forecast), null);
  assert.equal(compareOnlineForecast(rows, forecast, { alternative: Array(8).fill(0) })?.next, null);
  assert.equal(compareOnlineForecast(rows.map((row, i) => i < 4 ? row :
    { ...row, forecast: { ...forecast, fast: 50 } }), forecast)?.next, null);
});
