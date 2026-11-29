export type ParameterEstimate = { mean: number; sd: number; count: number };

function validateEstimate(estimate: ParameterEstimate): void {
  if (
    !Number.isFinite(estimate.mean) ||
    !Number.isFinite(estimate.sd) ||
    estimate.sd <= 0 ||
    !Number.isInteger(estimate.count) ||
    estimate.count < 0
  ) {
    throw new RangeError("invalid parameter estimate");
  }
}

function combine(estimates: readonly ParameterEstimate[]): ParameterEstimate {
  if (estimates.length === 0) throw new RangeError("cannot combine empty estimates");
  for (const estimate of estimates) validateEstimate(estimate);
  const totalCount = estimates.reduce((sum, estimate) => sum + estimate.count, 0);
  if (totalCount === 0) return estimates[0]!;
  const precision = estimates.reduce(
    (sum, estimate) => sum + (estimate.count === 0 ? 0 : estimate.count / estimate.sd ** 2),
    0
  );
  const mean =
    estimates.reduce(
      (sum, estimate) =>
        sum + (estimate.count === 0 ? 0 : (estimate.count / estimate.sd ** 2) * estimate.mean),
      0
    ) / precision;
  const variance =
    estimates.reduce(
      (sum, estimate) =>
        sum +
        (estimate.count === 0
          ? 0
          : (estimate.count / estimate.sd ** 2) * (estimate.mean - mean) ** 2),
      0
    ) / precision;
  return { mean, sd: Math.sqrt(variance + 1 / precision), count: totalCount };
}

export function partialPool(
  globalPrior: { mean: number; sd: number },
  userEstimates: readonly ParameterEstimate[],
  subjectEstimate: ParameterEstimate | null
): { mean: number; sd: number; source: "global" | "user" | "subject" } {
  if (
    !Number.isFinite(globalPrior.mean) ||
    !Number.isFinite(globalPrior.sd) ||
    globalPrior.sd <= 0
  ) {
    throw new RangeError("invalid global prior");
  }
  const globalEstimate = { ...globalPrior, count: 1 };
  const user = userEstimates.length > 0 ? combine(userEstimates) : null;
  if (subjectEstimate === null) {
    const selected = user ?? globalEstimate;
    return { mean: selected.mean, sd: selected.sd, source: user ? "user" : "global" };
  }
  validateEstimate(subjectEstimate);
  if (subjectEstimate.count < 5) {
    const selected = user
      ? combine([user, subjectEstimate])
      : combine([globalEstimate, subjectEstimate]);
    return { mean: selected.mean, sd: selected.sd, source: user ? "user" : "global" };
  }
  const selected = user
    ? combine([user, subjectEstimate])
    : combine([globalEstimate, subjectEstimate]);
  return { mean: selected.mean, sd: selected.sd, source: "subject" };
}

export function checkIdentifiability(
  parameters: Readonly<Record<string, number>>,
  evidenceCount: number
): boolean {
  const values = Object.values(parameters);
  return (
    evidenceCount >= 10 &&
    values.length > 0 &&
    values.every((value) => Number.isFinite(value) && value > 0 && value < 1)
  );
}
