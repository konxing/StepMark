import type {
  HabitRateKey,
  HabitRateProposal,
  HabitStateFit,
  HabitStateObservation,
  HabitStateParameters,
  HabitTrainingSummary,
  HabitTransition,
  PersonalHabitFit
} from "@stepmark/core";
import { canonicalJsonText } from "../evidence-trace";
import type {
  NativeComputePort,
  NativeExecutionControl,
  NativeExecutionTrace
} from "./native-compute-port";
import {
  openNativeJsonLineSession,
  type NativeJsonEnvelope,
  type NativeJsonLineSession
} from "./native-process";
import type { HabitFitNativeEngine, HabitFitPrepareOptions } from "../habit-fit-engine";

const ENGINE_VERSION = "stepmark-habit-fit-c17-v1";
const RATE_KEYS: readonly HabitRateKey[] = ["alpha", "beta", "rho"];
const TRANSITIONS: readonly HabitTransition[] = ["none", "reinforcement", "decline", "recovery"];
const FIT_KEYS = [
  "fitted",
  "reason",
  "parameters",
  "fittedKeys",
  "posteriorSd",
  "evidenceCount",
  "distinctDays",
  "iterations"
];

export type CHabitFitRequest = Readonly<{
  observations: readonly HabitStateObservation[];
  prior: HabitStateParameters;
  incumbent: HabitStateParameters;
  fineGrid: boolean;
  maxThreads: number;
}>;

export type CHabitFitResult = HabitStateFit & { iterations: number };

export type CHabitFitDescription = Readonly<{
  protocolVersion: 1;
  engineVersion: typeof ENGINE_VERSION;
  result: Readonly<{
    operations: readonly string[];
    maxObservations: number;
    maxThreads: number;
    threadRuntime: string;
  }>;
}>;

export type CHabitFitProcessDiagnostics = Readonly<{
  processStarts: number;
  processId: number | null;
  lastProcessId: number | null;
  reusable: boolean;
}>;

function failure(code: string): Error & { code: string } {
  const error = new Error(code) as Error & { code: string };
  error.code = code;
  return error;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  return value as Record<string, unknown>;
}

function finite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  return value;
}

function integer(value: unknown): number {
  const parsed = finite(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw failure("NATIVE_INVALID_RESPONSE");
  return parsed;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]) {
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== [...expected].sort()[index])) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
}

function parameters(value: unknown): HabitStateParameters {
  const row = object(value);
  exactKeys(row, ["alpha", "beta", "rho", "hMin", "hMax", "q", "discrimination", "thresholds"]);
  if (!Array.isArray(row.thresholds) || row.thresholds.length !== 4) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  return {
    alpha: finite(row.alpha),
    beta: finite(row.beta),
    rho: finite(row.rho),
    hMin: finite(row.hMin),
    hMax: finite(row.hMax),
    q: finite(row.q),
    discrimination: finite(row.discrimination),
    thresholds: row.thresholds.map(finite) as [number, number, number, number]
  };
}

function parseFit(value: unknown): CHabitFitResult {
  const row = object(value);
  exactKeys(row, FIT_KEYS);
  if (
    typeof row.fitted !== "boolean" ||
    (row.reason !== "grid_posterior_estimated" && row.reason !== "insufficient_or_unidentifiable_evidence") ||
    !Array.isArray(row.fittedKeys) ||
    row.fittedKeys.some((key) => !RATE_KEYS.includes(key as HabitRateKey)) ||
    new Set(row.fittedKeys).size !== row.fittedKeys.length
  ) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  const fittedKeys = row.fittedKeys as HabitRateKey[];
  const posterior = object(row.posteriorSd);
  exactKeys(posterior, fittedKeys);
  const posteriorSd = Object.fromEntries(fittedKeys.map((key) => [key, finite(posterior[key])]));
  const iterations = integer(row.iterations);
  const evidenceCount = integer(row.evidenceCount);
  const distinctDays = integer(row.distinctDays);
  if (
    row.fitted !== (fittedKeys.length > 0) ||
    row.fitted !== (iterations > 0) ||
    evidenceCount > 500 ||
    distinctDays > evidenceCount
  ) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  return {
    fitted: row.fitted,
    reason: row.reason,
    parameters: parameters(row.parameters),
    fittedKeys,
    posteriorSd,
    evidenceCount,
    distinctDays,
    iterations
  };
}

type PersonalEvaluation = Omit<PersonalHabitFit, "fit">;
type ForecastPrediction = PersonalHabitFit["predictions"][number];
type ForecastMetrics = NonNullable<PersonalHabitFit["candidate"]>;

function nullableInteger(value: unknown): number | null {
  return value === null ? null : integer(value);
}

function parseMetrics(value: unknown): ForecastMetrics | null {
  if (value === null) return null;
  const row = object(value);
  exactKeys(row, ["ordinalLogLoss", "mae", "rmse", "weightedKappa", "intervalCoverage", "intervalWidth"]);
  const nullableFinite = (entry: unknown) => entry === null ? null : finite(entry);
  return {
    ordinalLogLoss: finite(row.ordinalLogLoss),
    mae: finite(row.mae),
    rmse: finite(row.rmse),
    weightedKappa: nullableFinite(row.weightedKappa),
    intervalCoverage: nullableFinite(row.intervalCoverage),
    intervalWidth: nullableFinite(row.intervalWidth)
  };
}

function parsePrediction(value: unknown): ForecastPrediction {
  const row = object(value);
  exactKeys(row, ["atMs", "actual", "probabilities"]);
  const atMs = integer(row.atMs);
  const actual = integer(row.actual);
  if (atMs > 8_640_000_000_000_000 || actual > 4 || !Array.isArray(row.probabilities) || row.probabilities.length !== 5) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  const probabilities = row.probabilities.map(finite);
  if (probabilities.some((entry) => entry < 0) || Math.abs(probabilities.reduce((sum, entry) => sum + entry, 0) - 1) > 1e-9) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  return { atMs, actual: actual as 0 | 1 | 2 | 3 | 4, probabilities };
}

function parsePredictions(value: unknown): ForecastPrediction[] {
  if (!Array.isArray(value) || value.length > 500) throw failure("NATIVE_INVALID_RESPONSE");
  return value.map(parsePrediction);
}

function parseTrainingSummary(value: unknown): HabitTrainingSummary {
  const row = object(value);
  exactKeys(row, ["observationDays", "ratingCounts", "rates"]);
  if (!Array.isArray(row.ratingCounts) || row.ratingCounts.length !== 5 || !Array.isArray(row.rates)) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  const rates = row.rates.map((entry) => {
    const rate = object(entry);
    exactKeys(rate, ["key", "transition", "current", "math", "comparableNextRatings", "meanNextChange"]);
    if (!RATE_KEYS.includes(rate.key as HabitRateKey)) throw failure("NATIVE_INVALID_RESPONSE");
    const key = rate.key as HabitRateKey;
    const expectedTransition = ({ alpha: "reinforcement", beta: "decline", rho: "recovery" } as const)[key];
    if (rate.transition !== expectedTransition) throw failure("NATIVE_INVALID_RESPONSE");
    return {
      key,
      transition: expectedTransition,
      current: finite(rate.current),
      math: finite(rate.math),
      comparableNextRatings: integer(rate.comparableNextRatings),
      meanNextChange: rate.meanNextChange === null ? null : finite(rate.meanNextChange)
    };
  });
  return {
    observationDays: integer(row.observationDays),
    ratingCounts: row.ratingCounts.map(integer),
    rates
  };
}

function parseEvaluation(value: unknown): PersonalEvaluation {
  const row = object(value);
  const required = [
    "source", "candidateKeys", "parameters", "candidate", "baselines", "validation",
    "holdoutCount", "window", "predictions"
  ];
  exactKeys(row, row.baselinePredictions === undefined ? required : [...required, "baselinePredictions"]);
  if ((row.source !== "ai" && row.source !== "math") || !Array.isArray(row.candidateKeys) ||
      row.candidateKeys.some((key) => !RATE_KEYS.includes(key as HabitRateKey))) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  const baselines = object(row.baselines);
  const baselineNames = ["last", "median", "mean", "ewma", "incumbent", "math"] as const;
  exactKeys(baselines, baselineNames);
  const parsedBaselines = Object.fromEntries(
    baselineNames.map((name) => [name, parseMetrics(baselines[name])])
  ) as PersonalEvaluation["baselines"];
  const validation = object(row.validation);
  exactKeys(validation, ["decision", "reason"]);
  if (!["ADOPT", "REJECT", "INCONCLUSIVE"].includes(validation.decision as string) ||
      typeof validation.reason !== "string" || validation.reason.length === 0) {
    throw failure("NATIVE_INVALID_RESPONSE");
  }
  const window = object(row.window);
  exactKeys(window, ["trainFrom", "trainThrough", "testFrom", "testThrough"]);
  let baselinePredictions: PersonalEvaluation["baselinePredictions"];
  if (row.baselinePredictions !== undefined) {
    const baselineRows = object(row.baselinePredictions);
    if (Object.keys(baselineRows).some((key) => !baselineNames.includes(key as typeof baselineNames[number]))) {
      throw failure("NATIVE_INVALID_RESPONSE");
    }
    baselinePredictions = Object.fromEntries(
      Object.entries(baselineRows).map(([name, entries]) => [name, parsePredictions(entries)])
    );
  }
  return {
    source: row.source,
    candidateKeys: row.candidateKeys as HabitRateKey[],
    parameters: parameters(row.parameters),
    candidate: parseMetrics(row.candidate),
    baselines: parsedBaselines,
    validation: {
      decision: validation.decision as "ADOPT" | "REJECT" | "INCONCLUSIVE",
      reason: validation.reason
    },
    holdoutCount: integer(row.holdoutCount),
    window: {
      trainFrom: nullableInteger(window.trainFrom),
      trainThrough: nullableInteger(window.trainThrough),
      testFrom: nullableInteger(window.testFrom),
      testThrough: nullableInteger(window.testThrough)
    },
    predictions: parsePredictions(row.predictions),
    ...(baselinePredictions === undefined ? {} : { baselinePredictions })
  };
}

function validateRequest(request: CHabitFitRequest, control: NativeExecutionControl) {
  const validObservation = (row: HabitStateObservation) =>
    Number.isSafeInteger(row.atMs) &&
    row.atMs >= -8_640_000_000_000_000 &&
    row.atMs <= 8_640_000_000_000_000 &&
    (row.level === undefined || (Number.isInteger(row.level) && row.level >= 0 && row.level <= 4)) &&
    TRANSITIONS.includes(row.transition);
  if (
    !Array.isArray(request.observations) ||
    request.observations.length > 500 ||
    request.observations.some((row) => !validObservation(row)) ||
    typeof request.fineGrid !== "boolean" ||
    request.maxThreads !== control.maxThreads
  ) {
    throw failure("NATIVE_INVALID_REQUEST");
  }
  canonicalJsonText({ prior: request.prior, incumbent: request.incumbent });
}

export class CHabitFitAdapter
  implements NativeComputePort<CHabitFitRequest, CHabitFitResult>, HabitFitNativeEngine
{
  readonly engineVersion = ENGINE_VERSION;
  private requestId = 0;
  private sessionPromise: Promise<NativeJsonLineSession> | null = null;
  private liveSession: NativeJsonLineSession | null = null;
  private processStarts = 0;
  private lastProcessId: number | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly config: Readonly<{
      binaryPath: string;
      expectedSha256: string;
      idleTimeoutMs?: number;
      shutdownTimeoutMs?: number;
    }>
  ) {}

  private async acquireSession(memoryBudgetMb: number): Promise<NativeJsonLineSession> {
    for (;;) {
      if (this.closed) throw failure("NATIVE_ADAPTER_CLOSED");
      if (this.liveSession?.reusable) return this.liveSession;
      if (!this.sessionPromise) {
        const opening = (async () => {
          const session = await openNativeJsonLineSession({
            binaryPath: this.config.binaryPath,
            expectedSha256: this.config.expectedSha256,
            expectedEngineVersion: ENGINE_VERSION,
            protocolVersion: 1,
            schemaVersion: 1,
            initialMemoryBudgetMb: memoryBudgetMb,
            ...(this.config.idleTimeoutMs === undefined
              ? {}
              : { idleTimeoutMs: this.config.idleTimeoutMs }),
            ...(this.config.shutdownTimeoutMs === undefined
              ? {}
              : { shutdownTimeoutMs: this.config.shutdownTimeoutMs })
          });
          if (session.processId !== null) {
            this.processStarts++;
            this.lastProcessId = session.processId;
          }
          if (this.closed) {
            await session.close();
            throw failure("NATIVE_ADAPTER_CLOSED");
          }
          this.liveSession = session;
          return session;
        })();
        this.sessionPromise = opening;
      }
      const opening = this.sessionPromise;
      let session: NativeJsonLineSession;
      try {
        session = await opening;
      } catch (error) {
        if (this.sessionPromise === opening) {
          this.sessionPromise = null;
          this.liveSession = null;
        }
        throw error;
      }
      if (session.reusable) {
        this.liveSession = session;
        return session;
      }
      this.releaseSession(session);
    }
  }

  private releaseSession(session: NativeJsonLineSession) {
    if (this.liveSession === session) {
      this.liveSession = null;
      this.sessionPromise = null;
    }
    void session.close();
  }

  private async execute(
    requestText: string,
    control: NativeExecutionControl,
    validateResponse?: (response: NativeJsonEnvelope) => void
  ) {
    if (control.signal?.aborted) throw failure("NATIVE_CANCELLED");
    for (let attempt = 0; ; attempt++) {
      const session = await this.acquireSession(control.memoryBudgetMb);
      try {
        const executed = await session.execute(requestText, control, validateResponse);
        if (!session.reusable) this.releaseSession(session);
        return executed;
      } catch (error) {
        if (!session.reusable) this.releaseSession(session);
        if (
          (error as { code?: string })?.code === "NATIVE_SESSION_CLOSED" &&
          !this.closed && attempt === 0
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  nativeProcessDiagnostics(): CHabitFitProcessDiagnostics {
    const reusable = this.liveSession?.reusable ?? false;
    return {
      processStarts: this.processStarts,
      processId: reusable ? this.liveSession?.processId ?? null : null,
      lastProcessId: this.lastProcessId,
      reusable
    };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const opening = this.sessionPromise;
    const live = this.liveSession;
    this.liveSession = null;
    this.sessionPromise = null;
    this.closePromise = (async () => {
      let session = live;
      if (!session && opening) {
        try {
          session = await opening;
        } catch {
          return;
        }
      }
      await session?.close();
    })();
    return this.closePromise;
  }

  async describe(): Promise<CHabitFitDescription> {
    const control = { timeoutMs: 10_000, maxThreads: 1, memoryBudgetMb: 128 };
    let description: CHabitFitDescription | undefined;
    const executed = await this.execute(
      canonicalJsonText({ protocolVersion: 1, requestId: ++this.requestId, operation: "describe" }),
      control,
      (response) => {
        if (!response.ok) return;
        const result = object(response.result);
        if (
          !Array.isArray(result.operations) ||
          result.operations.some((entry) => typeof entry !== "string") ||
          typeof result.threadRuntime !== "string"
        ) {
          throw failure("NATIVE_INVALID_RESPONSE");
        }
        integer(result.maxObservations);
        integer(result.maxThreads);
        description = response as CHabitFitDescription;
      }
    );
    if (!description) this.acceptedResult(executed.response);
    if (!description) throw failure("NATIVE_INVALID_RESPONSE");
    return description;
  }

  private acceptedResult(response: NativeJsonEnvelope): unknown {
    if (response.ok === false) {
      const code = response.error?.code;
      if (code === "INVALID_ARGUMENT" || code === "INVALID_REQUEST") {
        throw failure("NATIVE_INVALID_ARGUMENT");
      }
      if (code === "OUT_OF_MEMORY") throw failure("NATIVE_OUT_OF_MEMORY");
      throw failure("NATIVE_RUNTIME_FAILURE");
    }
    return response.result;
  }

  async run(
    request: CHabitFitRequest,
    control: NativeExecutionControl
  ): Promise<Readonly<{ result: CHabitFitResult; trace: NativeExecutionTrace }>> {
    validateRequest(request, control);
    const requestText = canonicalJsonText({
      protocolVersion: 1,
      requestId: ++this.requestId,
      operation: "fit",
      request: {
        ...request,
        observations: request.observations.map((row) => ({ ...row, level: row.level ?? -1 }))
      }
    });
    let parsed: CHabitFitResult | undefined;
    const executed = await this.execute(requestText, control, (response) => {
      if (response.ok) parsed = parseFit(response.result);
    });
    return {
      result: parsed ?? parseFit(this.acceptedResult(executed.response)),
      trace: executed.trace
    };
  }

  private async personalFit(
    observations: readonly HabitStateObservation[],
    prior: HabitStateParameters,
    options: HabitFitPrepareOptions,
    proposal: HabitRateProposal | undefined,
    control: NativeExecutionControl
  ) {
    const request: CHabitFitRequest = {
      observations,
      prior,
      incumbent: options.incumbent ?? prior,
      fineGrid: options.fitOptions?.fineGrid ?? false,
      maxThreads: control.maxThreads
    };
    validateRequest(request, control);
    const testedThrough = options.testedThrough ?? null;
    if (testedThrough !== null &&
        (!Number.isSafeInteger(testedThrough) || testedThrough < 0 || testedThrough > 8_640_000_000_000_000)) {
      throw failure("NATIVE_INVALID_REQUEST");
    }
    if (proposal && (typeof proposal !== "object" || Array.isArray(proposal) ||
        Object.keys(proposal).some((key) => !RATE_KEYS.includes(key as HabitRateKey)))) {
      throw failure("NATIVE_INVALID_REQUEST");
    }
    let requestText: string;
    try {
      requestText = canonicalJsonText({
        protocolVersion: 1,
        requestId: ++this.requestId,
        operation: "personal-fit",
        request: {
          ...request,
          observations: observations.map((row) => ({ ...row, level: row.level ?? -1 })),
          testedThrough,
          ...(proposal ? { proposal } : {})
        }
      });
    } catch {
      throw failure("NATIVE_INVALID_REQUEST");
    }
    let parsed: {
      fit: CHabitFitResult;
      canPropose: boolean;
      trainingSummary: HabitTrainingSummary;
      evaluation: PersonalEvaluation;
    } | undefined;
    const executed = await this.execute(requestText, control, (response) => {
      if (!response.ok) return;
      const result = object(response.result);
      exactKeys(result, ["fit", "canPropose", "trainingSummary", "evaluation"]);
      if (typeof result.canPropose !== "boolean") throw failure("NATIVE_INVALID_RESPONSE");
      parsed = {
        fit: parseFit(result.fit),
        canPropose: result.canPropose,
        trainingSummary: parseTrainingSummary(result.trainingSummary),
        evaluation: parseEvaluation(result.evaluation)
      };
    });
    if (!parsed) this.acceptedResult(executed.response);
    if (!parsed) throw failure("NATIVE_INVALID_RESPONSE");
    return { ...parsed, trace: executed.trace };
  }

  async prepare(
    observations: readonly HabitStateObservation[],
    prior: HabitStateParameters,
    options: HabitFitPrepareOptions,
    control: NativeExecutionControl
  ) {
    const traces: NativeExecutionTrace[] = [];
    const initial = await this.personalFit(observations, prior, options, undefined, control);
    traces.push(initial.trace);
    return {
      canPropose: initial.canPropose,
      trainingSummary: () => initial.trainingSummary,
      evaluate: async (proposal?: HabitRateProposal): Promise<PersonalHabitFit> => {
        const evaluated = await this.personalFit(observations, prior, options, proposal, control);
        traces.push(evaluated.trace);
        const fit: HabitStateFit = {
          fitted: evaluated.fit.fitted,
          reason: evaluated.fit.reason,
          parameters: evaluated.fit.parameters,
          fittedKeys: evaluated.fit.fittedKeys,
          posteriorSd: evaluated.fit.posteriorSd,
          evidenceCount: evaluated.fit.evidenceCount,
          distinctDays: evaluated.fit.distinctDays
        };
        return { fit, ...evaluated.evaluation };
      },
      nativeTraces: () => [...traces]
    };
  }
}
