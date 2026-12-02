import type { Prisma } from "@/generated/prisma/client";
import type { DataOrigin } from "@stepmark/core/ai-native";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { EvidenceUtilityFollowUpProposal } from "../assistant-follow-up-gate";
import {
  executeResearchStage,
  persistNativeResearchOutcome,
  requireResearchCapability,
  type NativeResearchBatchOutcome,
  type NativeResearchExecution,
  type ResearchJobFence,
  type ResearchNativeRuntime
} from "./native-research-outcome";

export const EVIDENCE_UTILITY_MODEL_CODE = "evidence-utility-v1" as const;

export type UtilityStateDto = Readonly<{ stateKey: string; posterior: number }>;
export type UtilityAnswerProbabilityDto = Readonly<{
  stateKey: string;
  probabilities: number[];
}>;
export type UtilityQuestionDto = Readonly<{
  questionKey: string;
  answerKeys: string[];
  answerProbabilities: UtilityAnswerProbabilityDto[];
  burden?: number;
  privacyCost?: number;
  consent?: boolean;
  cooldownActive?: boolean;
}>;
export type UtilityWeightsDto = Readonly<{
  informationWeight?: number;
  burdenWeight?: number;
  privacyWeight?: number;
}>;
export type ExtractionPredictionDto = Readonly<{
  itemKey: string;
  predicted: "present" | "absent" | "abstain";
}>;
export type IndependentExtractionLabel = Readonly<{
  itemKey: string;
  truth: "present" | "absent";
  source: "independent_human";
}>;

export type EvidenceUtilityResearchInput = Readonly<{
  jobId: string;
  asOfMs: number;
  states: UtilityStateDto[];
  questions: UtilityQuestionDto[];
  utility?: UtilityWeightsDto;
  posteriorSupported?: boolean;
  minimumNetUtility?: number;
  probabilityTolerance?: number;
  extraction?: {
    extractions: ExtractionPredictionDto[];
    labels: IndependentExtractionLabel[];
  };
  questionTextByKey: Readonly<Record<string, string>>;
  dataOrigin?: DataOrigin;
}>;

export type EvidenceUtilityOutcome = NativeResearchBatchOutcome & Readonly<{
  modelCode: typeof EVIDENCE_UTILITY_MODEL_CODE;
  mode: "utility";
  followUpProposal: EvidenceUtilityFollowUpProposal | null;
}>;

export type EvidenceUtilityRevisionInput = Omit<EvidenceUtilityResearchInput, "jobId" | "asOfMs">;

/** Canonical identity shared by execution and owner/read fencing. */
export function evidenceUtilityInputRevision(input: EvidenceUtilityRevisionInput) {
  const questions = input.questions.map((question) => ({
    ...question,
    consent: question.consent === true,
    cooldownActive: question.cooldownActive === true
  }));
  const inputRevisionText = canonicalJsonText({
    format: "stepmark-evidence-utility-v1",
    states: input.states,
    questions,
    utility: input.utility ?? {},
    posteriorSupported: input.posteriorSupported ?? true,
    minimumNetUtility: input.minimumNetUtility ?? 0,
    probabilityTolerance: input.probabilityTolerance ?? null,
    extraction: input.extraction ?? null,
    questionTextByKey: input.questionTextByKey
  });
  const inputRevisionHash = sha256Text(inputRevisionText);
  return {
    inputRevisionText,
    inputRevisionHash,
    inputRevision: `sha256:${inputRevisionHash}`
  };
}

/** Decide and independently-labelled extraction scoring; no question is emitted here. */
export async function runEvidenceUtilityResearch(
  input: EvidenceUtilityResearchInput,
  runtime: ResearchNativeRuntime
): Promise<EvidenceUtilityOutcome> {
  if (input.extraction?.labels.some((label) => label.source !== "independent_human")) {
    throw new Error("INDEPENDENT_LABEL_REQUIRED");
  }
  const questions = input.questions.map((question) => ({
    ...question,
    consent: question.consent === true,
    cooldownActive: question.cooldownActive === true
  }));
  const modelVersion = await requireResearchCapability(runtime, {
    modelCode: EVIDENCE_UTILITY_MODEL_CODE,
    mode: "utility",
    stages: ["decide", "score"]
  });
  const { inputRevisionText, inputRevisionHash, inputRevision } =
    evidenceUtilityInputRevision(input);
  const common = {
    jobId: input.jobId,
    modelCode: EVIDENCE_UTILITY_MODEL_CODE,
    mode: "utility",
    inputRevision,
    asOfMs: input.asOfMs,
    dataOrigin: input.dataOrigin ?? "authorized_product_sample"
  } as const;
  const executions: NativeResearchExecution[] = [];
  const decided = await executeResearchStage(runtime, {
    ...common,
    purpose: "decide",
    stage: "decide",
    input: {
      states: input.states,
      questions,
      utility: input.utility ?? {},
      posteriorSupported: input.posteriorSupported ?? true,
      minimumNetUtility: input.minimumNetUtility ?? 0,
      ...(input.probabilityTolerance === undefined
        ? {}
        : { probabilityTolerance: input.probabilityTolerance })
    }
  });
  executions.push(decided);
  let followUpProposal: EvidenceUtilityFollowUpProposal | null = null;
  if (decided.result.output.decision === "ask") {
    const questionKey = decided.result.output.questionKey;
    if (typeof questionKey !== "string") throw new Error("NATIVE_INVALID_RESPONSE");
    const followUp = input.questionTextByKey[questionKey]?.trim();
    if (!followUp) throw new Error("UTILITY_QUESTION_TEXT_MISSING");
    followUpProposal = {
      modelCode: EVIDENCE_UTILITY_MODEL_CODE,
      questionKey,
      followUp,
      inputRevision,
      adoptionAllowed: false
    };
  } else if (decided.result.output.decision !== "no_action") {
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
  if (input.extraction) {
    executions.push(await executeResearchStage(runtime, {
      ...common,
      purpose: "extraction_score",
      stage: "score",
      input: {
        extractions: input.extraction.extractions,
        labels: input.extraction.labels.map((label) => ({
          itemKey: label.itemKey,
          truth: label.truth
        }))
      }
    }));
  }
  return {
    kind: "native_research_batch",
    modelCode: EVIDENCE_UTILITY_MODEL_CODE,
    modelVersion,
    mode: "utility",
    inputRevision,
    inputRevisionText,
    inputRevisionHash,
    adoptionAllowed: false,
    executions,
    followUpProposal
  };
}

export async function persistEvidenceUtilityOutcome(
  db: Pick<Prisma.TransactionClient, "modelFitJob">,
  input: Readonly<{ userId: string; fence: ResearchJobFence }>,
  outcome: EvidenceUtilityOutcome
): Promise<Readonly<{ persisted: boolean }>> {
  return persistNativeResearchOutcome(db, {
    userId: input.userId,
    subjectType: "assistant",
    subjectId: "follow-up",
    jobType: "evidence_utility",
    fence: input.fence
  }, outcome);
}
