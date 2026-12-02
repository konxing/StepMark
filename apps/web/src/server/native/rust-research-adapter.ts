import { randomUUID } from "node:crypto";
import {
  validateDescribeResult,
  validateRunPayload,
  validateRunResult,
  type DescribeResult,
  type ResearchPayload,
  type RunResult
} from "@stepmark/core/ai-native";
import { canonicalJsonText } from "../evidence-trace";
import type {
  NativeComputePort,
  NativeExecutionControl,
  NativeExecutionTrace
} from "./native-compute-port";
import { runNativeJsonLine } from "./native-process";
import { exactResearchLock } from "./exact-research-lock";

function failure(code: string): Error & { code: string } {
  const error = new Error(code) as Error & { code: string };
  error.code = code;
  return error;
}

export class RustResearchAdapter implements NativeComputePort<ResearchPayload, RunResult> {
  constructor(
    private readonly config: Readonly<{
      binaryPath: string;
      expectedSha256: string;
      expectedEngineVersion?: string;
    }>
  ) {}

  private execute(
    op: "describe" | "run",
    control: NativeExecutionControl,
    payload?: ResearchPayload,
    lockedFrom?: NativeExecutionTrace
  ) {
    const requestId = randomUUID();
    const expectedEngineVersion = this.config.expectedEngineVersion ?? "0.1.0";
    const canonical = canonicalJsonText({ protocolVersion: 1, requestId, op, ...(payload ? { payload } : {}) });
    let requestText = canonical;
    if (payload && lockedFrom) {
      const envelope = JSON.parse(canonical);
      envelope.payload.input.locked = exactResearchLock(payload, lockedFrom, {
        version: expectedEngineVersion,
        sha256: this.config.expectedSha256
      });
      requestText = JSON.stringify(envelope);
    }
    return runNativeJsonLine({
      binaryPath: this.config.binaryPath,
      expectedSha256: this.config.expectedSha256,
      expectedEngineVersion,
      protocolVersion: 1,
      schemaVersion: 2,
      requestText,
      control
    });
  }

  async describe(): Promise<DescribeResult> {
    const executed = await this.execute("describe", {
      timeoutMs: 10_000,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    if (executed.response.ok !== true || executed.response.op !== "describe") {
      throw failure("NATIVE_INVALID_RESPONSE");
    }
    const validated = validateDescribeResult(executed.response.result);
    if (!validated.ok || validated.value.engineVersion !== executed.trace.engineVersion) {
      throw failure("NATIVE_INVALID_RESPONSE");
    }
    return validated.value;
  }

  async run(
    request: ResearchPayload,
    control: NativeExecutionControl,
    lockedFrom?: NativeExecutionTrace
  ): Promise<Readonly<{ result: RunResult; trace: NativeExecutionTrace }>> {
    const validatedRequest = validateRunPayload(request);
    if (!validatedRequest.ok || request.budget.maxThreads !== control.maxThreads) {
      throw failure("NATIVE_INVALID_REQUEST");
    }
    const executed = await this.execute("run", control, request, lockedFrom);
    if (executed.response.ok === false) {
      const code = executed.response.errorCode;
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)) {
        throw failure(`NATIVE_RESEARCH_${code}`);
      }
      throw failure("NATIVE_INVALID_RESPONSE");
    }
    if (executed.response.op !== "run") throw failure("NATIVE_INVALID_RESPONSE");
    const validated = validateRunResult(executed.response.result);
    if (!validated.ok) throw failure("NATIVE_INVALID_RESPONSE");
    const result = validated.value;
    if (
      result.jobKey !== request.jobKey ||
      result.modelCode !== request.modelCode ||
      result.mode !== request.mode ||
      result.stage !== request.stage ||
      result.inputRevision !== request.inputRevision
    ) {
      throw failure("NATIVE_RESPONSE_IDENTITY_MISMATCH");
    }
    return { result, trace: executed.trace };
  }
}
