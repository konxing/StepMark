export const COM_B_DIMENSIONS = [
  "capability",
  "opportunity",
  "motivation",
  "automaticity",
  "context"
] as const;
export type ComBDimension = (typeof COM_B_DIMENSIONS)[number];
export type ComBHypothesisState = "supports" | "hinders" | "unknown";
export type ComBHypothesisSource = "self_report" | "chat_coded" | "objective";
export type ComBHypothesis = {
  dimension: ComBDimension;
  state: ComBHypothesisState;
  source: ComBHypothesisSource;
};

export type ComBFeature = {
  /** 1 = supports, 0 = hinders, null = unobserved, unknown-only or conflicted. */
  value: 0 | 1 | null;
  observed: boolean;
  conflict: boolean;
  hasUnknown: boolean;
};

/**
 * Converts sourced COM-B hypotheses into research features only where the
 * evidence points one way. Unknown labels never become a zero, disagreeing
 * sources stay null, and no composite score or ordinal scale is produced.
 */
export function deriveComBFeatures(hypotheses: readonly ComBHypothesis[]): {
  features: Record<ComBDimension, ComBFeature>;
} {
  const grouped = new Map<ComBDimension, ComBHypothesis[]>();
  for (const hypothesis of hypotheses) {
    const list = grouped.get(hypothesis.dimension) ?? [];
    list.push(hypothesis);
    grouped.set(hypothesis.dimension, list);
  }
  const features = {} as Record<ComBDimension, ComBFeature>;
  for (const dimension of COM_B_DIMENSIONS) {
    const list = grouped.get(dimension) ?? [];
    const directional = list.filter(
      (hypothesis) => hypothesis.state === "supports" || hypothesis.state === "hinders"
    );
    const supports = directional.some((hypothesis) => hypothesis.state === "supports");
    const hinders = directional.some((hypothesis) => hypothesis.state === "hinders");
    const conflict = supports && hinders;
    features[dimension] = {
      value: conflict || directional.length === 0 ? null : supports ? 1 : 0,
      observed: list.length > 0,
      conflict,
      hasUnknown: list.some((hypothesis) => hypothesis.state === "unknown")
    };
  }
  return { features };
}
