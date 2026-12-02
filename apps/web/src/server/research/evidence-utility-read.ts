import type { PrismaClient } from "@/generated/prisma/client";
import { validateRunResult } from "@stepmark/core/ai-native";
import type { EvidenceUtilityFollowUpProposal } from "../assistant-follow-up-gate";
import { sha256Text } from "../evidence-trace";
import { parseEvidenceUtilityInputPayload } from "./research-job-input";
import {
  EVIDENCE_UTILITY_MODEL_CODE,
  evidenceUtilityInputRevision
} from "./evidence-utility-service";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validRevision(value: string): boolean {
  return /^sha256:[0-9a-f]{64}$/u.test(value);
}

export type EvidenceUtilityFollowUpDecision = Readonly<
  | {
      decision: "no_action";
      reasonCode: string;
      inputRevision: string;
      adoptionAllowed: false;
    }
  | {
      decision: "ask";
      proposal: EvidenceUtilityFollowUpProposal;
    }
>;

export type EvidenceUtilityReadInput = Readonly<{
  userId: string;
  requestId: string;
  requestedRevision?: number;
  inputRevision?: string;
}>;

/**
 * Null means no valid result for the current owner/request/revision. A native
 * no_action is a successful current decision and must not use provider fallback.
 */
export async function readEvidenceUtilityFollowUpDecision(
  db: Pick<PrismaClient, "modelFitJob">,
  input: EvidenceUtilityReadInput
): Promise<EvidenceUtilityFollowUpDecision | null> {
  if (input.inputRevision !== undefined && !validRevision(input.inputRevision)) return null;
  const job = await db.modelFitJob.findFirst({
    where: {
      userId: input.userId,
      subjectType: "assistant",
      subjectId: "follow-up",
      modelCode: EVIDENCE_UTILITY_MODEL_CODE,
      jobType: "evidence_utility",
      dedupeKey: `research:${input.userId}:evidence_utility:${input.requestId}`,
      status: "DONE",
      ...(input.requestedRevision !== undefined
        ? { requestedRevision: input.requestedRevision }
        : {}),
      ...(input.inputRevision !== undefined
        ? { evidenceRevisionHash: input.inputRevision.slice(7) }
        : {})
    },
    select: {
      id: true,
      requestedRevision: true,
      inputPayload: true,
      result: true,
      evidenceRevisionHash: true,
      inputRevisionText: true,
      modelVersion: true,
      engineVersion: true,
      engineSha256: true,
      protocolVersion: true,
      schemaVersion: true,
      requestHash: true,
      responseHash: true
    }
  });
  if (!job || job.requestedRevision < 1) return null;
  try {
    const dto = parseEvidenceUtilityInputPayload(job.inputPayload);
    const outcome = record(job.result);
    if (!outcome || outcome.kind !== "native_research_batch" ||
        outcome.modelCode !== EVIDENCE_UTILITY_MODEL_CODE || outcome.modelVersion !== "0.1.0" ||
        outcome.mode !== "utility" || outcome.adoptionAllowed !== false ||
        typeof outcome.inputRevisionText !== "string" ||
        typeof outcome.inputRevisionHash !== "string" ||
        outcome.inputRevisionHash !== sha256Text(outcome.inputRevisionText) ||
        outcome.inputRevision !== `sha256:${outcome.inputRevisionHash}` ||
        outcome.inputRevision !== `sha256:${job.evidenceRevisionHash}` ||
        job.inputRevisionText !== outcome.inputRevisionText ||
        job.modelVersion !== `${EVIDENCE_UTILITY_MODEL_CODE}@0.1.0` ||
        job.protocolVersion !== 1 || job.schemaVersion !== 2 ||
        !job.engineVersion || !job.engineSha256 || !/^[0-9a-f]{64}$/u.test(job.engineSha256) ||
        !Array.isArray(outcome.executions)) return null;
    const currentRevision = evidenceUtilityInputRevision(dto);
    if (outcome.inputRevisionText !== currentRevision.inputRevisionText ||
        outcome.inputRevisionHash !== currentRevision.inputRevisionHash ||
        outcome.inputRevision !== currentRevision.inputRevision) return null;
    const executions = outcome.executions.map(record);
    if (executions.some((execution) => {
      if (!execution) return true;
      const validated = validateRunResult(execution.result);
      return !validated.ok || validated.value.jobKey !== job.id ||
        validated.value.modelCode !== EVIDENCE_UTILITY_MODEL_CODE ||
        validated.value.mode !== "utility" ||
        validated.value.inputRevision !== outcome.inputRevision ||
        validated.value.adoptionAllowed !== false;
    })) return null;
    const decided = executions.find((execution) =>
      execution?.purpose === "decide" && record(execution.result)?.stage === "decide"
    );
    const decidedResult = validateRunResult(decided?.result);
    if (!decided || !decidedResult.ok) return null;
    const trace = record(decided.trace);
    if (!trace || trace.requestHash !== sha256Text(String(trace.requestText)) ||
        trace.responseHash !== sha256Text(String(trace.responseText)) ||
        trace.engineVersion !== decidedResult.value.engineVersion ||
        trace.engineSha256 !== job.engineSha256 ||
        job.engineVersion !== decidedResult.value.engineVersion ||
        job.requestHash !== trace.requestHash || job.responseHash !== trace.responseHash) return null;
    const nativeDecision = decidedResult.value.output.decision;
    if (nativeDecision === "no_action") {
      const reasonCode = decidedResult.value.output.reasonCode;
      if (decidedResult.value.status !== "OK" || typeof reasonCode !== "string" ||
          outcome.followUpProposal !== null) return null;
      return {
        decision: "no_action",
        reasonCode,
        inputRevision: currentRevision.inputRevision,
        adoptionAllowed: false
      };
    }
    const rawProposal = record(outcome.followUpProposal);
    if (!rawProposal) return null;
    if (nativeDecision !== "ask" || dto.posteriorSupported !== true ||
        rawProposal.modelCode !== EVIDENCE_UTILITY_MODEL_CODE ||
        rawProposal.adoptionAllowed !== false ||
        rawProposal.inputRevision !== currentRevision.inputRevision ||
        typeof rawProposal.questionKey !== "string" ||
        rawProposal.questionKey !== decidedResult.value.output.questionKey ||
        typeof rawProposal.followUp !== "string" ||
        dto.questionTextByKey[rawProposal.questionKey] !== rawProposal.followUp) return null;
    return {
      decision: "ask",
      proposal: {
        modelCode: EVIDENCE_UTILITY_MODEL_CODE,
        questionKey: rawProposal.questionKey,
        followUp: rawProposal.followUp,
        inputRevision: currentRevision.inputRevision,
        adoptionAllowed: false
      }
    };
  } catch {
    return null;
  }
}

/** Backward-compatible projection for callers interested only in an ask proposal. */
export async function readEvidenceUtilityFollowUpProposal(
  db: Pick<PrismaClient, "modelFitJob">,
  input: EvidenceUtilityReadInput
): Promise<EvidenceUtilityFollowUpProposal | null> {
  const decision = await readEvidenceUtilityFollowUpDecision(db, input);
  return decision?.decision === "ask" ? decision.proposal : null;
}
