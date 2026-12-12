import { trainingPrefix70 } from "../src/training-prefix.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  evaluateStateSpaceForecast,
  filterOrdinalStateSpaceHoldout,
  selectStateSpaceQ,
  simulateOrdinalStateSpace
} from "../src/research-ordinal-state-space.ts";

function argument(name, fallback = null) {
  const prefix = `--${name}=`;
  return (
    process.argv
      .slice(2)
      .find((value) => value.startsWith(prefix))
      ?.slice(prefix.length) ?? fallback
  );
}

const persons = Number(argument("persons", "100"));
const days = Number(argument("days", "60"));
const seed = Number(argument("seed", "42"));
const output = argument("output", "docs/validation/evidence/state-space-benchmark.json");
if (
  !Number.isInteger(persons) ||
  persons < 5 ||
  persons > 1000 ||
  !Number.isInteger(days) ||
  days < 10 ||
  days > 1000 ||
  !Number.isSafeInteger(seed)
) {
  throw new Error("invalid state-space benchmark arguments");
}
const parameters = { q: 0.05, discrimination: 1.2, thresholds: [-1.5, -0.5, 0.5, 1.5] };
const rows = simulateOrdinalStateSpace({ persons, days, seed, ...parameters });
const calibrationPersonCount = trainingPrefix70(persons);
const calibrationRows = rows.filter(
  (row) => Number(row.personId.slice(1)) < calibrationPersonCount
);
const evaluationRows = rows.filter(
  (row) => Number(row.personId.slice(1)) >= calibrationPersonCount
);
const selected = selectStateSpaceQ(calibrationRows, [0.01, 0.05, 0.2]);
const selectedParameters = { ...parameters, q: selected.q };
const splitDay = trainingPrefix70(days);
const trainRows = evaluationRows.filter((row) => row.atMs < splitDay * 86_400_000);
const testRows = evaluationRows.filter((row) => row.atMs >= splitDay * 86_400_000);
const filtered = filterOrdinalStateSpaceHoldout(trainRows, testRows, selectedParameters);
const metrics = evaluateStateSpaceForecast(filtered);
const report = {
  synthetic: true,
  seed,
  persons,
  calibrationPersonCount,
  evaluationPersonCount: persons - calibrationPersonCount,
  days,
  splitDay,
  trainRowCount: trainRows.length,
  testRowCount: testRows.length,
  rowCount: rows.length,
  parameters: selectedParameters,
  calibrationMetrics: selected.metrics,
  metrics,
  limitations: [
    "Synthetic ordinal state-space benchmark only; not real StepMark user validation.",
    "Candidate is not promoted unless it beats simple baselines on independent holdout data.",
    "No causal, clinical or population-norm interpretation."
  ]
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, output, synthetic: true, metrics }, null, 2));
