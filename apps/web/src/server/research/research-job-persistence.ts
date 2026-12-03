import type { Prisma } from "@/generated/prisma/client";
import { validateRunResult } from "@stepmark/core/ai-native";
import type { NativeResearchOutcome } from "../ability-research-service";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { FitJobFence, QueueJob } from "../model-fit/contracts";
import { prepareHabitAbilityResearchPersistence } from "./habit-ability-research-service";
import { prepareNativeResearchOutcomePersistence } from "./native-research-outcome";
import { requiredCapabilityForJob } from "./research-capabilities";
import type { ResearchJobDefinition } from "./research-job-definitions";
import { parseHabitAbilityInputPayload } from "./research-job-input";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function isNativeExecutionTrace(value: unknown): value is NativeResearchOutcome["trace"] {
  if (!isRecord(value)) return false;
  const required = [
    "requestText", "requestHash", "responseText", "responseHash", "engineVersion",
    "engineSha256", "protocolVersion", "schemaVersion", "startedAt", "finishedAt"
  ];
  const keys = Object.keys(value);
  if (!required.every((key) => Object.hasOwn(value, key)) ||
      !keys.every((key) => [...required, "resourceUsage"].includes(key)) ||
      (value.resourceUsage !== undefined && !isRecord(value.resourceUsage))) return false;
  return [
    "requestText", "requestHash", "responseText", "responseHash", "engineVersion",
    "engineSha256", "startedAt", "finishedAt"
  ].every((key) => typeof value[key] === "string") &&
    value.protocolVersion === 1 && value.schemaVersion === 2;
}

/** Convert only a strict native outcome into trace columns; legacy mocks stay plain JSON. */
export function prepareResearchJobPersistence(
  value: unknown,
  candidate: QueueJob,
  definition: ResearchJobDefinition,
  fence: FitJobFence,
  now: Date
): Prisma.ModelFitJobUpdateManyMutationInput {
  if (definition.persistence === "habit_ability_envelope") {
    const inputPayload = parseHabitAbilityInputPayload(candidate.inputPayload);
    return prepareHabitAbilityResearchPersistence({
      userId: candidate.userId,
      habitId: candidate.subjectId,
      abilityCode: inputPayload.abilityCode
    }, value, {
      jobId: candidate.id,
      leaseToken: fence.leaseToken,
      attempt: fence.attempt,
      requestedRevision: candidate.requestedRevision
    }, now).data;
  }
  if (definition.persistence === "native_research_batch") {
    return prepareNativeResearchOutcomePersistence({
      userId: candidate.userId,
      subjectType: candidate.subjectType,
      subjectId: candidate.subjectId,
      jobType: candidate.jobType,
      inputPayload: candidate.inputPayload,
      fence: {
        jobId: candidate.id,
        leaseToken: fence.leaseToken,
        attempt: fence.attempt,
        requestedRevision: candidate.requestedRevision
      }
    }, value).data;
  }
  if (!isRecord(value) || value.kind !== "native_research_outcome") {
    if (definition.persistence !== "run_result") {
      throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
    }
    return { result: value as Prisma.InputJsonValue };
  }
  if (!hasExactKeys(value, ["kind", "result", "trace", "inputRevisionText", "modelVersion"])) {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  const validated = validateRunResult(value.result);
  if (!validated.ok || !isNativeExecutionTrace(value.trace) ||
      typeof value.inputRevisionText !== "string" || typeof value.modelVersion !== "string") {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  const result = validated.value;
  const trace = value.trace;
  const capability = requiredCapabilityForJob({
    jobType: candidate.jobType ?? "",
    modelCode: candidate.modelCode ?? "",
    abilityCode: candidate.subjectId
  });
  const evidenceRevisionHash = sha256Text(value.inputRevisionText);
  const modelVersion = `${result.modelCode}@${capability.modelVersion}`;
  if (
    result.jobKey !== candidate.id ||
    result.modelCode !== capability.modelCode ||
    result.mode !== capability.mode ||
    result.stage !== "select" ||
    result.inputRevision !== `sha256:${evidenceRevisionHash}` ||
    result.adoptionAllowed !== false ||
    value.modelVersion !== modelVersion ||
    trace.requestHash !== sha256Text(trace.requestText) ||
    trace.responseHash !== sha256Text(trace.responseText) ||
    trace.engineVersion !== result.engineVersion ||
    !/^[0-9a-f]{64}$/u.test(trace.engineSha256)
  ) {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  try {
    const request: unknown = JSON.parse(trace.requestText);
    const response: unknown = JSON.parse(trace.responseText);
    const payload = isRecord(request) && isRecord(request.payload) ? request.payload : null;
    if (!isRecord(request) || request.protocolVersion !== 1 || request.op !== "run" ||
        !isRecord(response) || response.protocolVersion !== 1 || response.op !== "run" ||
        response.ok !== true || response.requestId !== request.requestId ||
        !payload || payload.jobKey !== result.jobKey || payload.modelCode !== result.modelCode ||
        payload.mode !== result.mode || payload.stage !== result.stage ||
        payload.inputRevision !== result.inputRevision ||
        canonicalJsonText(response.result) !== canonicalJsonText(result)) {
      throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
    }
  } catch {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  return {
    result: result as unknown as Prisma.InputJsonValue,
    requestText: trace.requestText,
    responseText: trace.responseText,
    requestHash: trace.requestHash,
    responseHash: trace.responseHash,
    evidenceRevisionHash,
    inputRevisionText: value.inputRevisionText,
    modelVersion,
    parameterVersion: null,
    engineVersion: trace.engineVersion,
    engineSha256: trace.engineSha256,
    protocolVersion: 1,
    schemaVersion: 2
  };
}
