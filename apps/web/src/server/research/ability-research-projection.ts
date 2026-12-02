import type { Prisma } from "@/generated/prisma/client";
import { validateRunResult, type RunResult } from "@stepmark/core/ai-native";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { readAbilityEvidenceSnapshot, type AbilityEvidenceSnapshot } from "./ability-research-repository";
import { ABILITY_CODES } from "./research-capabilities";

export type VolatilityResearchProjection = MeasurementResearchProjection & Readonly<{
  abilityCode: (typeof ABILITY_CODES)[number];
}>;

export type MeasurementResearchProjection = Readonly<{
  status: "pending" | "insufficient" | "ready" | "failed";
  modelCode: "ability-irt-research-v1";
  modelVersion: "0.1.0";
  adoptionAllowed: false;
  resultStatus?: RunResult["status"];
  reason?: string;
  lastError?: string;
  inputRevision?: string | number;
  engineVersion?: string;
  protocolVersion?: 1;
  schemaVersion?: 2;
  reasonCodes?: string[];
  output?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  diagnostics?: Record<string, unknown>;
  trace?: Readonly<{
    requestHash: string;
    responseHash: string;
    evidenceRevisionHash: string;
    engineVersion: string;
    engineSha256: string;
    protocolVersion: 1;
    schemaVersion: 2;
  }>;
}>;

type ProjectionDb = Pick<Prisma.TransactionClient, "modelFitJob" | "workEvidence" | "task">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInterval(value: unknown): value is [number, number] | null {
  return value === null || (Array.isArray(value) && value.length === 2 &&
    value.every((entry) => typeof entry === "number" && Number.isFinite(entry)));
}

/** Validate the fields exposed by the approved panel before returning Rust output. */
export function isMeasurementOutput(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !Array.isArray(value.abilities) || value.abilities.length !== 4) {
    return false;
  }
  const seen = new Set<string>();
  for (const entry of value.abilities) {
    if (!isRecord(entry) || typeof entry.abilityCode !== "string" ||
        !(ABILITY_CODES as readonly string[]).includes(entry.abilityCode) ||
        seen.has(entry.abilityCode)) return false;
    seen.add(entry.abilityCode);
    if (entry.level !== null && (typeof entry.level !== "number" || !Number.isFinite(entry.level)) ||
        typeof entry.evidenceCount !== "number" || typeof entry.independentTaskCount !== "number" ||
        typeof entry.assistedCount !== "number" || !isRecord(entry.scale) ||
        entry.scale.scaleVersion !== "behavior_ordinal_0_4" ||
        typeof entry.scale.calibrationStatus !== "string" || !isInterval(entry.scale.interval95) ||
        !isRecord(entry.researchEstimate) || entry.researchEstimate.theta !== null ||
        entry.researchEstimate.calibrationStatus !== entry.scale.calibrationStatus) return false;
  }
  return ABILITY_CODES.every((code) => seen.has(code));
}

function isVolatilityOutput(value: unknown, abilityCode: string): value is Record<string, unknown> {
  if (!isRecord(value) || value.seriesKey !== `ability.${abilityCode}` ||
      typeof value.distinctDays !== "number" || !Number.isSafeInteger(value.distinctDays) || value.distinctDays < 0 ||
      typeof value.observations !== "number" || !Number.isSafeInteger(value.observations) || value.observations < 0 ||
      typeof value.configHash !== "string" || !/^[0-9a-f]{64}$/u.test(value.configHash) ||
      typeof value.baselineLoss !== "number" || !Number.isFinite(value.baselineLoss) ||
      typeof value.candidateLoss !== "number" || !Number.isFinite(value.candidateLoss) ||
      !isInterval(value.improvement) || !isRecord(value.lockedParameters) ||
      typeof value.lockedParameters.q !== "number" || !Number.isFinite(value.lockedParameters.q) ||
      value.lockedParameters.q < 0 || value.selectedQ !== value.lockedParameters.q) return false;
  return !Array.isArray(value.improvement) || value.improvement[0]! <= value.improvement[1]!;
}

type ResearchJobRow = Prisma.ModelFitJobGetPayload<Record<never, never>>;
type VerifiedTrace = Readonly<{
  requestHash: string;
  responseHash: string;
  engineVersion: string;
  engineSha256: string;
  protocolVersion: 1;
  schemaVersion: 2;
}>;
type VerifiedResearchResult =
  | Readonly<{ kind: "valid"; result: RunResult; trace: VerifiedTrace }>
  | Readonly<{ kind: "stale" }>
  | Readonly<{ kind: "invalid" }>;

function verifiedTrace(job: ResearchJobRow, result: RunResult): VerifiedTrace | null {
  const { requestText, responseText, requestHash, responseHash, engineVersion, engineSha256 } = job;
  if (typeof requestText !== "string" || typeof responseText !== "string" ||
      typeof requestHash !== "string" || typeof responseHash !== "string" ||
      typeof engineVersion !== "string" || typeof engineSha256 !== "string" ||
      requestHash !== sha256Text(requestText) || responseHash !== sha256Text(responseText) ||
      !/^[0-9a-f]{64}$/u.test(engineSha256) ||
      job.protocolVersion !== 1 || job.schemaVersion !== 2 ||
      result.jobKey !== job.id || result.engineVersion !== engineVersion) return null;
  try {
    const request: unknown = JSON.parse(requestText);
    const response: unknown = JSON.parse(responseText);
    const payload = isRecord(request) && isRecord(request.payload) ? request.payload : null;
    const matches = isRecord(request) && request.protocolVersion === 1 && request.op === "run" &&
      isRecord(response) && response.protocolVersion === 1 && response.op === "run" &&
      response.ok === true && response.requestId === request.requestId &&
      payload !== null && payload.schemaVersion === 2 && payload.jobKey === result.jobKey &&
      payload.modelCode === result.modelCode && payload.mode === result.mode &&
      payload.stage === result.stage && payload.inputRevision === result.inputRevision &&
      canonicalJsonText(response.result) === canonicalJsonText(result);
    if (!matches) return null;
  } catch {
    return null;
  }
  return { requestHash, responseHash, engineVersion, engineSha256, protocolVersion: 1, schemaVersion: 2 };
}

function verifyPersistedResult(
  job: ResearchJobRow,
  snapshot: AbilityEvidenceSnapshot,
  expected: Readonly<{ mode: "measurement" | "volatility"; abilityCode?: string }>
): VerifiedResearchResult {
  const validated = validateRunResult(job.result);
  if (!validated.ok) return { kind: "invalid" };
  const result = validated.value;
  if (result.modelCode !== "ability-irt-research-v1" || result.mode !== expected.mode ||
      result.stage !== "select" || result.inputRevision !== snapshot.inputRevision ||
      result.adoptionAllowed !== false || job.modelVersion !== "ability-irt-research-v1@0.1.0" ||
      job.inputRevisionText !== snapshot.inputRevisionText ||
      job.evidenceRevisionHash !== snapshot.evidenceRevisionHash) return { kind: "stale" };
  const trace = verifiedTrace(job, result);
  if (!trace) return { kind: "invalid" };
  if (result.status === "OK" && (expected.mode === "measurement"
    ? !isMeasurementOutput(result.output)
    : !expected.abilityCode || !isVolatilityOutput(result.output, expected.abilityCode))) {
    return { kind: "invalid" };
  }
  return { kind: "valid", result, trace };
}

function absentProjection(
  status: MeasurementResearchProjection["status"],
  reason: string,
  lastError?: string
): MeasurementResearchProjection {
  return {
    status,
    reason,
    modelCode: "ability-irt-research-v1",
    modelVersion: "0.1.0",
    adoptionAllowed: false,
    ...(lastError ? { lastError } : {})
  };
}

/** Read-only projection: no native process is launched from this module. */
export async function readMeasurementResearchProjection(
  db: ProjectionDb,
  input: { userId: string; asOfMs: number }
): Promise<MeasurementResearchProjection> {
  const [snapshot, job] = await Promise.all([
    readAbilityEvidenceSnapshot(db, input),
    db.modelFitJob.findFirst({
      where: {
        userId: input.userId,
        subjectType: "ability",
        subjectId: "all",
        jobType: "ability_measurement",
        modelCode: "ability-dynamic-irt-v1"
      },
      orderBy: { updatedAt: "desc" }
    })
  ]);
  const evidenceRows = snapshot.abilities.reduce((total, ability) => total + ability.evidence.length, 0);
  if (!job) {
    return absentProjection(evidenceRows === 0 ? "insufficient" : "pending",
      evidenceRows === 0 ? "NO_EVIDENCE" : "RESEARCH_NOT_RUN");
  }
  if (job.status === "PENDING" || job.status === "CLAIMED") {
    return absentProjection("pending", "RESEARCH_PENDING");
  }
  if (job.status === "FAILED" || job.status === "CANCELLED" || job.status === "SKIPPED") {
    return absentProjection("failed", "RESEARCH_FAILED", job.lastError ?? "RESEARCH_FAILED");
  }
  const verified = verifyPersistedResult(job, snapshot, { mode: "measurement" });
  if (verified.kind === "invalid") return absentProjection("failed", "NATIVE_INVALID_RESPONSE");
  if (verified.kind === "stale") {
    return absentProjection("pending", "STALE_OR_MISMATCHED_RESEARCH_RESULT");
  }
  const result = verified.result;
  return {
    status: result.status === "OK" ? "ready" : result.status === "INSUFFICIENT" ? "insufficient" : "failed",
    resultStatus: result.status,
    modelCode: "ability-irt-research-v1",
    modelVersion: "0.1.0",
    inputRevision: result.inputRevision,
    engineVersion: result.engineVersion,
    protocolVersion: 1,
    schemaVersion: 2,
    adoptionAllowed: false,
    reasonCodes: result.reasonCodes,
    output: result.output,
    metrics: result.metrics,
    diagnostics: result.diagnostics,
    ...(result.status !== "OK" && result.status !== "INSUFFICIENT"
      ? { lastError: result.reasonCodes[0] ?? result.status }
      : {}),
    trace: {
      ...verified.trace,
      evidenceRevisionHash: snapshot.evidenceRevisionHash
    }
  };
}

/** Owner-scoped, persisted B06 volatility projections; no native work runs during reads. */
export async function readVolatilityResearchProjections(
  db: ProjectionDb,
  input: { userId: string; asOfMs: number }
): Promise<VolatilityResearchProjection[]> {
  const [snapshot, jobs] = await Promise.all([
    readAbilityEvidenceSnapshot(db, input),
    db.modelFitJob.findMany({
      where: {
        userId: input.userId,
        subjectType: "ability",
        subjectId: { in: [...ABILITY_CODES] },
        jobType: "ability_research",
        modelCode: "ability-dynamic-irt-v1"
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 100
    })
  ]);
  const latest = new Map<string, (typeof jobs)[number]>();
  for (const job of jobs) {
    if (!latest.has(job.subjectId)) latest.set(job.subjectId, job);
  }
  return ABILITY_CODES.map((abilityCode) => {
    const job = latest.get(abilityCode);
    const evidenceCount = snapshot.abilities.find((ability) => ability.abilityCode === abilityCode)
      ?.evidence.length ?? 0;
    if (!job) {
      return {
        ...absentProjection(
          evidenceCount === 0 ? "insufficient" : "pending",
          evidenceCount === 0 ? "NO_EVIDENCE" : "RESEARCH_NOT_RUN"
        ),
        abilityCode
      };
    }
    if (job.status === "PENDING" || job.status === "CLAIMED") {
      return {
        ...absentProjection("pending", "RESEARCH_PENDING"),
        abilityCode
      };
    }
    if (job.status === "FAILED" || job.status === "CANCELLED" || job.status === "SKIPPED") {
      return {
        ...absentProjection("failed", "RESEARCH_FAILED", job.lastError ?? "RESEARCH_FAILED"),
        abilityCode
      };
    }
    const verified = verifyPersistedResult(job, snapshot, { mode: "volatility", abilityCode });
    if (verified.kind === "invalid") {
      return {
        ...absentProjection("failed", "NATIVE_INVALID_RESPONSE"),
        abilityCode
      };
    }
    if (verified.kind === "stale") {
      return {
        ...absentProjection("pending", "STALE_OR_MISMATCHED_RESEARCH_RESULT"),
        abilityCode
      };
    }
    const result = verified.result;
    return {
      status: result.status === "OK" ? "ready" : result.status === "INSUFFICIENT" ? "insufficient" : "failed",
      resultStatus: result.status,
      modelCode: "ability-irt-research-v1",
      modelVersion: "0.1.0",
      abilityCode,
      inputRevision: result.inputRevision,
      engineVersion: result.engineVersion,
      protocolVersion: 1,
      schemaVersion: 2,
      adoptionAllowed: false,
      reasonCodes: result.reasonCodes,
      output: result.output,
      metrics: result.metrics,
      diagnostics: result.diagnostics,
      ...(result.status !== "OK" && result.status !== "INSUFFICIENT"
        ? { lastError: result.reasonCodes[0] ?? result.status }
        : {}),
      trace: {
        ...verified.trace,
        evidenceRevisionHash: snapshot.evidenceRevisionHash
      }
    };
  });
}
