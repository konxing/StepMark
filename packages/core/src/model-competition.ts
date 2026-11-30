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
    | "insufficient_days"
    | "invalid_probabilities"
    | "window_mismatch"
    | "incumbent_missing";
  windowDays: number;
  perModel: { id: string; logLoss: number }[];
  weights: { id: string; weight: number }[] | null;
  mixedLogLoss: number | null;
  incumbentLogLoss: number | null;
  improvesIncumbent: boolean;
  method: "fixed_weight_grid";
};

const LEVELS = 5;
const DEFAULT_MIN_DAYS = 8;

function normalized(row: CompetitionPrediction): number[] | null {
  if (
    row.probabilities.length !== LEVELS ||
    !Number.isInteger(row.actual) ||
    row.actual < 0 ||
    row.actual >= LEVELS
  ) {
    return null;
  }
  const values = row.probabilities.map((value) => Number(value));
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0 || values.some((value) => !Number.isFinite(value) || value < 0)) return null;
  return values.map((value) => value / total);
}

function sameWindow(left: CompetitionCandidate, right: CompetitionCandidate): boolean {
  if (left.predictions.length !== right.predictions.length) return false;
  return left.predictions.every(
    (row, index) =>
      row.atMs === right.predictions[index]!.atMs && row.actual === right.predictions[index]!.actual
  );
}

function mixtureLoss(rows: CompetitionPrediction[][], weights: number[]): number | null {
  const days = rows[0]!.length;
  let total = 0;
  for (let day = 0; day < days; day++) {
    const actual = rows[0]![day]!.actual;
    let probability = 0;
    for (let model = 0; model < rows.length; model++) {
      const normalizedRow = normalized(rows[model]![day]!)!;
      probability += weights[model]! * normalizedRow[actual]!;
    }
    if (!Number.isFinite(probability) || probability <= 0) return null;
    total += -Math.log(probability);
  }
  return total / days;
}

/**
 * Fixed-weight model competition on a shared, already-realized window. Only
 * candidates that predict the same target days on the same scale are fused;
 * weights come from a small deterministic grid (one-hot plus equal mix), and a
 * mixture is only an improvement when it beats the incumbent on that window.
 * Learned weights and experiments belong to a later phase.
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
    method: "fixed_weight_grid"
  };
  if (candidates.length === 0) {
    return { ...base, reason: "insufficient_candidates" };
  }
  const days = candidates[0]!.predictions.length;
  base.windowDays = days;
  for (const candidate of candidates) {
    if (candidate.predictions.length < minDays) {
      return { ...base, reason: "insufficient_days" };
    }
    if (candidate.predictions.length !== days) {
      return { ...base, reason: "window_mismatch" };
    }
    for (const row of candidate.predictions) {
      if (!normalized(row)) return { ...base, reason: "invalid_probabilities" };
    }
  }
  for (let index = 1; index < candidates.length; index++) {
    if (!sameWindow(candidates[0]!, candidates[index]!)) {
      return { ...base, reason: "window_mismatch" };
    }
  }
  if (!candidates.some((candidate) => candidate.id === input.incumbentId)) {
    return { ...base, reason: "incumbent_missing" };
  }
  if (candidates.length < 2) {
    return { ...base, reason: "insufficient_candidates" };
  }

  const rows = candidates.map((candidate) => candidate.predictions.map((row) => normalized(row)!));
  const actuals = candidates[0]!.predictions.map((row) => row.actual);
  const withActuals = rows.map((probs) =>
    probs.map((probabilities, day) => ({
      atMs: candidates[0]!.predictions[day]!.atMs,
      actual: actuals[day]!,
      probabilities
    }))
  );
  const perModel = candidates.map((candidate, index) => ({
    id: candidate.id,
    logLoss: mixtureLoss(withActuals.slice(index, index + 1), [1])!
  }));
  const incumbentLogLoss = perModel.find((row) => row.id === input.incumbentId)!.logLoss;

  const grids: { weights: number[] }[] = candidates.map((_, index) => ({
    weights: candidates.map((__, position) => (position === index ? 1 : 0))
  }));
  const equal = candidates.map(() => 1 / candidates.length);
  grids.push({ weights: equal });

  let best: { weights: number[]; loss: number } | null = null;
  for (const grid of grids) {
    const loss = mixtureLoss(withActuals, grid.weights);
    if (loss === null) continue;
    if (!best || loss < best.loss) best = { weights: grid.weights, loss };
  }
  if (!best) return { ...base, perModel, incumbentLogLoss, reason: "invalid_probabilities" };

  return {
    ...base,
    usable: true,
    reason: "usable",
    perModel,
    weights: candidates.map((candidate, index) => ({
      id: candidate.id,
      weight: best.weights[index]!
    })),
    mixedLogLoss: best.loss,
    incumbentLogLoss,
    improvesIncumbent: best.loss < incumbentLogLoss - margin
  };
}
