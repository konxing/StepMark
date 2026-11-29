import type { HabitRateKey } from "./habit-state-space";

export type AdaptationTargetKey = HabitRateKey;
export type AdaptationPriorLayer = "global" | "user" | "subject";
export type AdaptationEvidenceWeight = "conservative" | "balanced" | "personal";
export type AdaptationStrategy = "coarse" | "fine";

/**
 * A request can shape the candidate refit. The candidate still goes through
 * independent validation before its values can be used.
 */
export type AdaptationRequest = {
  refit: boolean;
  targetKeys: AdaptationTargetKey[];
  priorLayer: AdaptationPriorLayer;
  evidenceWeight: AdaptationEvidenceWeight;
  searchRadius: number;
  strategy: AdaptationStrategy;
  candidateModelCode: string | null;
  rationale: string;
};

export type AdaptationVerdict = {
  accepted: boolean;
  request: AdaptationRequest;
  /** Human-readable clamp/reject notes for the audit trail. */
  reasons: string[];
};

const TARGET_KEYS: readonly AdaptationTargetKey[] = ["alpha", "beta", "rho"];
const LAYERS: readonly AdaptationPriorLayer[] = ["global", "user", "subject"];
const WEIGHTS: readonly AdaptationEvidenceWeight[] = ["conservative", "balanced", "personal"];
const STRATEGIES: readonly AdaptationStrategy[] = ["coarse", "fine"];
const MAX_RADIUS = 0.05;
const DEFAULT_RADIUS = 0.01;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Normalizes an untrusted AI adaptation proposal. Unknown fields are ignored,
 * targets must already be fittable, radius is clamped to [0, 0.05], and only
 * registered model codes may be suggested (never auto-switched).
 */
export function clampAdaptationRequest(
  raw: unknown,
  input: { fittedKeys: readonly HabitRateKey[]; availableModels: readonly string[] }
): AdaptationVerdict {
  const reasons: string[] = [];
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (raw !== undefined && (raw === null || typeof raw !== "object")) {
    reasons.push("request_not_object");
  }
  const refit = source.refit === true;
  if (!refit) reasons.push("no_refit_requested");

  const rawTargets = Array.isArray(source.targetKeys) ? source.targetKeys : [];
  const requested = rawTargets.filter((key): key is AdaptationTargetKey =>
    TARGET_KEYS.includes(key as AdaptationTargetKey)
  );
  const targetKeys = [...new Set(requested)].filter((key) => input.fittedKeys.includes(key));
  if (rawTargets.length !== targetKeys.length) reasons.push("unsupported_target_removed");
  if (refit && targetKeys.length === 0) {
    reasons.push("targets_defaulted");
  }
  const effectiveTargets = targetKeys.length ? targetKeys : [...input.fittedKeys];

  const layer = LAYERS.includes(source.priorLayer as AdaptationPriorLayer)
    ? (source.priorLayer as AdaptationPriorLayer)
    : "global";
  if (source.priorLayer !== undefined && layer !== source.priorLayer)
    reasons.push("prior_layer_clamped");

  const weight = WEIGHTS.includes(source.evidenceWeight as AdaptationEvidenceWeight)
    ? (source.evidenceWeight as AdaptationEvidenceWeight)
    : "balanced";
  if (source.evidenceWeight !== undefined && weight !== source.evidenceWeight)
    reasons.push("evidence_weight_clamped");

  const radius = finiteNumber(source.searchRadius);
  let searchRadius = radius === null ? DEFAULT_RADIUS : radius;
  if (searchRadius < 0) {
    searchRadius = 0;
    reasons.push("search_radius_clamped");
  } else if (searchRadius > MAX_RADIUS) {
    searchRadius = MAX_RADIUS;
    reasons.push("search_radius_clamped");
  }

  const strategy = STRATEGIES.includes(source.strategy as AdaptationStrategy)
    ? (source.strategy as AdaptationStrategy)
    : "coarse";
  if (source.strategy !== undefined && strategy !== source.strategy)
    reasons.push("strategy_clamped");

  const code = typeof source.candidateModelCode === "string" ? source.candidateModelCode : null;
  const candidateModelCode = code && input.availableModels.includes(code) ? code : null;
  if (code && !candidateModelCode) reasons.push("candidate_model_unavailable");

  const rationale =
    typeof source.rationale === "string" ? source.rationale.trim().slice(0, 300) : "";

  return {
    accepted: reasons.length === 0,
    reasons,
    request: {
      refit,
      targetKeys: effectiveTargets,
      priorLayer: layer,
      evidenceWeight: weight,
      searchRadius,
      strategy,
      candidateModelCode,
      rationale
    }
  };
}

/** Keep only proposals for allowed keys and within the adaptation search radius. */
export function constrainRateProposal(
  proposal: Partial<Record<HabitRateKey, number>>,
  input: {
    targetKeys: readonly HabitRateKey[];
    mathRates: Partial<Record<HabitRateKey, number>>;
    searchRadius: number;
  }
): Partial<Record<HabitRateKey, number>> {
  if (!Number.isFinite(input.searchRadius)) return {};
  const radius = Math.max(0, Math.min(MAX_RADIUS, input.searchRadius));
  const constrained: Partial<Record<HabitRateKey, number>> = {};
  for (const [key, value] of Object.entries(proposal)) {
    if (!input.targetKeys.includes(key as HabitRateKey)) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0.02 || value > 0.35)
      continue;
    const math = input.mathRates[key as HabitRateKey];
    if (typeof math !== "number" || !Number.isFinite(math)) continue;
    if (Math.abs(value - math) > radius) continue;
    constrained[key as HabitRateKey] = value;
  }
  return constrained;
}
