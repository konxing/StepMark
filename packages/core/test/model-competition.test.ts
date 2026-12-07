import test from "node:test";
import assert from "node:assert/strict";
import { comparePredictionCandidates, type CompetitionCandidate } from "../src/model-competition";

const DAY = 86_400_000;

function candidate(
  id: string,
  probabilities: number[][],
  actuals: number[] = [3, 3, 3, 3, 3, 3, 3, 3]
): CompetitionCandidate {
  return {
    id,
    predictions: actuals.map((actual, index) => ({
      atMs: (index + 1) * DAY,
      actual,
      probabilities: probabilities[index] ?? [0, 0, 0.2, 0.6, 0.2]
    }))
  };
}

const confident: number[][] = Array.from({ length: 8 }, () => [0, 0, 0.1, 0.8, 0.1]);
const diffuse: number[][] = Array.from({ length: 8 }, () => [0.05, 0.15, 0.4, 0.3, 0.1]);

test("fixed-weight competition picks the better single candidate on the shared window", () => {
  const result = comparePredictionCandidates(
    [candidate("habit-state-space-v1", confident), candidate("last-value", diffuse)],
    { incumbentId: "last-value" }
  );
  assert.equal(result.usable, true);
  assert.equal(result.windowDays, 8);
  assert.equal(result.windowRole, "selection");
  const weights = new Map(result.weights!.map((row) => [row.id, row.weight]));
  assert.equal(weights.get("habit-state-space-v1"), 1);
  assert.equal(weights.get("last-value"), 0);
  assert.equal(result.improvesIncumbent, true);
  assert.ok(result.mixedLogLoss! < result.incumbentLogLoss!);
});

test("a candidate that does not beat the incumbent is not declared an improvement", () => {
  const result = comparePredictionCandidates(
    [candidate("habit-state-space-v1", diffuse), candidate("last-value", confident)],
    { incumbentId: "last-value" }
  );
  assert.equal(result.usable, true);
  assert.equal(result.improvesIncumbent, false);
  assert.equal(result.weights!.find((row) => row.id === "last-value")?.weight, 1);
});

test("different target windows or scales are refused instead of mixed", () => {
  const shifted = candidate("shifted", confident);
  shifted.predictions[0] = { ...shifted.predictions[0]!, atMs: 2 * DAY };
  const result = comparePredictionCandidates(
    [candidate("habit-state-space-v1", confident), shifted],
    { incumbentId: "habit-state-space-v1" }
  );
  assert.equal(result.usable, false);
  assert.equal(result.reason, "window_mismatch");
});

test("invalid probabilities and short histories are not fused", () => {
  const broken = candidate("broken", [[0, 0, 0, 0, 0], ...confident.slice(1)]);
  const invalid = comparePredictionCandidates(
    [candidate("habit-state-space-v1", confident), broken],
    { incumbentId: "habit-state-space-v1" }
  );
  assert.equal(invalid.usable, false);
  assert.equal(invalid.reason, "invalid_probabilities");

  const short = comparePredictionCandidates(
    [candidate("habit-state-space-v1", confident.slice(0, 7), [3, 3, 3, 3, 3, 3, 3])],
    { incumbentId: "habit-state-space-v1" }
  );
  assert.equal(short.usable, false);
  assert.equal(short.reason, "insufficient_days");
});

test("the incumbent must be one of the candidates", () => {
  const result = comparePredictionCandidates([candidate("a", confident)], {
    incumbentId: "missing"
  });
  assert.equal(result.usable, false);
  assert.equal(result.reason, "incumbent_missing");
});

test("repeated dates cannot dominate selection and zero probability incurs a finite loss", () => {
  const incumbent = candidate("incumbent", confident);
  const challenger = candidate("challenger", diffuse);
  challenger.predictions[0] = {
    ...challenger.predictions[0]!,
    probabilities: [0, 0, 0.5, 0, 0.5]
  };
  for (let hour = 1; hour <= 20; hour++) {
    const atMs = DAY + hour * 3_600_000;
    incumbent.predictions.push({ atMs, actual: 3, probabilities: diffuse[0]! });
    challenger.predictions.push({ atMs, actual: 3, probabilities: confident[0]! });
  }

  const result = comparePredictionCandidates([incumbent, challenger], {
    incumbentId: incumbent.id
  });
  assert.equal(result.windowDays, 8);
  assert.equal(result.weights?.find((row) => row.id === incumbent.id)?.weight, 1);
  const expectedChallengerLoss =
    ((-Math.log(Number.EPSILON) + 20 * -Math.log(0.8)) / 21 + 7 * -Math.log(0.3)) / 8;
  assert.ok(Math.abs(result.perModel[1]!.logLoss - expectedChallengerLoss) < 1e-12);

  const onlyFirstDay = (model: CompetitionCandidate) => ({
    ...model,
    predictions: model.predictions.filter((row) => row.atMs < 2 * DAY)
  });
  const short = comparePredictionCandidates([onlyFirstDay(incumbent), onlyFirstDay(challenger)], {
    incumbentId: incumbent.id
  });
  assert.equal(short.windowDays, 1);
  assert.equal(short.reason, "insufficient_days");
});
