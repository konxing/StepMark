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

export type EvidenceWeightClass = "conservative" | "balanced" | "personal";
export type ShrinkageLayer = "global" | "user" | "subject";
export type LayerPrior = {
  mean: number;
  sd: number;
  weights: Record<ShrinkageLayer, number>;
  source: ShrinkageLayer;
};

const SUBJECT_K: Record<EvidenceWeightClass, number> = {
  conservative: 20,
  balanced: 8,
  personal: 3
};
const USER_K = 12;

/**
 * Precision-weighted three-level prior: registry prior, the user's other habits,
 * and this habit's own evidence. Subject influence grows monotonically with
 * evidence; a user with little data stays close to the verified global prior.
 */
export function resolveShrinkagePrior(input: {
  globalPrior: { mean: number; sd: number };
  userEstimates: readonly ParameterEstimate[];
  subjectEstimate: ParameterEstimate | null;
  evidenceWeight?: EvidenceWeightClass;
}): LayerPrior {
  const { globalPrior, userEstimates, subjectEstimate } = input;
  if (
    !Number.isFinite(globalPrior.mean) ||
    !Number.isFinite(globalPrior.sd) ||
    globalPrior.sd <= 0
  ) {
    throw new RangeError("invalid global prior");
  }
  for (const estimate of userEstimates) validateEstimate(estimate);
  if (subjectEstimate) validateEstimate(subjectEstimate);
  const weightClass = input.evidenceWeight ?? "balanced";
  const k = SUBJECT_K[weightClass] ?? SUBJECT_K.balanced;

  const user = userEstimates.length ? combine(userEstimates) : null;
  const rawUser = user ? Math.min(1, user.count / (user.count + USER_K)) : 0;
  const rawSubject = subjectEstimate
    ? Math.min(1, subjectEstimate.count / (subjectEstimate.count + k))
    : 0;
  // Allocate the non-global share by relative evidence; the global prior keeps
  // at least 20% as a conservative policy floor, not an estimated empirical law.
  const personalShare = Math.min(0.8, rawUser + rawSubject);
  const scale = rawUser + rawSubject > 0 ? personalShare / (rawUser + rawSubject) : 0;
  const userWeight = rawUser * scale;
  const subjectWeight = rawSubject * scale;
  const globalWeight = 1 - userWeight - subjectWeight;

  const components: { mean: number; sd: number; weight: number; source: ShrinkageLayer }[] = [
    { ...globalPrior, weight: globalWeight, source: "global" }
  ];
  if (user && userWeight > 0) components.push({ ...user, weight: userWeight, source: "user" });
  if (subjectEstimate && subjectWeight > 0)
    components.push({ ...subjectEstimate, weight: subjectWeight, source: "subject" });

  const precision = components.reduce((sum, part) => sum + part.weight / part.sd ** 2, 0);
  const mean =
    components.reduce((sum, part) => sum + (part.weight / part.sd ** 2) * part.mean, 0) / precision;
  const variance =
    components.reduce(
      (sum, part) => sum + (part.weight / part.sd ** 2) * (part.mean - mean) ** 2,
      0
    ) / precision;
  const weights = {
    global: globalWeight,
    user: userWeight,
    subject: subjectWeight
  } as Record<ShrinkageLayer, number>;
  const layers: ShrinkageLayer[] = ["global", "user", "subject"];
  const source = layers.reduce(
    (best, layer) => (weights[layer] > weights[best] ? layer : best),
    "global" as ShrinkageLayer
  );
  return { mean, sd: Math.sqrt(variance + 1 / precision), weights, source };
}
