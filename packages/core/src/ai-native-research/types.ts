/**
 * Research IPC DTOs shared by the TypeScript validator and the Rust engine.
 *
 * Envelope: protocolVersion 1. Research payload: schemaVersion 2. This is a
 * research-only contract; it never enables production model adoption.
 */

export type ResearchStage = "select" | "predict" | "score" | "decide";

export type ResearchStatus =
  | "OK"
  | "INSUFFICIENT"
  | "INVALID"
  | "BUDGET_EXCEEDED"
  | "UNSUPPORTED";

export type DataOrigin = "synthetic" | "public_research" | "authorized_product_sample";

export type DescribeRequest = {
  protocolVersion: 1;
  requestId: string;
  op: "describe";
};

export type RunRequest = {
  protocolVersion: 1;
  requestId: string;
  op: "run";
  payload: ResearchPayload;
};

export type ResearchRequest = DescribeRequest | RunRequest;

export type ResearchBudget = {
  maxObservations: number;
  maxCandidates: number;
  maxIterations: number;
  maxThreads: number;
};

export type ResearchPayload = {
  schemaVersion: 2;
  jobKey: string;
  modelCode: string;
  mode: string;
  stage: ResearchStage;
  inputRevision: string | number;
  asOfMs: number;
  seed: number;
  budget: ResearchBudget;
  dataOrigin: DataOrigin;
  input: Record<string, unknown>;
};

export type DescribeModel = {
  modelCode: string;
  modelVersion: string;
  researchStatus: string;
  goal: string;
  modes: { mode: string; stages: ResearchStage[]; goal: string }[];
};

export type DescribeResult = {
  engineLanguage: "rust";
  engineVersion: string;
  protocolVersion: 1;
  schemaVersion: 2;
  adoptionAllowed: false;
  models: DescribeModel[];
};

export type RunResult = {
  schemaVersion: 2;
  jobKey: string;
  modelCode: string;
  mode: string;
  stage: ResearchStage;
  inputRevision: string | number;
  engineLanguage: "rust";
  engineVersion: string;
  protocolVersion: 1;
  status: ResearchStatus;
  reasonCodes: string[];
  output: Record<string, unknown>;
  metrics: Record<string, unknown>;
  diagnostics: Record<string, unknown>;
  adoptionAllowed: false;
};

export type ProtocolError = {
  protocolVersion: 1;
  requestId: string;
  op: string;
  ok: false;
  errorCode: string;
  message: string;
};

export type ProtocolResponse =
  | { protocolVersion: 1; requestId: string; op: "describe"; ok: true; result: DescribeResult }
  | { protocolVersion: 1; requestId: string; op: "run"; ok: true; result: RunResult }
  | ProtocolError;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errorCode: string; message: string };

export type EvidenceDto = {
  participantKey: string;
  seriesKey: string;
  evidenceId: string;
  revision: number;
  occurredAtMs: number;
  availableAtMs: number;
  source: string;
  target: string;
  scale: string;
  value: number | null;
  taskId?: string | null;
  rubricVersion?: string;
  subdimension?: string;
  difficulty?: string;
  assistance?: string;
  independentContribution?: boolean;
  reviewStatus?: string;
  confidence?: number;
  factKey?: string;
  localDate?: string;
  deleted?: boolean;
};

export type PredictionTargetDto = {
  targetKey: string;
  participantKey?: string;
  seriesKey?: string;
  predictAtMs: number;
  targetFromMs: number;
  targetThroughMs: number;
  scale: "ordinal_0_4" | "binary";
};

export type FrozenPredictionDto = {
  targetKey: string;
  predictAtMs: number;
  targetFromMs: number;
  targetThroughMs: number;
  scale: "ordinal_0_4" | "binary";
  dimension?: string;
  probabilities: number[];
  baselineProbabilities?: number[];
};

export type LabelDto = {
  targetKey: string;
  actual: number;
  labelAvailableAtMs: number;
};

export type LockedOrdinalDto = {
  q?: number;
  rate?: number;
  discrimination: number;
  thresholds: [number, number, number, number];
  calibrated: boolean;
  configHash?: string;
};