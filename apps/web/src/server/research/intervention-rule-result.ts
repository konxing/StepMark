import { z } from "zod";
import { validateRunResult, type RunResult } from "@stepmark/core/ai-native";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { NativeExecutionTrace } from "../native/native-compute-port";
import { exactInterventionDecisionHashes } from "./intervention-rule-exact";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  interventionFeedbackContext,
  parseInterventionRuleJob,
  type InterventionActionableCandidate,
  type InterventionRuleDecideJob,
  type InterventionRuleJob
} from "./intervention-rule-input";
import {
  InterventionRuleUnavailable,
  interventionFeedbackDto,
  interventionJobScope,
  readInterventionFeedback,
  readInterventionRuleEvidence,
  requireInterventionAuthorization,
  requireInterventionHabit,
  requireLatestInterventionControl,
  type InterventionRepository
} from "./intervention-rule-repository";

export const interventionJobSelection = {
  id: true,
  userId: true,
  subjectId: true,
  status: true,
  result: true,
  inputPayload: true,
  requestedRevision: true,
  attempts: true,
  leaseToken: true,
  claimExpiresAt: true,
  cancelRequestedAt: true,
  createdAt: true,
  updatedAt: true,
  lastError: true,
  evidenceRevisionHash: true,
  inputRevisionText: true,
  requestHash: true,
  responseHash: true,
  requestText: true,
  responseText: true,
  modelVersion: true,
  engineVersion: true,
  engineSha256: true,
  protocolVersion: true,
  schemaVersion: true
} as const;
export type InterventionStoredJob = Prisma.ModelFitJobGetPayload<{
  select: typeof interventionJobSelection;
}>;

type Repository = InterventionRepository;
type NativeExecution = {
  purpose: string;
  result: RunResult;
  trace: NativeExecutionTrace;
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function invalid(code = "INTERVENTION_RESULT_UNVERIFIED"): never {
  throw new InterventionRuleUnavailable(code);
}

const decisionIdentitySchema = z.strictObject({
  decisionId: z.string().regex(/^[0-9a-f]{64}$/u),
  ownerKey: z.uuid(),
  goalRef: z.string().min(1),
  goalVersion: z.string().min(1),
  selectedCandidateId: z.enum([
    "task_decomposition",
    "difficulty_adjustment",
    "cue",
    "feedback",
    "rest",
    "replanning"
  ]),
  windowStartMs: z.int().nonnegative(),
  windowEndMs: z.int().nonnegative(),
  policyHash: z.string().regex(/^[0-9a-f]{64}$/u),
  policyVersion: z.literal(MODEL.policyVersion),
  policy: z.record(z.string(), z.unknown()),
  expectedProgress: z.number().nullable(),
  expectedUtility: z.number().nullable(),
  selectionBasis: z.enum(["rule_only", "history_shrunk", "rule_prior"]),
  rulePriorProgress: z.number(),
  burden: z.number(),
  risk: z.number()
});
export type InterventionDecisionIdentity = z.infer<typeof decisionIdentitySchema>;

/** Registry-independent B09 validation until the main agent adds the shared definition. */
export function validateStoredInterventionRuleJob(row: InterventionStoredJob) {
  if (row.status !== "DONE") invalid();
  const job = parseInterventionRuleJob(row.inputPayload);
  const outcome = record(row.result);
  const expectedKeys = [
    "kind",
    "modelCode",
    "modelVersion",
    "mode",
    "inputRevision",
    "inputRevisionText",
    "inputRevisionHash",
    "adoptionAllowed",
    "executions"
  ]
    .sort()
    .join(",");
  if (!outcome || Object.keys(outcome).sort().join(",") !== expectedKeys) invalid();
  if (
    outcome.kind !== "native_research_batch" ||
    outcome.modelCode !== MODEL.code ||
    outcome.modelVersion !== MODEL.version ||
    outcome.mode !== MODEL.mode ||
    outcome.adoptionAllowed !== false ||
    typeof outcome.inputRevisionText !== "string" ||
    typeof outcome.inputRevisionHash !== "string" ||
    outcome.inputRevisionHash !== sha256Text(outcome.inputRevisionText) ||
    outcome.inputRevision !== `sha256:${outcome.inputRevisionHash}` ||
    !Array.isArray(outcome.executions) ||
    outcome.executions.length !== 1
  )
    invalid();
  const execution = record(outcome.executions[0]);
  const validated = validateRunResult(execution?.result);
  if (!execution || !validated.ok) invalid();
  const result = validated.value;
  const trace = record(execution.trace);
  if (
    execution.purpose !== job.stage ||
    result.stage !== job.stage ||
    result.jobKey !== row.id ||
    result.modelCode !== MODEL.code ||
    result.mode !== MODEL.mode ||
    result.inputRevision !== outcome.inputRevision ||
    result.adoptionAllowed !== false ||
    !trace ||
    trace.protocolVersion !== 1 ||
    trace.schemaVersion !== 2 ||
    trace.requestHash !== sha256Text(String(trace.requestText)) ||
    trace.responseHash !== sha256Text(String(trace.responseText)) ||
    trace.engineVersion !== result.engineVersion ||
    typeof trace.engineSha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(trace.engineSha256)
  )
    invalid();
  try {
    const request = record(JSON.parse(String(trace.requestText)));
    const response = record(JSON.parse(String(trace.responseText)));
    const payload = record(request?.payload);
    if (
      !request ||
      request.protocolVersion !== 1 ||
      request.op !== "run" ||
      !response ||
      response.protocolVersion !== 1 ||
      response.op !== "run" ||
      response.ok !== true ||
      response.requestId !== request.requestId ||
      !payload ||
      payload.jobKey !== row.id ||
      payload.modelCode !== MODEL.code ||
      payload.mode !== MODEL.mode ||
      payload.stage !== job.stage ||
      payload.inputRevision !== outcome.inputRevision ||
      canonicalJsonText(response.result) !== canonicalJsonText(result)
    )
      invalid();
  } catch (error) {
    if (error instanceof InterventionRuleUnavailable) throw error;
    invalid();
  }
  if (
    row.requestHash !== trace.requestHash ||
    row.responseHash !== trace.responseHash ||
    row.requestText !== trace.requestText ||
    row.responseText !== trace.responseText ||
    row.evidenceRevisionHash !== outcome.inputRevisionHash ||
    row.inputRevisionText !== outcome.inputRevisionText ||
    row.modelVersion !== `${MODEL.code}@${MODEL.version}` ||
    row.engineVersion !== trace.engineVersion ||
    row.engineSha256 !== trace.engineSha256 ||
    row.protocolVersion !== 1 ||
    row.schemaVersion !== 2
  )
    invalid();
  return { job, outcome, first: execution as unknown as NativeExecution, result };
}

export function frozenInterventionDecision(
  row: InterventionStoredJob,
  verified?: ReturnType<typeof validateStoredInterventionRuleJob>
) {
  const checked = verified ?? validateStoredInterventionRuleJob(row);
  const job = checked.job;
  if (job.stage !== "decide") invalid("INTERVENTION_DECISION_UNAVAILABLE");
  const output = checked.result.output;
  if (checked.result.status !== "OK" || output.decision !== "recommend") {
    invalid("INTERVENTION_DECISION_UNAVAILABLE");
  }
  const parsed = decisionIdentitySchema.safeParse(output.decisionIdentity);
  if (!parsed.success) invalid("INTERVENTION_DECISION_INVALID");
  const decision = parsed.data;
  const policy = decision.policy;
  if (
    policy.model !== MODEL.code ||
    policy.policyVersion !== MODEL.policyVersion ||
    policy.windowDays !== job.decisionWindowDays
  )
    invalid("INTERVENTION_DECISION_INVALID");
  const decisionCore = {
    ownerKey: decision.ownerKey,
    goalRef: decision.goalRef,
    goalVersion: decision.goalVersion,
    selectedCandidateId: decision.selectedCandidateId,
    windowStartMs: decision.windowStartMs,
    windowEndMs: decision.windowEndMs,
    policyHash: decision.policyHash,
    policyVersion: decision.policyVersion
  };
  const exactHashes = exactInterventionDecisionHashes(checked.first.trace, {
    version: checked.first.trace.engineVersion,
    sha256: checked.first.trace.engineSha256
  });
  const request = record(JSON.parse(checked.first.trace.requestText));
  const payload = record(request?.payload);
  const nativeInput = record(payload?.input);
  if (
    decision.policyHash !== exactHashes.policyHash ||
    decision.decisionId !== exactHashes.decisionId ||
    decision.decisionId !== sha256Text(canonicalJsonText(decisionCore)) ||
    decision.ownerKey !== row.userId ||
    decision.goalRef !== (job.goalId ?? "none") ||
    decision.goalVersion !== job.goalVersion ||
    decision.windowStartMs !== job.authorizedAtMs ||
    decision.windowEndMs !== job.authorizedAtMs + job.decisionWindowDays * 86_400_000 ||
    output.selectedCandidateId !== decision.selectedCandidateId ||
    output.selectionBasis !== decision.selectionBasis ||
    output.windowStartMs !== decision.windowStartMs ||
    output.windowEndMs !== decision.windowEndMs ||
    output.adoptionAllowed !== false ||
    nativeInput?.ownerKey !== row.userId ||
    payload?.dataOrigin === undefined
  )
    invalid("INTERVENTION_DECISION_INVALID");
  return {
    jobId: row.id,
    row,
    job,
    decision,
    issuedAtMs: row.updatedAt.getTime(),
    responseHash: checked.first.trace.responseHash,
    engineSha256: checked.first.trace.engineSha256,
    engineVersion: checked.first.trace.engineVersion,
    dataOrigin: payload.dataOrigin as "synthetic" | "authorized_product_sample",
    nativeInput: nativeInput as Record<string, unknown>,
    checked
  };
}

export async function readFrozenInterventionRuleDecision(
  db: Pick<Repository, "modelFitJob">,
  ownerId: string,
  habitId: string,
  jobId: string
) {
  const row = await db.modelFitJob.findFirst({
    where: { ...interventionJobScope(ownerId, habitId), id: jobId },
    select: interventionJobSelection
  });
  if (!row) throw new InterventionRuleUnavailable("INTERVENTION_DECISION_NOT_FOUND");
  return frozenInterventionDecision(row);
}

const INTERVENTION_RULE_LIMITATIONS = [
  "研究结果仅用于低风险自我支持，不构成因果或医疗结论。",
  "建议可由用户拒绝，不会自动执行任务、修改计划或发送外部消息。"
] as const;

const suggestions: Record<InterventionActionableCandidate, string> = {
  task_decomposition: "如果你愿意，可以把下一步拆成更小的一步；你可以跳过或拒绝。",
  difficulty_adjustment: "如果你愿意，可以暂时降低这一步的难度；你可以跳过或拒绝。",
  cue: "如果你愿意，可以为这一步选择一个明确提示；不会自动发送提醒。",
  feedback: "如果你愿意，可以在尝试后记录一条本人反馈；你可以拒绝。",
  rest: "如果你愿意，可以先休息，之后再决定是否继续；不会安排任务。",
  replanning: "如果你愿意，可以重新检查计划；本建议不会修改目标或计划。"
};

function unavailableBase(
  ownerId: string,
  habitId: string,
  reason: string,
  jobId: string | null = null
) {
  return {
    jobId,
    ownerId,
    habitId,
    modelCode: MODEL.code,
    modelVersion: MODEL.version,
    jobType: MODEL.jobType,
    subjectType: MODEL.subjectType,
    stage: "decide" as const,
    targetRef: null,
    status: "UNAVAILABLE" as const,
    reasonCodes: [reason],
    researchStatus: "RESEARCH" as const,
    limitations: INTERVENTION_RULE_LIMITATIONS,
    adoptionAllowed: false as const,
    causalClaim: false as const,
    externalActionsExecuted: false as const,
    decision: null,
    score: { status: "UNAVAILABLE" as const, reasonCodes: [reason], metrics: null }
  };
}

function safeJobReason(row: InterventionStoredJob) {
  return row.lastError &&
    /^(?:INTERVENTION_[A-Z0-9_]+|NATIVE_[A-Z0-9_]+|ASSISTANT_RESEARCH_[A-Z0-9_]+|cancelled_by_owner)$/u.test(
      row.lastError
    )
    ? row.lastError
    : "INTERVENTION_RESULT_PENDING";
}

function scoreMetrics(output: Record<string, unknown>) {
  if (
    output.causalClaim !== false ||
    typeof output.decisionId !== "string" ||
    typeof output.feedbackCount !== "number" ||
    typeof output.refusals !== "number" ||
    !Array.isArray(output.feedbackIds)
  )
    invalid("INTERVENTION_SCORE_INVALID");
  return {
    decisionId: output.decisionId,
    feedbackCount: output.feedbackCount,
    refusals: output.refusals,
    meanProgress: typeof output.meanProgress === "number" ? output.meanProgress : null,
    meanBurden: typeof output.meanBurden === "number" ? output.meanBurden : null,
    realizedUtility: typeof output.realizedUtility === "number" ? output.realizedUtility : null,
    expectedUtility: typeof output.expectedUtility === "number" ? output.expectedUtility : null,
    utilityInterval95: output.utilityInterval95 ?? null,
    causalClaim: false as const,
    observationalNote: "闭合反馈仅描述该候选窗口，不识别因果效果。"
  };
}

/** Owner projection: no raw evidence, native traces, policy catalog, or owner key is exposed. */
export async function readInterventionRuleProjection(
  db: Repository,
  ownerId: string,
  habitId: string,
  decisionJobId?: string,
  nowMs = Date.now()
) {
  await requireInterventionHabit(db, { ownerId, habitId });
  const scope = interventionJobScope(ownerId, habitId);
  const row = await db.modelFitJob.findFirst({
    where: {
      ...scope,
      inputPayload: { path: ["stage"], equals: "decide" },
      ...(decisionJobId ? { id: decisionJobId } : {})
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: interventionJobSelection
  });
  if (!row) return unavailableBase(ownerId, habitId, "INTERVENTION_DECISION_UNAVAILABLE");
  const job = parseInterventionRuleJob(row.inputPayload);
  if (job.stage !== "decide")
    return unavailableBase(ownerId, habitId, "INTERVENTION_RESULT_UNVERIFIED", row.id);
  const targetRef = job.goalId === null ? null : `${job.goalId}@revision-${job.goalRevision}`;
  const base = {
    jobId: row.id,
    ownerId,
    habitId,
    modelCode: MODEL.code,
    modelVersion: MODEL.version,
    jobType: MODEL.jobType,
    subjectType: MODEL.subjectType,
    stage: "decide" as const,
    targetRef,
    researchStatus: "RESEARCH" as const,
    limitations: INTERVENTION_RULE_LIMITATIONS,
    adoptionAllowed: false as const,
    causalClaim: false as const,
    externalActionsExecuted: false as const
  };
  const unavailable = (reason: string) => ({
    ...base,
    status: "UNAVAILABLE" as const,
    reasonCodes: [reason],
    decision: null,
    score: { status: "UNAVAILABLE" as const, reasonCodes: [reason], metrics: null }
  });
  try {
    await requireInterventionAuthorization(db, ownerId, job.authorizedAtMs);
    await requireLatestInterventionControl(db, {
      ownerId,
      habitId,
      goalId: job.goalId,
      controlEvidenceId: job.controlEvidenceId,
      controlRevision: job.controlRevision
    });
    const evidence = await readInterventionRuleEvidence(db, {
      ownerId,
      habitId,
      goalId: job.goalId,
      controlEvidenceId: job.controlEvidenceId,
      decisionWindowDays: job.decisionWindowDays,
      asOfMs: job.authorizedAtMs
    });
    if (
      evidence.goal.id !== job.goalId ||
      evidence.goal.revision !== job.goalRevision ||
      evidence.goal.status !== job.goalStatus ||
      evidence.goal.version !== job.goalVersion
    )
      throw new InterventionRuleUnavailable("INTERVENTION_GOAL_STALE");
    if (evidence.evidenceDigest !== job.evidenceDigest) {
      throw new InterventionRuleUnavailable("INTERVENTION_EVIDENCE_STALE");
    }
    if (row.status !== "DONE") {
      const reason = safeJobReason(row);
      return {
        ...base,
        status: row.status,
        reasonCodes: [reason],
        decision: null,
        score: { status: "UNAVAILABLE" as const, reasonCodes: [reason], metrics: null }
      };
    }
    const checked = validateStoredInterventionRuleJob(row);
    if (checked.result.status !== "OK") {
      return {
        ...base,
        status: checked.result.status,
        reasonCodes: checked.result.reasonCodes,
        decision: null,
        score: {
          status: "UNAVAILABLE" as const,
          reasonCodes: checked.result.reasonCodes.length
            ? checked.result.reasonCodes
            : ["INTERVENTION_DECISION_UNAVAILABLE"],
          metrics: null
        }
      };
    }
    const output = checked.result.output;
    if (output.decision === "no_action") {
      if (
        output.selectedCandidateId !== null ||
        output.adoptionAllowed !== false ||
        typeof output.reasonCode !== "string"
      ) {
        invalid("INTERVENTION_DECISION_INVALID");
      }
      return {
        ...base,
        status: "OK" as const,
        reasonCodes: [output.reasonCode],
        decision: {
          decision: "no_action" as const,
          reasonCode: output.reasonCode,
          selectedCandidateId: null,
          suggestion: null,
          available: false,
          availabilityReasons: [output.reasonCode]
        },
        score: {
          status: "UNAVAILABLE" as const,
          reasonCodes: ["NO_ACTION_NOT_SCORABLE"],
          metrics: null
        }
      };
    }
    const frozen = frozenInterventionDecision(row, checked);
    const refusalRow = await db.workEvidence.findFirst({
      where: {
        userId: ownerId,
        domain: "habit_intervention",
        modelId: MODEL.code,
        reviewStatus: { in: ["user_confirmed", "system_verified"] },
        AND: [
          { context: { path: ["decisionJobId"], equals: row.id } },
          { context: { path: ["kind"], equals: "refusal" } }
        ]
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, context: true }
    });
    if (refusalRow) {
      const refusal = interventionFeedbackContext.safeParse(refusalRow.context);
      if (
        !refusal.success ||
        refusal.data.decisionId !== frozen.decision.decisionId ||
        refusal.data.candidateId !== frozen.decision.selectedCandidateId ||
        refusal.data.workflowId !== job.workflowId ||
        refusal.data.workflowRevision !== job.workflowRevision
      ) {
        invalid("INTERVENTION_RESULT_IDENTITY_MISMATCH");
      }
    }
    const withinWindow =
      nowMs >= frozen.decision.windowStartMs && nowMs <= frozen.decision.windowEndMs;
    const available = withinWindow && !refusalRow;
    const availabilityReasons =
      nowMs > frozen.decision.windowEndMs
        ? ["INTERVENTION_WINDOW_CLOSED"]
        : nowMs < frozen.decision.windowStartMs
          ? ["INTERVENTION_NOT_YET_VALID"]
          : refusalRow
            ? ["USER_REFUSED_CANDIDATE"]
            : [];
    const { ownerKey: _ownerKey, policy: _policy, ...publicIdentity } = frozen.decision;
    const decision = {
      decision: "recommend" as const,
      ...publicIdentity,
      available,
      availabilityReasons,
      suggestion: available ? suggestions[frozen.decision.selectedCandidateId] : null
    };
    const scoreJob = await db.modelFitJob.findFirst({
      where: { ...scope, inputPayload: { path: ["decisionJobId"], equals: row.id } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: interventionJobSelection
    });
    let score: {
      status: string;
      reasonCodes: string[];
      metrics: ReturnType<typeof scoreMetrics> | null;
    } = {
      status: "UNAVAILABLE",
      reasonCodes: [available ? "INTERVENTION_OUTCOME_WINDOW_OPEN" : "NO_CLOSED_PROGRESS_FEEDBACK"],
      metrics: null
    };
    if (scoreJob) {
      const scoreInput = parseInterventionRuleJob(scoreJob.inputPayload);
      if (
        scoreInput.stage !== "score" ||
        scoreInput.decisionJobId !== row.id ||
        scoreInput.decisionRevision !== row.requestedRevision ||
        scoreInput.decisionResponseHash !== frozen.responseHash ||
        scoreInput.decisionEngineSha256 !== frozen.engineSha256 ||
        scoreInput.decisionEngineVersion !== frozen.engineVersion ||
        scoreInput.workflowId !== job.workflowId ||
        scoreInput.workflowRevision !== job.workflowRevision
      )
        invalid("INTERVENTION_RESULT_IDENTITY_MISMATCH");
      if (scoreJob.status !== "DONE") {
        score = { status: scoreJob.status, reasonCodes: [safeJobReason(scoreJob)], metrics: null };
      } else {
        const scored = validateStoredInterventionRuleJob(scoreJob);
        const scoreOutput = record(scored.result.output);
        const scoreRequest = record(JSON.parse(scored.first.trace.requestText));
        const payload = record(scoreRequest?.payload);
        const nativeInput = record(payload?.input);
        if (
          !scoreOutput ||
          !nativeInput ||
          scored.first.trace.engineSha256 !== frozen.engineSha256 ||
          scored.first.trace.engineVersion !== frozen.engineVersion ||
          canonicalJsonText(nativeInput.decision) !== canonicalJsonText(frozen.decision) ||
          scoreOutput.decisionId !== frozen.decision.decisionId ||
          scoreOutput.causalClaim !== false
        )
          invalid("INTERVENTION_RESULT_IDENTITY_MISMATCH");
        let stale = false;
        try {
          const ids = scoreInput.feedback.map((entry) => entry.evidenceId);
          const feedbackRows = await readInterventionFeedback(db, {
            ownerId,
            habitId,
            feedbackIds: ids
          });
          const nativeRows = Array.isArray(nativeInput.feedback) ? nativeInput.feedback : [];
          stale = feedbackRows.some(({ row, feedback }) => {
            const expected = scoreInput.feedback.find((entry) => entry.evidenceId === row.id);
            const native = record(nativeRows.find((value) => record(value)?.feedbackId === row.id));
            return (
              !expected ||
              expected.revision !== row.revision ||
              !feedback.closed ||
              !native ||
              canonicalJsonText(native) !==
                canonicalJsonText(interventionFeedbackDto(row, ownerId, feedback))
            );
          });
        } catch (error) {
          if (!(error instanceof InterventionRuleUnavailable)) throw error;
          stale = true;
        }
        if (stale) return unavailable("INTERVENTION_OUTCOME_STALE");
        if (scored.result.status !== "OK") {
          score = {
            status: scored.result.status,
            reasonCodes: scored.result.reasonCodes.length
              ? scored.result.reasonCodes
              : ["NO_CLOSED_PROGRESS_FEEDBACK"],
            metrics: null
          };
        } else {
          score = {
            status: "OK",
            reasonCodes: scored.result.reasonCodes,
            metrics: scoreMetrics(scoreOutput)
          };
        }
      }
    }
    return {
      ...base,
      status: "OK" as const,
      reasonCodes: checked.result.reasonCodes,
      decision,
      score
    };
  } catch (error) {
    if (error instanceof InterventionRuleUnavailable) return unavailable(error.code);
    if (error instanceof Error && error.message === "INTERVENTION_INPUT_INVALID") {
      return unavailable("INTERVENTION_RESULT_UNVERIFIED");
    }
    throw error;
  }
}

/** Deterministic AI-facing projection; it can read feedback but cannot mint an outcome label. */
export async function readInterventionRuleAiProjection(
  db: Repository,
  ownerId: string,
  habitId: string,
  decisionJobId?: string
) {
  const projected = await readInterventionRuleProjection(db, ownerId, habitId, decisionJobId);
  const text =
    projected.status !== "OK"
      ? `当前建议不可用：${projected.reasonCodes.join(",")}`
      : projected.decision?.decision === "recommend"
        ? (projected.decision.suggestion ??
          (projected.decision.availabilityReasons.includes("USER_REFUSED_CANDIDATE")
            ? "用户已拒绝该候选；不会继续建议或执行。"
            : "窗口已闭合；只保留历史建议与独立反馈评分。"))
        : "当前不采取行动。";
  return { ...projected, text };
}

export function interventionDecisionJobPayload(
  job: InterventionRuleJob
): InterventionRuleDecideJob {
  if (job.stage !== "decide") invalid("INTERVENTION_INPUT_INVALID");
  return job;
}
