import type { DescribeResult, ResearchPayload, ResearchRequest, ResearchStage, RunResult, ValidationResult } from "../types.ts";
import {
  DEFAULT_TOLERANCE, MAX_ID_CHARS, STAGES, Issue, isInt, isText, objectAt, checkKeys, strField, intField, optIntField
} from "./primitives.ts";
import { validateRunResult, validateDescribeResult } from "./results.ts";
import { validateModelInput } from "./registry.ts";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;

const checkBudget = (value: unknown): void => {
  if (value === undefined || value === null) return;
  const budget = objectAt(value, "budget");
  checkKeys(budget, ["maxObservations", "maxCandidates", "maxIterations", "maxThreads"], "budget");
  const ranges: Record<string, [number, number]> = {
    maxObservations: [1, 1_000_000],
    maxCandidates: [1, 1024],
    maxIterations: [1, 1_000_000],
    maxThreads: [1, 8]
  };
  for (const [key, [low, high]] of Object.entries(ranges)) {
    const valueAtKey = optIntField(budget, key, "budget");
    if (valueAtKey !== null && (valueAtKey < low || valueAtKey > high)) {
      throw new Issue("INVALID_PAYLOAD", `budget.${key} must be ${low}-${high}`);
    }
  }
};

export const validateRunPayload = (value: unknown): ValidationResult<ResearchPayload> => {
  try {
    const payload = objectAt(value, "payload");
    checkKeys(
      payload,
      [
        "schemaVersion",
        "jobKey",
        "modelCode",
        "mode",
        "stage",
        "inputRevision",
        "asOfMs",
        "seed",
        "budget",
        "dataOrigin",
        "input"
      ],
      "payload"
    );
    if (payload["schemaVersion"] !== 2) {
      throw new Issue("INVALID_PAYLOAD", "schemaVersion must be 2 for research payloads");
    }
    const jobKey = strField(payload, "jobKey", "payload");
    const modelCode = strField(payload, "modelCode", "payload");
    const mode = strField(payload, "mode", "payload");
    const stageRaw = strField(payload, "stage", "payload");
    if (!(STAGES as readonly string[]).includes(stageRaw)) {
      throw new Issue("INVALID_PAYLOAD", "stage must be select, predict, score or decide");
    }
    const stage = stageRaw as ResearchStage;
    const revision = payload["inputRevision"];
    if (!isText(revision) && !isInt(revision)) {
      throw new Issue("INVALID_PAYLOAD", "inputRevision must be a string or integer");
    }
    const asOfMs = intField(payload, "asOfMs", "payload");
    if (asOfMs < 0) throw new Issue("INVALID_PAYLOAD", "asOfMs must be non-negative");
    intField(payload, "seed", "payload");
    checkBudget(payload["budget"]);
    const dataOrigin = strField(payload, "dataOrigin", "payload");
    if (!["synthetic", "public_research", "authorized_product_sample"].includes(dataOrigin)) {
      throw new Issue("INVALID_PAYLOAD", "dataOrigin is not supported");
    }
    validateModelInput(modelCode, mode, stage, payload["input"]);
    return { ok: true, value: payload as unknown as ResearchPayload };
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "INVALID_PAYLOAD", message: String(error) };
  }
};

export const validateRequestLine = (line: string): ValidationResult<ResearchRequest> => {
  try {
    if (new TextEncoder().encode(line).length > MAX_FRAME_BYTES) {
      throw new Issue("FRAME_TOO_LARGE", `request frame exceeds ${MAX_FRAME_BYTES} bytes`);
    }
    const nonEmpty = line.split(/\r?\n/u).filter((entry) => entry.trim().length > 0);
    if (nonEmpty.length === 0) throw new Issue("PROTOCOL_INVALID", "empty request");
    if (nonEmpty.length > 1) throw new Issue("PROTOCOL_INVALID", "one request per process is required");
    let value: unknown;
    try {
      value = JSON.parse(nonEmpty[0] as string);
    } catch {
      throw new Issue("INVALID_JSON", "request is not valid JSON");
    }
    const envelope = objectAt(value, "envelope");
    checkKeys(envelope, ["protocolVersion", "requestId", "op", "payload"], "envelope");
    if (envelope["protocolVersion"] !== 1) {
      throw new Issue("PROTOCOL_INVALID", "protocolVersion must be 1");
    }
    const requestId = strField(envelope, "requestId", "envelope");
    const op = strField(envelope, "op", "envelope");
    if (op === "describe") {
      return {
        ok: true,
        value: { protocolVersion: 1, requestId, op: "describe" }
      };
    }
    if (op !== "run") throw new Issue("UNKNOWN_OP", "op must be describe or run");
    if (envelope["payload"] === undefined) {
      throw new Issue("PROTOCOL_INVALID", "run requires a payload");
    }
    const payload = validateRunPayload(envelope["payload"]);
    if (!payload.ok) return payload;
    return {
      ok: true,
      value: { protocolVersion: 1, requestId, op: "run", payload: payload.value }
    };
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "PROTOCOL_INVALID", message: String(error) };
  }
};

export const validateProtocolResponse = (
  value: unknown
): ValidationResult<{ ok: boolean; result?: RunResult | DescribeResult }> => {
  try {
    const response = objectAt(value, "response");
    if (response["protocolVersion"] !== 1) throw new Issue("INVALID_RESULT", "protocolVersion must be 1");
    strField(response, "requestId", "response");
    if (response["ok"] === false) {
      strField(response, "errorCode", "response");
      return { ok: true, value: { ok: false } };
    }
    if (response["ok"] !== true) throw new Issue("INVALID_RESULT", "ok must be boolean");
    const result = objectAt(response["result"], "result");
    if (result["engineLanguage"] !== undefined) {
      const validated = response["op"] === "describe"
        ? validateDescribeResult(result)
        : validateRunResult(result);
      if (!validated.ok) return validated;
      return { ok: true, value: { ok: true, result: validated.value } };
    }
    throw new Issue("INVALID_RESULT", "result is not a research engine result");
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "INVALID_RESULT", message: String(error) };
  }
};

export const protocolDescription = (): {
  protocolVersion: 1;
  schemaVersion: 2;
  maxFrameBytes: number;
  maxRequestIdChars: number;
  stages: ResearchStage[];
  distributionTolerance: number;
} => ({
  protocolVersion: 1,
  schemaVersion: 2,
  maxFrameBytes: MAX_FRAME_BYTES,
  maxRequestIdChars: MAX_ID_CHARS,
  stages: [...STAGES],
  distributionTolerance: DEFAULT_TOLERANCE
});
