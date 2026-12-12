import { dailyMeans, VALIDATION_DAY_MS } from "./model-validation";
import { logLossForProbability } from "./ordinal";

export type CompetitionPrediction = {
  atMs: number;
  actual: number;
  probabilities: number[];
};
export type CompetitionCandidate = {
  id: string;
  predictions: CompetitionPrediction[];
};
export type CompetitionInput = {
  incumbentId: string;
  minDays?: number;
  /** The mixture must beat the incumbent by this much (nats) to count. */
  margin?: number;
};

export type CompetitionResult = {
  usable: boolean;
  reason:
    | "usable"
    | "insufficient_candidates"
    | "invalid_candidate_id"
    | "invalid_selection_options"
    | "insufficient_days"
    | "invalid_probabilities"
    | "window_mismatch"
    | "incumbent_missing";
  windowDays: number;
  perModel: { id: string; logLoss: number }[];
  weights: { id: string; weight: number }[] | null;
  mixedLogLoss: number | null;
  incumbentLogLoss: number | null;
  /** Compares weights on their selection window only. */
  improvesIncumbent: boolean;
  method: "fixed_weight_grid";
  windowRole: "selection";
};

const LEVELS = 5;
const DEFAULT_MIN_DAYS = 8;

function realizedProbability(row: CompetitionPrediction): number | null {
  if (
    !Number.isFinite(row.atMs) ||
    row.probabilities.length !== LEVELS ||
    !Number.isInteger(row.actual) ||
    row.actual < 0 ||
    row.actual >= LEVELS ||
    Array.from(row.probabilities).some((value) => !Number.isFinite(value) || value < 0 || value > 1)
  )
    return null;
  const total = row.probabilities.reduce((sum, value) => sum + value, 0);
  // Match the ordinal validator. Normalizing arbitrary positive mass could
  // otherwise turn a malformed forecast such as [0,0,0,0.01,0] into certainty.
  return Math.abs(total - 1) <= 1e-6 ? row.probabilities[row.actual]! / total : null;
}

function sameWindow(left: CompetitionCandidate, right: CompetitionCandidate): boolean {
  if (left.predictions.length !== right.predictions.length) return false;
  return left.predictions.every(
    (row, index) =>
      row.atMs === right.predictions[index]!.atMs && row.actual === right.predictions[index]!.actual
  );
}

function averageLoss(targets: CompetitionPrediction[], probabilities: number[]): number {
  const byDay = dailyMeans(targets, probabilities.map(logLossForProbability));
  return byDay.reduce((sum, loss) => sum + loss, 0) / byDay.length;
}

/**
 * Fixed-weight model competition on a shared, already-realized window.
 * The grid consists of each single model and the equal mixture. Frozen weights
 * need a later independent window before any claim of predictive improvement.
 */
export function comparePredictionCandidates(
  candidates: CompetitionCandidate[],
  input: CompetitionInput
): CompetitionResult {
  const minDays = Math.max(2, input.minDays ?? DEFAULT_MIN_DAYS);
  const margin = Math.max(0, input.margin ?? 0);
  const base: CompetitionResult = {
    usable: false,
    reason: "usable",
    windowDays: 0,
    perModel: [],
    weights: null,
    mixedLogLoss: null,
    incumbentLogLoss: null,
    improvesIncumbent: false,
    method: "fixed_weight_grid",
    windowRole: "selection"
  };
  const first = candidates[0];
  if (!first) return { ...base, reason: "insufficient_candidates" };
  if (!Number.isSafeInteger(minDays) || !Number.isFinite(margin)) {
    return { ...base, reason: "invalid_selection_options" };
  }
  const ids = new Set(candidates.map((candidate) => candidate.id));
  if (ids.size !== candidates.length || ids.has(""))
    return { ...base, reason: "invalid_candidate_id" };
  if (
    new Set(first.predictions.map((row) => row.atMs)).size !== first.predictions.length ||
    candidates.slice(1).some((candidate) => !sameWindow(first, candidate))
  ) {
    return { ...base, reason: "window_mismatch" };
  }

  const probabilities: number[][] = [];
  for (const candidate of candidates) {
    const realized: number[] = [];
    for (const row of candidate.predictions) {
      const value = realizedProbability(row);
      if (value === null) return { ...base, reason: "invalid_probabilities" };
      realized.push(value);
    }
    probabilities.push(realized);
  }
  base.windowDays = new Set(
    first.predictions.map((row) => Math.floor(row.atMs / VALIDATION_DAY_MS))
  ).size;
  if (base.windowDays < minDays) return { ...base, reason: "insufficient_days" };
  const incumbent = candidates.findIndex((candidate) => candidate.id === input.incumbentId);
  if (incumbent < 0) return { ...base, reason: "incumbent_missing" };
  if (candidates.length < 2) return { ...base, reason: "insufficient_candidates" };

  const perModel = candidates.map((candidate, index) => ({
    id: candidate.id,
    logLoss: averageLoss(first.predictions, probabilities[index]!)
  }));
  const incumbentLogLoss = perModel[incumbent]!.logLoss;
  let best = incumbent;
  for (const [index, model] of perModel.entries()) {
    if (model.logLoss < perModel[best]!.logLoss) best = index;
  }
  // The incremental mean preserves a tie exactly for identical forecasts.
  // Summing three 0.2s then dividing by 3 rounds up and falsely improves loss.
  const equalProbability = first.predictions.map((_, index) =>
    probabilities.reduce((mean, rows, i) => mean + (rows[index]! - mean) / (i + 1), 0)
  );
  const equalLoss = averageLoss(first.predictions, equalProbability);
  const useEqual = equalLoss < perModel[best]!.logLoss;
  const bestLoss = useEqual ? equalLoss : perModel[best]!.logLoss;

  return {
    ...base,
    usable: true,
    reason: "usable",
    perModel,
    weights: candidates.map((candidate, index) => ({
      id: candidate.id,
      weight: useEqual ? 1 / candidates.length : index === best ? 1 : 0
    })),
    mixedLogLoss: bestLoss,
    incumbentLogLoss,
    improvesIncumbent: bestLoss < incumbentLogLoss - margin
  };
}
