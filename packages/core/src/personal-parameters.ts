/** sd is the uncertainty of the estimated parameter, already informed by count. */
export type ParameterEstimate = { mean: number; sd: number; count: number };

function validateEstimate(estimate: ParameterEstimate): void {
  if (
    !Number.isFinite(estimate.mean) ||
    !Number.isFinite(estimate.sd) ||
    estimate.sd <= 0 ||
    !Number.isSafeInteger(estimate.count) ||
    estimate.count < 0
  ) {
    throw new RangeError("invalid parameter estimate");
  }
}

function combine(estimates: readonly ParameterEstimate[]): ParameterEstimate {
  const observed = estimates.filter((estimate) => estimate.count > 0);
  if (observed.length === 0) return estimates[0]!;
  // Scale all precisions by the smallest SD squared before normalizing.
  // The largest term is then 1, even when directly squaring sd would overflow.
  const unit = observed.reduce((min, estimate) => Math.min(min, estimate.sd), Infinity);
  const precisionOf = (estimate: ParameterEstimate) => (unit / estimate.sd) ** 2;
  const precision = observed.reduce((sum, estimate) => sum + precisionOf(estimate), 0);
  const mean = observed.reduce(
    (sum, estimate) => sum + (precisionOf(estimate) / precision) * estimate.mean,
    0
  );
  let sd = unit / Math.sqrt(precision);
  for (const estimate of observed) {
    sd = Math.hypot(sd, Math.sqrt(precisionOf(estimate) / precision) * (estimate.mean - mean));
  }
  const result = { mean, sd, count: observed.reduce((sum, estimate) => sum + estimate.count, 0) };
  validateEstimate(result);
  return result;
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
const MIN_GLOBAL_SHARE = 0.2;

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
  const userK = weightClass === "balanced" ? USER_K : k;
  const rawUser = user ? user.count / (user.count + userK) : 0;
  const rawSubject = subjectEstimate
    ? Math.min(1, subjectEstimate.count / (subjectEstimate.count + k))
    : 0;
  // First allocate by evidence, before accounting for each layer's precision.
  const personalShare = Math.min(1 - MIN_GLOBAL_SHARE, rawUser + rawSubject);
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

  // Apply the 20% policy floor to the actual influence on the mean. Otherwise
  // precise personal estimates can all but erase a nominal 20% global share.
  const weights = { global: 0, user: 0, subject: 0 };
  const unit = Math.min(...components.map((part) => part.sd));
  for (const part of components) weights[part.source] = part.weight * (unit / part.sd) ** 2;
  const personal = weights.user + weights.subject;
  const total = weights.global + personal;
  const limited = weights.global / total < MIN_GLOBAL_SHARE;
  weights.global = limited ? MIN_GLOBAL_SHARE : weights.global / total;
  for (const key of ["user", "subject"] as const) {
    weights[key] = limited
      ? (1 - MIN_GLOBAL_SHARE) * (weights[key] / personal)
      : weights[key] / total;
  }
  const mean = components.reduce((sum, part) => sum + weights[part.source] * part.mean, 0);
  // Sum of within-layer variances under normalized precision shares is
  // unit² / total. Under the floor, normalize the personal part separately.
  let sd = limited
    ? Math.hypot(
        Math.sqrt(MIN_GLOBAL_SHARE) * globalPrior.sd,
        unit * Math.sqrt(((1 - MIN_GLOBAL_SHARE) * personalShare) / personal)
      )
    : unit / Math.sqrt(total);
  for (const part of components) {
    sd = Math.hypot(sd, Math.sqrt(weights[part.source]) * (part.mean - mean));
  }
  if (!Number.isFinite(mean) || !Number.isFinite(sd) || sd <= 0) {
    throw new RangeError("invalid combined prior");
  }
  const layers: ShrinkageLayer[] = ["global", "user", "subject"];
  const source = layers.reduce(
    (best, layer) => (weights[layer] > weights[best] ? layer : best),
    "global" as ShrinkageLayer
  );
  return { mean, sd, weights, source };
}
