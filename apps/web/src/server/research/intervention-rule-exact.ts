import { randomUUID } from "node:crypto";
import {
  validateRunPayload,
  validateRunResult,
  type DataOrigin,
  type ResearchPayload
} from "@stepmark/core/ai-native";
import { resolveResearchEngine, resolveRuntimePaths } from "@stepmark/core/node/runtime-paths";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { NativeExecutionTrace } from "../native/native-compute-port";
import { runNativeJsonLine } from "../native/native-process";
import {
  researchSeed,
  type NativeResearchExecution,
  type ResearchNativeRuntime
} from "./native-research-outcome";
import { INTERVENTION_RULE_MODEL as MODEL } from "./intervention-rule-input";

const json = JSON as typeof JSON & { rawJSON?: (text: string) => unknown };
const numberToken = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function canonicalNumber(token: string): string {
  if (/^-?(?:0|[1-9]\d*)$/u.test(token)) return BigInt(token).toString();
  const value = Number(token);
  if (!Number.isFinite(value)) throw new Error("INTERVENTION_EXACT_JSON_INVALID");
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, value, false);
  return `f${bytes.getBigUint64(0, false).toString(16).padStart(16, "0")}`;
}

function exactCanonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("INTERVENTION_EXACT_JSON_INVALID");
    return canonicalNumber(JSON.stringify(value));
  }
  if (Array.isArray(value)) return `[${value.map(exactCanonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const prototype = Object.getPrototypeOf(value);
    const rawNumber = (value as { rawJSON?: unknown }).rawJSON;
    if (
      prototype === null &&
      typeof rawNumber === "string" &&
      numberToken.test(rawNumber) &&
      JSON.stringify(value) === rawNumber
    )
      return canonicalNumber(rawNumber);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error("INTERVENTION_EXACT_JSON_INVALID");
    return `{${Object.keys(value as object)
      .sort()
      .map((key) => {
        if (["__proto__", "constructor", "prototype"].includes(key)) {
          throw new Error("INTERVENTION_EXACT_JSON_INVALID");
        }
        return `${JSON.stringify(key)}:${exactCanonical((value as Record<string, unknown>)[key])}`;
      })
      .join(",")}}`;
  }
  throw new Error("INTERVENTION_EXACT_JSON_INVALID");
}

function exactResponse(
  trace: NativeExecutionTrace,
  expectedEngine: { version: string; sha256: string }
) {
  if (
    trace.engineVersion !== expectedEngine.version ||
    trace.engineSha256 !== expectedEngine.sha256 ||
    trace.protocolVersion !== 1 ||
    trace.schemaVersion !== 2 ||
    trace.responseHash !== sha256Text(trace.responseText)
  )
    throw new Error("INTERVENTION_DECISION_TRACE_MISMATCH");
  const response = JSON.parse(trace.responseText);
  const result = response?.result;
  if (
    response?.ok !== true ||
    response.op !== "run" ||
    response.protocolVersion !== 1 ||
    result?.stage !== "decide" ||
    result.status !== "OK" ||
    result.adoptionAllowed !== false ||
    result.modelCode !== MODEL.code ||
    result.mode !== MODEL.mode ||
    result.engineVersion !== expectedEngine.version ||
    result.schemaVersion !== 2
  )
    throw new Error("INTERVENTION_DECISION_TRACE_MISMATCH");
  if (!json.rawJSON) throw new Error("INTERVENTION_EXACT_JSON_UNAVAILABLE");
  const raw = JSON.parse(
    trace.responseText,
    (_key, value: unknown, context?: { source?: string }) => {
      if (typeof value !== "number") return value;
      if (!context?.source) throw new Error("INTERVENTION_EXACT_JSON_UNAVAILABLE");
      return json.rawJSON!(context.source);
    }
  );
  const decision = raw?.result?.output?.decisionIdentity;
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
    throw new Error("INTERVENTION_DECISION_TRACE_MISMATCH");
  }
  return { response, result, decision: decision as Record<string, unknown> };
}

export function exactInterventionDecisionHashes(
  trace: NativeExecutionTrace,
  expectedEngine: { version: string; sha256: string }
) {
  const { decision } = exactResponse(trace, expectedEngine);
  const policy = decision.policy;
  const core = {
    ownerKey: decision.ownerKey,
    goalRef: decision.goalRef,
    goalVersion: decision.goalVersion,
    selectedCandidateId: decision.selectedCandidateId,
    windowStartMs: decision.windowStartMs,
    windowEndMs: decision.windowEndMs,
    policyHash: decision.policyHash,
    policyVersion: decision.policyVersion
  };
  return {
    policyHash: sha256Text(exactCanonical(policy)),
    decisionId: sha256Text(exactCanonical(core))
  };
}

function exactDecisionForScore(
  request: ResearchPayload,
  decide: NativeExecutionTrace,
  expectedEngine: { version: string; sha256: string }
) {
  const exact = exactResponse(decide, expectedEngine);
  // Score deliberately has a new job key/revision; the frozen identity itself must remain exact.
  if (
    canonicalJsonText(exact.response.result.output.decisionIdentity) !==
    canonicalJsonText(request.input.decision)
  ) {
    throw new Error("INTERVENTION_DECISION_TRACE_MISMATCH");
  }
  return exact.decision;
}

/** Same native protocol as RustResearchAdapter, with exact decisionIdentity number tokens. */
export async function executeExactInterventionScore(
  runtime: ResearchNativeRuntime,
  input: {
    jobId: string;
    inputRevision: string;
    asOfMs: number;
    dataOrigin: DataOrigin;
    decision: Record<string, unknown>;
    feedback: Record<string, unknown>[];
    decideTrace: NativeExecutionTrace;
  }
): Promise<NativeResearchExecution> {
  const engine = resolveResearchEngine(resolveRuntimePaths(import.meta.url));
  if (
    input.decideTrace.engineSha256 !== engine.expectedSha256 ||
    input.decideTrace.engineVersion !== engine.expectedEngineVersion
  )
    throw new Error("INTERVENTION_DECISION_ENGINE_MISMATCH");
  const payload: ResearchPayload = {
    schemaVersion: 2,
    jobKey: input.jobId,
    modelCode: MODEL.code,
    mode: MODEL.mode,
    stage: "score",
    inputRevision: input.inputRevision,
    asOfMs: input.asOfMs,
    seed: researchSeed(input.inputRevision),
    budget: {
      maxObservations: 1000,
      maxCandidates: 16,
      maxIterations: 1000,
      maxThreads: runtime.control.maxThreads
    },
    dataOrigin: input.dataOrigin,
    input: { decision: input.decision, feedback: input.feedback }
  };
  const validatedRequest = validateRunPayload(payload);
  if (!validatedRequest.ok) throw new Error("NATIVE_INVALID_REQUEST");
  const requestId = randomUUID();
  const envelope = JSON.parse(
    canonicalJsonText({ protocolVersion: 1, requestId, op: "run", payload })
  );
  envelope.payload.input.decision = exactDecisionForScore(payload, input.decideTrace, {
    version: engine.expectedEngineVersion,
    sha256: engine.expectedSha256
  });
  const requestText = JSON.stringify(envelope);
  const executed = await runNativeJsonLine({
    ...engine,
    protocolVersion: 1,
    schemaVersion: 2,
    requestText,
    control: runtime.control
  });
  if (executed.response.ok === false) {
    const code = executed.response.errorCode;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code)) {
      throw new Error(`NATIVE_RESEARCH_${code}`);
    }
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
  if (executed.response.op !== "run") throw new Error("NATIVE_INVALID_RESPONSE");
  const validated = validateRunResult(executed.response.result);
  if (!validated.ok) throw new Error("NATIVE_INVALID_RESPONSE");
  const result = validated.value;
  if (
    result.jobKey !== payload.jobKey ||
    result.modelCode !== payload.modelCode ||
    result.mode !== payload.mode ||
    result.stage !== payload.stage ||
    result.inputRevision !== payload.inputRevision ||
    result.adoptionAllowed !== false ||
    result.engineLanguage !== "rust" ||
    result.protocolVersion !== 1 ||
    result.schemaVersion !== 2
  )
    throw new Error("NATIVE_INVALID_RESPONSE");
  return { purpose: "score", result, trace: executed.trace };
}
