import test from "node:test";
import assert from "node:assert/strict";
import { forecastHabitNextDay } from "../src/habit-state-space.js";

const DAY = 86_400_000;
const parameters = {
  alpha: 0.1,
  beta: 0.08,
  rho: 0.12,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5] as const
};

function observations(days: number) {
  return Array.from({ length: days }, (_, index) => ({
    atMs: (index + 1) * DAY,
    level: (index % 5) as 0 | 1 | 2 | 3 | 4,
    transition: "none" as const
  }));
}

test("forward forecast targets the next UTC day and returns a proper distribution", () => {
  const rows = observations(20);
  const forecast = forecastHabitNextDay(rows, parameters, 20 * DAY + 1);
  assert.ok(forecast);
  assert.equal(forecast.targetAtMs, 21 * DAY);
  assert.equal(forecast.distribution.length, 5);
  assert.ok(forecast.distribution.every((p) => Number.isFinite(p) && p >= 0));
  const total = forecast.distribution.reduce((sum, p) => sum + p, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
  const mean = forecast.distribution.reduce((sum, p, level) => sum + p * level, 0);
  assert.ok(Math.abs(mean - forecast.expectedLevel) < 1e-12);
  assert.ok(forecast.expectedLevel >= 0 && forecast.expectedLevel <= 4);
});

test("observations after the forecast time never influence the forecast", () => {
  const rows = observations(20);
  const cutoff = 20 * DAY + 1;
  const future = [...rows, { atMs: 21 * DAY, level: 0 as const, transition: "none" as const }];
  const base = forecastHabitNextDay(rows, parameters, cutoff);
  const withFuture = forecastHabitNextDay(future, parameters, cutoff);
  assert.deepEqual(withFuture, base);
});

test("an old-only history still targets the day after actual issuance", () => {
  const issuedAtMs = 10 * DAY + 1000;
  const forecast = forecastHabitNextDay(observations(1), parameters, issuedAtMs);
  assert.ok(forecast);
  assert.equal(forecast.targetAtMs, 11 * DAY);
  assert.ok(issuedAtMs < forecast.targetAtMs);
});

test("an empty history cannot produce a forward forecast", () => {
  assert.equal(forecastHabitNextDay([], parameters, DAY), null);
});

test("duplicate or conflicting equal-time reports follow the same rule as fitting", () => {
  const history = observations(3);
  const rating = { atMs: 4 * DAY, level: 4 as const, transition: "none" as const };
  const conflict = { ...rating, level: 0 as const };
  const forecast = (rows: typeof history) => forecastHabitNextDay(rows, parameters, 5 * DAY);
  assert.deepEqual(forecast([...history, rating, rating]), forecast([...history, rating]));
  assert.deepEqual(forecast([...history, rating, conflict]), forecast(history));
  assert.deepEqual(forecast([...history, conflict, rating]), forecast(history));
  assert.equal(forecast([rating, conflict]), null);
});

test("invalid parameters or non-finite timestamps are rejected", () => {
  assert.throws(
    () => forecastHabitNextDay(observations(3), { ...parameters, q: -1 }, 4 * DAY),
    RangeError
  );
  assert.throws(() => forecastHabitNextDay(observations(3), parameters, Number.NaN), RangeError);
});
