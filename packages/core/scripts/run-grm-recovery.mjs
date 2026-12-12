import { trainingPrefix70 } from "../src/training-prefix.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fitGrmGrid, simulateGrm, summarizeRecovery } from "../src/research-grm.ts";
import { gradedResponseProbability } from "../src/ordinal.ts";
import { evaluateOrdinalForecast } from "../src/model-validation.ts";

function argument(name, fallback = null) {
  const prefix = `--${name}=`;
  return (
    process.argv
      .slice(2)
      .find((value) => value.startsWith(prefix))
      ?.slice(prefix.length) ?? fallback
  );
}

const persons = Number(argument("persons", "200"));
const itemCount = Number(argument("items", "6"));
const seed = Number(argument("seed", "42"));
const output = argument("output", "docs/validation/evidence/grm-recovery.json");
if (
  !Number.isInteger(persons) ||
  persons < 20 ||
  persons > 5000 ||
  !Number.isInteger(itemCount) ||
  itemCount < 1 ||
  itemCount > 50 ||
  !Number.isSafeInteger(seed)
) {
  throw new Error("invalid GRM benchmark arguments");
}
const trueItems = Array.from({ length: itemCount }, (_, index) => ({
  discrimination: 0.8 + (index % 4) * 0.3,
  thresholds: [-1.8 + (index % 3) * 0.2, -0.6, 0.6, 1.6 - (index % 2) * 0.2]
}));
const abilities = Array.from({ length: persons }, (_, index) => -2.5 + (5 * index) / (persons - 1));
const responses = simulateGrm(trueItems, abilities, seed);
const fitPersonCount = trainingPrefix70(persons);
const trainResponses = responses.filter((row) => row.personIndex < fitPersonCount);
const testResponses = responses.filter((row) => row.personIndex >= fitPersonCount);
const fit = fitGrmGrid(trainResponses, itemCount, {
  maxIterations: 120,
  discriminationGrid: [0.5, 0.8, 1.1, 1.4, 1.7, 2],
  thresholdGrid: [-2, -1.8, -1.5, -1, -0.6, -0.2, 0, 0.6, 1, 1.4, 1.6, 1.8, 2]
});
const holdout = evaluateOrdinalForecast(
  testResponses.map((row) => {
    const item = fit.items[row.itemIndex];
    return {
      actual: row.level,
      probabilities: [0, 1, 2, 3, 4].map((level) =>
        gradedResponseProbability(level, row.ability, item.discrimination, item.thresholds)
      )
    };
  })
);
const report = {
  synthetic: true,
  seed,
  persons,
  fitPersonCount,
  holdoutPersonCount: persons - fitPersonCount,
  itemCount,
  responseCount: responses.length,
  trainResponseCount: trainResponses.length,
  holdoutResponseCount: testResponses.length,
  converged: fit.converged,
  iterations: fit.iterations,
  recovery: summarizeRecovery(trueItems, fit.items),
  holdout,
  trueItems,
  fittedItems: fit.items,
  limitations: [
    "Synthetic parameter recovery only; not a validation of StepMark items or users.",
    "Grid fit is item-wise and does not estimate joint person ability uncertainty.",
    Math.abs(holdout.weightedKappa) < 0.1
      ? "Holdout weighted Kappa is near zero; parameter recovery and log loss do not establish useful individual category discrimination."
      : "Holdout weighted Kappa must be interpreted separately from parameter recovery and log loss.",
    "No population norms or clinical interpretation."
  ]
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(
  JSON.stringify({ ok: true, output, synthetic: true, recovery: report.recovery }, null, 2)
);
