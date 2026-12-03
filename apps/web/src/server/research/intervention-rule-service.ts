import { canonicalJsonText, sha256Text } from "../evidence-trace";
import {
  executeResearchStage,
  type NativeResearchBatchOutcome,
  type NativeResearchExecution,
  type ResearchNativeRuntime
} from "./native-research-outcome";
import { supportsResearchCapability } from "./research-capabilities";
import { executeExactInterventionScore } from "./intervention-rule-exact";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  parseInterventionRuleJob,
  type InterventionRuleJob,
  type InterventionRuleScoreJob
} from "./intervention-rule-input";
import {
  InterventionRuleUnavailable,
  interventionFeedbackDto,
  interventionJobScope,
  readInterventionFeedback,
  readInterventionRuleEvidence,
  requireInterventionAuthorization,
  requireLatestInterventionControl,
  type InterventionRepository
} from "./intervention-rule-repository";
import {
  frozenInterventionDecision,
  interventionJobSelection,
  readFrozenInterventionRuleDecision,
  validateStoredInterventionRuleJob
} from "./intervention-rule-result";

type Scope = { ownerId: string; habitId: string };
type RunInput = Scope & { job: InterventionRuleJob; jobId: string; asOfMs: number };

export async function readInterventionRuleStudy(
  db: InterventionRepository,
  input: Scope & {
    goalId: string | null;
    controlEvidenceId: string;
    decisionWindowDays: number;
    asOfMs: number;
  }
) {
  const evidence = await readInterventionRuleEvidence(db, input);
  const scoreRows = await db.modelFitJob.findMany({
    where: {
      ...interventionJobScope(input.ownerId, input.habitId),
      status: "DONE",
      inputPayload: { path: ["stage"], equals: "score" },
      createdAt: { lte: new Date(input.asOfMs) }
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 101,
    select: interventionJobSelection
  });
  if (scoreRows.length > 100)
    throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_BUDGET_EXCEEDED");
  const validatedScores: Array<{
    job: InterventionRuleScoreJob;
    output: Record<string, unknown> & { feedbackIds: unknown[] };
    nativeFeedback: unknown[];
  }> = [];
  const feedbackIds = new Set<string>();
  for (const row of scoreRows) {
    const checked = validateStoredInterventionRuleJob(row);
    const scoreJob = checked.job;
    if (scoreJob.stage !== "score" || checked.result.status !== "OK") continue;
    const frozen = await readFrozenInterventionRuleDecision(
      db,
      input.ownerId,
      input.habitId,
      scoreJob.decisionJobId
    );
    if (
      scoreJob.decisionRevision !== frozen.row.requestedRevision ||
      scoreJob.decisionResponseHash !== frozen.responseHash ||
      scoreJob.decisionEngineSha256 !== frozen.engineSha256 ||
      scoreJob.decisionEngineVersion !== frozen.engineVersion ||
      scoreJob.workflowId !== frozen.job.workflowId ||
      scoreJob.workflowRevision !== frozen.job.workflowRevision
    )
      throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_UNVERIFIED");
    if (frozen.job.goalVersion !== evidence.goal.version) continue;
    const request = JSON.parse(checked.first.trace.requestText) as any;
    const nativeInput = request.payload.input;
    const output = checked.result.output;
    if (
      output.causalClaim !== false ||
      !Array.isArray(output.feedbackIds) ||
      canonicalJsonText(nativeInput.decision) !== canonicalJsonText(frozen.decision) ||
      !Array.isArray(nativeInput.feedback)
    )
      throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_UNVERIFIED");
    for (const id of output.feedbackIds) {
      if (typeof id !== "string")
        throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_UNVERIFIED");
      feedbackIds.add(id);
    }
    validatedScores.push({
      job: scoreJob,
      output: { ...output, feedbackIds: [...output.feedbackIds] },
      nativeFeedback: nativeInput.feedback
    });
  }
  const feedbackRows = await readInterventionFeedback(db, {
    ...input,
    feedbackIds: [...feedbackIds]
  });
  const feedbackById = new Map(feedbackRows.map((entry) => [entry.row.id, entry]));
  const history: Record<string, unknown>[] = [];
  for (const score of validatedScores) {
    const expectedIds = new Set(score.job.feedback.map((entry) => entry.evidenceId));
    for (const id of score.output.feedbackIds) {
      if (typeof id !== "string" || !expectedIds.has(id)) {
        throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_UNVERIFIED");
      }
      const entry = feedbackById.get(id);
      if (!entry) throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_STALE");
      const expectedRevision = score.job.feedback.find((row) => row.evidenceId === id)?.revision;
      const native = score.nativeFeedback.find((row: any) => row.feedbackId === id);
      if (
        entry.row.revision !== expectedRevision ||
        !entry.feedback.closed ||
        canonicalJsonText(native) !==
          canonicalJsonText(interventionFeedbackDto(entry.row, input.ownerId, entry.feedback)) ||
        entry.feedback.goalVersion !== evidence.goal.version
      )
        throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_STALE");
      if (entry.feedback.kind !== "progress") continue;
      history.push({
        feedbackId: id,
        candidateId: entry.feedback.candidateId,
        ownerKey: input.ownerId,
        goalVersion: entry.feedback.goalVersion,
        closed: true,
        independent: true,
        availableAtMs: entry.feedback.availableAtMs,
        value: entry.feedback.value!,
        ...(entry.feedback.burden === undefined ? {} : { burden: entry.feedback.burden }),
        source: entry.feedback.source
      });
    }
  }
  history.sort(
    (a, b) =>
      Number(a.availableAtMs) - Number(b.availableAtMs) ||
      String(a.feedbackId).localeCompare(String(b.feedbackId))
  );
  return {
    ...evidence,
    native: {
      ownerKey: input.ownerId,
      ...evidence.native,
      history
    },
    historyDigest: sha256Text(canonicalJsonText(history))
  };
}

export async function assertInterventionDecideCurrent(
  db: InterventionRepository,
  input: Scope & { job: Extract<InterventionRuleJob, { stage: "decide" }> }
) {
  const { job } = input;
  await requireInterventionAuthorization(db, input.ownerId, job.authorizedAtMs);
  await requireLatestInterventionControl(db, {
    ...input,
    goalId: job.goalId,
    controlEvidenceId: job.controlEvidenceId,
    controlRevision: job.controlRevision
  });
  const study = await readInterventionRuleStudy(db, {
    ...input,
    goalId: job.goalId,
    controlEvidenceId: job.controlEvidenceId,
    decisionWindowDays: job.decisionWindowDays,
    asOfMs: job.authorizedAtMs
  });
  if (
    study.goal.id !== job.goalId ||
    study.goal.revision !== job.goalRevision ||
    study.goal.status !== job.goalStatus ||
    study.goal.version !== job.goalVersion ||
    study.control.revision !== job.controlRevision
  )
    throw new InterventionRuleUnavailable("INTERVENTION_GOAL_STALE");
  if (study.evidenceDigest !== job.evidenceDigest) {
    throw new InterventionRuleUnavailable("INTERVENTION_EVIDENCE_STALE");
  }
  if (study.historyDigest !== job.historyDigest) {
    throw new InterventionRuleUnavailable("INTERVENTION_HISTORY_STALE");
  }
  return study;
}

export async function readScorableInterventionRuleDecision(
  db: InterventionRepository,
  input: Scope & { decisionJobId: string; asOfMs: number }
) {
  const frozen = await readFrozenInterventionRuleDecision(
    db,
    input.ownerId,
    input.habitId,
    input.decisionJobId
  );
  await assertInterventionDecideCurrent(db, { ...input, job: frozen.job });
  if (input.asOfMs <= frozen.decision.windowEndMs) {
    throw new InterventionRuleUnavailable("INTERVENTION_OUTCOME_WINDOW_OPEN");
  }
  return frozen;
}

function stageContext(jobId: string, revision: Record<string, unknown>) {
  const inputRevisionText = canonicalJsonText({
    format: "stepmark-intervention-rule-v1",
    ...revision
  });
  const inputRevisionHash = sha256Text(inputRevisionText);
  return {
    reference: {
      jobId,
      modelCode: MODEL.code,
      mode: MODEL.mode,
      inputRevision: `sha256:${inputRevisionHash}`
    },
    outcome: {
      kind: "native_research_batch",
      modelCode: MODEL.code,
      mode: MODEL.mode,
      modelVersion: MODEL.version,
      adoptionAllowed: false,
      inputRevision: `sha256:${inputRevisionHash}`,
      inputRevisionHash,
      inputRevisionText,
      executions: [] as NativeResearchExecution[]
    } as const
  };
}

async function requireInterventionCapability(runtime: ResearchNativeRuntime) {
  if (!runtime?.native || !runtime.control)
    throw new InterventionRuleUnavailable("INTERVENTION_ENGINE_UNAVAILABLE");
  const described = await runtime.native.describe();
  if (
    !supportsResearchCapability(described, {
      modelCode: MODEL.code,
      modelVersion: MODEL.version,
      mode: MODEL.mode,
      stages: MODEL.stages
    })
  )
    throw new InterventionRuleUnavailable("INTERVENTION_ENGINE_UNAVAILABLE");
}

export function readInterventionRuleScoreFeedback(
  db: InterventionRepository,
  input: Scope & {
    frozen: Awaited<ReturnType<typeof readScorableInterventionRuleDecision>>;
    feedback: InterventionRuleScoreJob["feedback"];
  }
) {
  return readInterventionFeedback(db, {
    ...input,
    feedbackIds: input.feedback.map((entry) => entry.evidenceId)
  }).then((rows) =>
    rows.map(({ row, feedback }) => {
      const expected = input.feedback.find((entry) => entry.evidenceId === row.id)!;
      if (
        row.revision !== expected.revision ||
        !feedback.closed ||
        feedback.decisionJobId !== input.frozen.jobId ||
        feedback.decisionRevision !== input.frozen.job.workflowRevision ||
        feedback.workflowId !== input.frozen.job.workflowId ||
        feedback.workflowRevision !== input.frozen.job.workflowRevision ||
        feedback.decisionId !== input.frozen.decision.decisionId ||
        feedback.candidateId !== input.frozen.decision.selectedCandidateId ||
        feedback.goalId !== input.frozen.job.goalId ||
        feedback.goalVersion !== input.frozen.job.goalVersion ||
        feedback.availableAtMs <= input.frozen.issuedAtMs ||
        feedback.availableAtMs < input.frozen.decision.windowStartMs ||
        feedback.availableAtMs > input.frozen.decision.windowEndMs
      )
        throw new InterventionRuleUnavailable("INTERVENTION_FEEDBACK_STALE");
      return interventionFeedbackDto(row, input.ownerId, feedback);
    })
  );
}

export async function assertInterventionScoreCurrent(
  db: InterventionRepository,
  input: Scope & { job: InterventionRuleScoreJob; asOfMs: number }
) {
  const { job } = input;
  await requireInterventionAuthorization(db, input.ownerId, job.authorizedAtMs);
  const frozen = await readScorableInterventionRuleDecision(db, {
    ...input,
    decisionJobId: job.decisionJobId,
    asOfMs: input.asOfMs
  });
  if (
    job.decisionRevision !== frozen.row.requestedRevision ||
    job.decisionResponseHash !== frozen.responseHash ||
    job.decisionEngineSha256 !== frozen.engineSha256 ||
    job.decisionEngineVersion !== frozen.engineVersion ||
    job.workflowId !== frozen.job.workflowId ||
    job.workflowRevision !== frozen.job.workflowRevision
  )
    throw new InterventionRuleUnavailable("INTERVENTION_SCORE_INPUT_STALE");
  const feedback = readInterventionRuleScoreFeedback(db, {
    ...input,
    frozen,
    feedback: job.feedback
  });
  const resolved = await feedback;
  if (sha256Text(canonicalJsonText(resolved)) !== job.feedbackDigest) {
    throw new InterventionRuleUnavailable("INTERVENTION_SCORE_INPUT_STALE");
  }
  return { frozen, feedback: resolved };
}

export async function runInterventionRule(
  db: InterventionRepository,
  input: RunInput,
  runtime: ResearchNativeRuntime
): Promise<NativeResearchBatchOutcome> {
  const { job } = input;
  if (job.authorizedAtMs > input.asOfMs) {
    throw new InterventionRuleUnavailable("INTERVENTION_AUTHORIZATION_NOT_YET_VALID");
  }
  if (job.stage === "decide") {
    const study = await assertInterventionDecideCurrent(
      db,
      input as RunInput & { job: Extract<InterventionRuleJob, { stage: "decide" }> }
    );
    await requireInterventionCapability(runtime);
    const stage = stageContext(input.jobId, {
      stage: "decide",
      workflowId: job.workflowId,
      workflowRevision: job.workflowRevision,
      goalId: job.goalId,
      goalRevision: job.goalRevision,
      controlEvidenceId: job.controlEvidenceId,
      controlRevision: job.controlRevision,
      evidenceDigest: job.evidenceDigest,
      historyDigest: job.historyDigest,
      input: study.native
    });
    const decided = await executeResearchStage(runtime, {
      ...stage.reference,
      stage: "decide",
      purpose: "decide",
      asOfMs: job.authorizedAtMs,
      dataOrigin: study.dataOrigin,
      input: study.native
    });
    if (
      decided.result.status === "OK" &&
      !["recommend", "no_action"].includes(String(decided.result.output.decision))
    )
      throw new InterventionRuleUnavailable("INTERVENTION_DECISION_INVALID");
    stage.outcome.executions.push(decided);
    return stage.outcome;
  }
  const { frozen, feedback } = await assertInterventionScoreCurrent(
    db,
    input as RunInput & { job: InterventionRuleScoreJob }
  );
  await requireInterventionCapability(runtime);
  const stage = stageContext(input.jobId, {
    stage: "score",
    workflowId: job.workflowId,
    workflowRevision: job.workflowRevision,
    decisionJobId: job.decisionJobId,
    decisionRevision: job.decisionRevision,
    decisionResponseHash: job.decisionResponseHash,
    feedbackDigest: job.feedbackDigest,
    decision: frozen.decision,
    feedback
  });
  const scored = await executeExactInterventionScore(runtime, {
    jobId: input.jobId,
    inputRevision: stage.reference.inputRevision,
    asOfMs: input.asOfMs,
    dataOrigin: frozen.dataOrigin,
    decision: frozen.decision,
    feedback,
    decideTrace: frozen.checked.first.trace
  });
  if (
    scored.trace.engineSha256 !== frozen.engineSha256 ||
    scored.trace.engineVersion !== frozen.engineVersion
  ) {
    throw new InterventionRuleUnavailable("INTERVENTION_DECISION_ENGINE_MISMATCH");
  }
  if (scored.result.status === "OK" && scored.result.output.causalClaim !== false) {
    throw new InterventionRuleUnavailable("INTERVENTION_SCORE_INVALID");
  }
  stage.outcome.executions.push(scored);
  return stage.outcome;
}

export function parseStoredInterventionRuleJob(value: unknown) {
  return parseInterventionRuleJob(value);
}
