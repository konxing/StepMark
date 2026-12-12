import { sha256Text } from "./evidence-trace";

// A change to evidence resolution affects both the cached score and the
// within-user comparison, even if every source and parameter is unchanged.
export const abilityGrowthComparisonPolicy = "matched-context-v4";

export function abilityGrowthParameterVersion(protocolId: string | null, gainId: string | undefined, practiceGain: number) {
  return `protocol:${sha256Text(JSON.stringify([protocolId, gainId ?? "engineering-prior-1", practiceGain,
    abilityGrowthComparisonPolicy]))}`;
}
