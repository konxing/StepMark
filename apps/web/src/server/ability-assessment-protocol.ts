import { abilityGrowthPolicyVersion, abilityGrowthRubricVersion } from "@stepmark/core";
import { resolveAiProvider, type AiProviderConfig } from "./ai-gateway";
import { sha256Text } from "./evidence-trace";

export const abilityAssessmentPromptVersion = "natural-ability-assessment-v2";
export const ASSESSMENT_PROTOCOL_CHANGED = "ABILITY_ASSESSMENT_PROTOCOL_CHANGED";

export type AbilityAssessmentProtocol = {
  id: string;
  modelId: string;
  deploymentId: string;
  deploymentVersion: string;
  promptVersion: string;
  policyVersion: string;
  rubricVersion: string;
};

/** Credentials and URL query parameters are never part of a saved assessor identity. */
export function buildAbilityAssessmentProtocol(config: Pick<AiProviderConfig, "url" | "model">, options: {
  deploymentVersion?: string;
  promptVersion?: string;
} = {}): AbilityAssessmentProtocol {
  const endpoint = new URL(config.url);
  const deploymentId = sha256Text(`${endpoint.origin}${endpoint.pathname.replace(/\/$/u, "")}`);
  const fields = {
    modelId: config.model,
    deploymentId,
    deploymentVersion: (options.deploymentVersion ?? process.env.STEPMARK_ASSESSMENT_DEPLOYMENT_VERSION)?.trim() || "unversioned",
    promptVersion: options.promptVersion ?? abilityAssessmentPromptVersion,
    policyVersion: abilityGrowthPolicyVersion,
    rubricVersion: abilityGrowthRubricVersion
  };
  return { id: `ai:${sha256Text(JSON.stringify(fields))}`, ...fields };
}

export function currentAbilityAssessmentProtocol(): AbilityAssessmentProtocol | null {
  try { return buildAbilityAssessmentProtocol(resolveAiProvider("assistant")); }
  catch { return null; }
}

/** Missing old deployment information stays unknown; never backfill today's provider. */
export function legacyAbilityAssessmentProtocolId(source: {
  modelId?: string; promptVersion?: string; assessmentPolicyVersion?: string;
  rubricVersion: string; reviewStatus?: string;
}): string {
  return `legacy:${sha256Text(JSON.stringify([
    source.reviewStatus ?? "ai_reviewed", source.modelId ?? null, source.promptVersion ?? null,
    source.assessmentPolicyVersion ?? null, source.rubricVersion
  ]))}`;
}

export function abilityPracticeParameterReason(protocolId: string) {
  return `within_user_forward_comparison:${protocolId}`;
}
