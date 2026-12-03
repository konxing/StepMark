import type { ResearchPayload } from "@stepmark/core/ai-native";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { NativeExecutionTrace } from "./native-compute-port";

const json = JSON as typeof JSON & { rawJSON?: (text: string) => unknown };
const sha256 = /^[0-9a-f]{64}$/u;

/**
 * Rust hashes floating-point and integer tokens differently. Copy the exact
 * numeric tokens of a validated select lock across the JSON Lines boundary.
 */
export function exactResearchLock(
  request: ResearchPayload,
  select: NativeExecutionTrace,
  expectedEngine: { version: string; sha256: string }
): unknown {
  if (
    request.stage !== "predict" || select.engineVersion !== expectedEngine.version ||
    select.engineSha256 !== expectedEngine.sha256 || select.protocolVersion !== 1 ||
    select.schemaVersion !== 2 || select.responseHash !== sha256Text(select.responseText)
  ) {
    throw new Error("NATIVE_LOCK_TRACE_MISMATCH");
  }
  const response = JSON.parse(select.responseText);
  const result = response?.result;
  const hash = result?.output?.configHash;
  const locked = result?.output?.locked;
  const singleLearningFallback = request.modelCode === "learning-dual-v1" && request.mode === "learning" &&
    result?.status === "INSUFFICIENT" && result?.output?.chosenModel === "single" && locked?.stateModel === "single";
  if (
    response?.ok !== true || response.op !== "run" || response.protocolVersion !== 1 ||
    result?.stage !== "select" || (result.status !== "OK" && !singleLearningFallback) || result.adoptionAllowed !== false ||
    result.engineVersion !== expectedEngine.version || result.schemaVersion !== 2 ||
    result.jobKey !== request.jobKey || result.modelCode !== request.modelCode ||
    result.mode !== request.mode || result.inputRevision !== request.inputRevision ||
    typeof hash !== "string" || !sha256.test(hash) || locked?.configHash !== hash ||
    locked.configHashAlgorithm !== "sha256" ||
    canonicalJsonText(locked) !== canonicalJsonText(request.input.locked)
  ) {
    throw new Error("NATIVE_LOCK_TRACE_MISMATCH");
  }
  const rawNumber = json.rawJSON;
  if (!rawNumber) throw new Error("NATIVE_LOCK_EXACT_JSON_UNAVAILABLE");
  return JSON.parse(select.responseText, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (!context?.source) throw new Error("NATIVE_LOCK_EXACT_JSON_UNAVAILABLE");
    return rawNumber(context.source);
  }).result.output.locked;
}
