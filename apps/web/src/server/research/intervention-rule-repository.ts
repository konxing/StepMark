import { join, resolve } from "node:path";
import type { DataOrigin } from "@stepmark/core/ai-native";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  interventionControlContext,
  interventionFeedbackContext,
  interventionObstacleContext,
  parseInterventionRuleJob,
  type InterventionControlContext,
  type InterventionFeedbackContext,
  type InterventionRuleDecideJob,
  type InterventionRuleJob,
  type InterventionRuleRequest,
  type InterventionRuleWrite
} from "./intervention-rule-input";

export class InterventionRuleUnavailable extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type InterventionRepository = Pick<
  Prisma.TransactionClient,
  | "user"
  | "habit"
  | "goal"
  | "goalLink"
  | "workEvidence"
  | "habitComBHypothesis"
  | "modelFitJob"
  | "$queryRaw"
>;
export type InterventionJobRepository = Pick<Prisma.TransactionClient, "modelFitJob">;

const evidenceSelection = {
  id: true,
  userId: true,
  revision: true,
  reviewStatus: true,
  assistanceLevel: true,
  independentContribution: true,
  context: true,
  actionQuote: true,
  createdAt: true
} as const;
type EvidenceRow = Prisma.WorkEvidenceGetPayload<{ select: typeof evidenceSelection }>;
type Scope = { ownerId: string; habitId: string };

export function interventionJobScope(ownerId: string, habitId: string) {
  return {
    userId: ownerId,
    subjectType: MODEL.subjectType,
    subjectId: habitId,
    jobType: MODEL.jobType,
    modelCode: MODEL.code
  } as const;
}

export function interventionGoalVersion(goalId: string | null, revision: number | null): string {
  return goalId === null || revision === null ? "none" : `${goalId}@revision-${revision}`;
}

export async function requireInterventionHabit(
  db: Pick<InterventionRepository, "habit">,
  input: Scope
) {
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.ownerId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) throw new InterventionRuleUnavailable("INTERVENTION_HABIT_NOT_FOUND");
  return owned;
}

export async function lockInterventionOwner(
  db: Pick<InterventionRepository, "$queryRaw">,
  ownerId: string
) {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "User" WHERE "id" = ${ownerId}::uuid AND "deletedAt" IS NULL FOR UPDATE
  `;
  if (rows.length !== 1) throw new InterventionRuleUnavailable("INTERVENTION_OWNER_NOT_FOUND");
}

export async function lockInterventionGoal(
  db: Pick<InterventionRepository, "$queryRaw">,
  ownerId: string,
  goalId: string | null
) {
  if (goalId === null) return;
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Goal" WHERE "id" = ${goalId}::uuid AND "userId" = ${ownerId}::uuid FOR UPDATE
  `;
  if (rows.length !== 1) throw new InterventionRuleUnavailable("INTERVENTION_GOAL_NOT_FOUND");
}

/** Current opt-in is required in addition to the historical authorizedAt fence. */
export async function requireInterventionAuthorization(
  db: Pick<InterventionRepository, "user">,
  ownerId: string,
  authorizedAtMs?: number,
  goalRevisions: readonly { id: string; revision: number }[] = []
) {
  const user = await db.user.findFirst({
    where: { id: ownerId, deletedAt: null },
    select: {
      personalModelAiConsentAt: true,
      personalModelAiConsentRevokedAt: true
    }
  });
  const revokedAt = user?.personalModelAiConsentRevokedAt ?? null;
  if (authorizedAtMs !== undefined) {
    const fenced = await isAssistantResearchAuthorized(db, ownerId, {
      authorizedAtMs,
      goalRevisions
    });
    if (!fenced) throw new InterventionRuleUnavailable("INTERVENTION_AUTHORIZATION_REVOKED");
    return;
  }
  const grantedAt = user?.personalModelAiConsentAt ?? null;
  const granted = grantedAt !== null && (revokedAt === null || grantedAt > revokedAt);
  if (!granted) {
    throw new InterventionRuleUnavailable(
      revokedAt ? "INTERVENTION_AUTHORIZATION_REVOKED" : "INTERVENTION_AUTHORIZATION_REQUIRED"
    );
  }
}

async function syntheticIsolation(db: Pick<InterventionRepository, "$queryRaw">) {
  try {
    const { STEPMARK_ISOLATED_SCRATCH_ROOT, DATABASE_URL, DIRECT_URL } = process.env;
    if (!STEPMARK_ISOLATED_SCRATCH_ROOT || !DATABASE_URL || DATABASE_URL !== DIRECT_URL)
      return false;
    const url = new URL(DATABASE_URL);
    if (
      url.hostname !== "127.0.0.1" ||
      url.pathname !== "/postgres" ||
      url.username !== "stepmark" ||
      !url.port
    ) {
      return false;
    }
    const [identity] = await db.$queryRaw<
      Array<{ directory: string; database: string; host: string; port: number }>
    >`
      SELECT current_setting('data_directory') AS directory, current_database() AS database,
             host(inet_server_addr()) AS host, inet_server_port() AS port
    `;
    return (
      identity?.database === "postgres" &&
      identity.host === "127.0.0.1" &&
      identity.port === Number(url.port) &&
      resolve(identity.directory) === resolve(join(STEPMARK_ISOLATED_SCRATCH_ROOT, "data"))
    );
  } catch {
    return false;
  }
}

export async function readInterventionGoal(
  db: Pick<InterventionRepository, "goal">,
  input: Scope & { goalId: string | null }
) {
  if (input.goalId === null) {
    return {
      id: null,
      revision: null,
      status: null,
      version: "none",
      dto: {
        goalRef: "none",
        goalVersion: "none",
        approved: false,
        revoked: false,
        approvedAtMs: 0,
        scope: [] as string[]
      }
    };
  }
  const goal = await db.goal.findFirst({
    where: {
      id: input.goalId,
      userId: input.ownerId,
      links: { some: { targetType: "habit", targetId: input.habitId, role: "supports" } }
    },
    select: { id: true, revision: true, status: true, createdAt: true }
  });
  if (!goal) throw new InterventionRuleUnavailable("INTERVENTION_GOAL_NOT_FOUND");
  const version = interventionGoalVersion(goal.id, goal.revision);
  return {
    id: goal.id,
    revision: goal.revision,
    status: goal.status,
    version,
    dto: {
      goalRef: goal.id,
      goalVersion: version,
      approved: goal.status === "ACTIVE" || goal.status === "PAUSED",
      revoked: goal.status === "CANCELLED" || goal.status === "ARCHIVED",
      approvedAtMs: goal.createdAt.getTime(),
      scope: ["habit"]
    }
  };
}

export async function readInterventionControl(
  db: Pick<InterventionRepository, "workEvidence">,
  input: Scope & { goalId: string | null; controlEvidenceId: string; asOfMs?: number }
) {
  const row = await db.workEvidence.findFirst({
    where: {
      id: input.controlEvidenceId,
      userId: input.ownerId,
      domain: "habit_intervention",
      modelId: MODEL.code,
      ...(input.asOfMs === undefined ? {} : { createdAt: { lte: new Date(input.asOfMs) } })
    },
    select: evidenceSelection
  });
  const parsed = interventionControlContext.safeParse(row?.context);
  if (!row || !parsed.success)
    throw new InterventionRuleUnavailable("INTERVENTION_CONTROL_INVALID");
  if (parsed.data.habitId !== input.habitId || parsed.data.goalId !== input.goalId) {
    throw new InterventionRuleUnavailable("INTERVENTION_CONTROL_MISMATCH");
  }
  if (row.reviewStatus !== "user_confirmed") {
    throw new InterventionRuleUnavailable("INTERVENTION_AUTHORIZATION_REVOKED");
  }
  return { row, control: parsed.data };
}

/** A newer owner control record retires older suggestions even if the old row remains intact. */
export async function requireLatestInterventionControl(
  db: Pick<InterventionRepository, "workEvidence">,
  input: Scope & { goalId: string | null; controlEvidenceId: string; controlRevision: number }
) {
  const original = await db.workEvidence.findFirst({
    where: {
      id: input.controlEvidenceId,
      userId: input.ownerId,
      domain: "habit_intervention",
      modelId: MODEL.code
    },
    select: evidenceSelection
  });
  if (!original) throw new InterventionRuleUnavailable("INTERVENTION_CONTROL_CHANGED");
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.ownerId,
      domain: "habit_intervention",
      modelId: MODEL.code,
      context: { path: ["habitId"], equals: input.habitId }
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 100,
    select: evidenceSelection
  });
  const matching = rows.flatMap((row) => {
    const parsed = interventionControlContext.safeParse(row.context);
    return parsed.success && parsed.data.goalId === input.goalId
      ? [{ row, control: parsed.data }]
      : [];
  });
  const latest = matching[0];
  if (!latest || latest.row.id !== input.controlEvidenceId) {
    throw new InterventionRuleUnavailable("INTERVENTION_CONTROL_CHANGED");
  }
  if (latest.row.reviewStatus !== "user_confirmed") {
    throw new InterventionRuleUnavailable("INTERVENTION_AUTHORIZATION_REVOKED");
  }
  if (latest.row.revision !== input.controlRevision) {
    throw new InterventionRuleUnavailable("INTERVENTION_CONTROL_CHANGED");
  }
  return latest;
}

const obstacleDimensions = {
  capability: ["task_size", "difficulty"],
  opportunity: ["time", "cue", "schedule", "sensitive"],
  motivation: ["energy", "feedback", "sensitive"],
  automaticity: ["cue"],
  context: ["time", "schedule", "sensitive"]
} as const;

export async function readInterventionRuleEvidence(
  db: InterventionRepository,
  input: Scope & {
    goalId: string | null;
    controlEvidenceId: string;
    decisionWindowDays: number;
    asOfMs: number;
  }
) {
  const goal = await readInterventionGoal(db, input);
  const { row: controlRow, control } = await readInterventionControl(db, input);
  const hypotheses = await db.habitComBHypothesis.findMany({
    where: {
      userId: input.ownerId,
      habitId: input.habitId,
      observedAt: { lte: new Date(input.asOfMs) },
      createdAt: { lte: new Date(input.asOfMs) }
    },
    orderBy: [{ observedAt: "asc" }, { id: "asc" }],
    take: 101,
    select: {
      id: true,
      dimension: true,
      state: true,
      source: true,
      evidenceRef: true,
      observedAt: true,
      createdAt: true
    }
  });
  if (hypotheses.length > 100)
    throw new InterventionRuleUnavailable("INTERVENTION_OBSERVATION_BUDGET_EXCEEDED");
  const references = [
    ...new Set(
      hypotheses.flatMap((row) =>
        row.state === "hinders" && row.source !== "chat_coded" && row.evidenceRef
          ? [row.evidenceRef]
          : []
      )
    )
  ];
  const evidenceRows =
    references.length === 0
      ? []
      : await db.workEvidence.findMany({
          where: {
            id: { in: references },
            userId: input.ownerId,
            domain: "habit_intervention",
            modelId: MODEL.code,
            observedOn: { lte: new Date(input.asOfMs) },
            createdAt: { lte: new Date(input.asOfMs) }
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 101,
          select: evidenceSelection
        });
  const byId = new Map(evidenceRows.map((row) => [row.id, row]));
  const origins = new Set<DataOrigin>([control.dataOrigin]);
  const obstacles: Record<string, unknown>[] = [];
  const obstacleTrace: Record<string, unknown>[] = [];
  let missingGrounding = false;
  for (const hypothesis of hypotheses) {
    if (hypothesis.state !== "hinders" || hypothesis.source === "chat_coded") continue;
    if (!hypothesis.evidenceRef) {
      missingGrounding = true;
      continue;
    }
    const row = byId.get(hypothesis.evidenceRef);
    const parsed = interventionObstacleContext.safeParse(row?.context);
    if (
      !row ||
      !parsed.success ||
      parsed.data.habitId !== input.habitId ||
      parsed.data.goalId !== input.goalId
    ) {
      missingGrounding = true;
      continue;
    }
    const dimensions = obstacleDimensions[
      hypothesis.dimension as keyof typeof obstacleDimensions
    ] as readonly string[] | undefined;
    if (!dimensions?.includes(parsed.data.kind)) {
      missingGrounding = true;
      continue;
    }
    const source =
      hypothesis.source === "self_report" && row.reviewStatus === "user_confirmed"
        ? "self_report"
        : hypothesis.source === "objective" && row.reviewStatus === "system_verified"
          ? "task_verified"
          : null;
    if (!source) {
      missingGrounding = true;
      continue;
    }
    origins.add(parsed.data.dataOrigin);
    if (obstacleTrace.some((entry) => entry.evidenceId === row.id)) continue;
    obstacles.push({
      obstacleKey: row.id,
      kind: parsed.data.kind,
      source,
      evidenceRefs: [row.id],
      severity: parsed.data.severity
    });
    obstacleTrace.push({
      evidenceId: row.id,
      revision: row.revision,
      createdAtMs: row.createdAt.getTime(),
      reviewStatus: row.reviewStatus,
      obstacle: parsed.data,
      hypothesis: {
        id: hypothesis.id,
        dimension: hypothesis.dimension,
        state: hypothesis.state,
        source: hypothesis.source,
        observedAtMs: hypothesis.observedAt.getTime()
      }
    });
  }
  const dimensionStates = new Map<string, Set<string>>();
  for (const hypothesis of hypotheses) {
    if (hypothesis.state === "unknown") continue;
    const states = dimensionStates.get(hypothesis.dimension) ?? new Set<string>();
    states.add(hypothesis.state);
    dimensionStates.set(hypothesis.dimension, states);
  }
  const conflicting = [...dimensionStates.values()].some((states) => states.size > 1);
  const evidenceStatus = conflicting
    ? "conflicting"
    : obstacles.length === 0 || missingGrounding
      ? "insufficient"
      : "sufficient";
  if (origins.size > 1) throw new InterventionRuleUnavailable("INTERVENTION_DATA_ORIGIN_MIXED");
  const dataOrigin = origins.values().next().value as DataOrigin;
  if (dataOrigin === "synthetic" && !(await syntheticIsolation(db))) {
    throw new InterventionRuleUnavailable("INTERVENTION_DATA_ORIGIN_FORBIDDEN");
  }
  const goalIdentity = {
    id: goal.id,
    revision: goal.revision,
    status: goal.status,
    version: goal.version
  };
  const controlIdentity = {
    id: controlRow.id,
    revision: controlRow.revision,
    reviewStatus: controlRow.reviewStatus,
    createdAtMs: controlRow.createdAt.getTime(),
    control
  };
  return {
    goal: goalIdentity,
    control: controlIdentity,
    dataOrigin,
    native: {
      goal: goal.dto,
      state: {
        phase: goal.status === "PAUSED" ? "paused" : control.phase,
        ...(control.cooldownUntilMs === undefined
          ? {}
          : { cooldownUntilMs: control.cooldownUntilMs }),
        burdenPreference: control.burdenPreference,
        maxBurden: control.maxBurden,
        sensitiveConsent: control.sensitiveConsent,
        refusedCandidateIds: control.refusedCandidateIds
      },
      obstacles,
      strategyWhitelist: control.strategyWhitelist,
      utility: {
        progressWeight: 100,
        burdenWeight: 1,
        riskWeight: 1,
        historyPriorStrength: 2,
        priorProgressSd: 0.25,
        minimumNetUtility: 0
      },
      decisionWindowDays: input.decisionWindowDays,
      evidenceStatus
    },
    evidenceDigest: sha256Text(
      canonicalJsonText({
        goal: goalIdentity,
        control: controlIdentity,
        hypotheses: hypotheses.map((row) => ({
          id: row.id,
          dimension: row.dimension,
          state: row.state,
          source: row.source,
          evidenceRef: row.evidenceRef,
          observedAtMs: row.observedAt.getTime(),
          createdAtMs: row.createdAt.getTime()
        })),
        obstacles: obstacleTrace
      })
    )
  };
}

export function interventionFeedbackDto(
  row: EvidenceRow,
  ownerId: string,
  context?: InterventionFeedbackContext
) {
  const parsed = context ?? interventionFeedbackContext.safeParse(row.context).data;
  if (!parsed) throw new InterventionRuleUnavailable("INTERVENTION_FEEDBACK_INVALID");
  if (
    row.userId !== ownerId ||
    row.assistanceLevel !== "independent" ||
    row.independentContribution !== true ||
    row.createdAt.getTime() !== parsed.availableAtMs ||
    (parsed.source === "self_report"
      ? row.reviewStatus !== "user_confirmed"
      : row.reviewStatus !== "system_verified")
  )
    throw new InterventionRuleUnavailable("INTERVENTION_FEEDBACK_INVALID");
  return {
    feedbackId: row.id,
    decisionId: parsed.decisionId,
    ownerKey: ownerId,
    candidateId: parsed.candidateId,
    kind: parsed.kind,
    ...(parsed.value === undefined ? {} : { value: parsed.value }),
    ...(parsed.burden === undefined ? {} : { burden: parsed.burden }),
    availableAtMs: parsed.availableAtMs,
    closed: parsed.closed,
    independent: true,
    source: parsed.source,
    ...(parsed.refusal === undefined ? {} : { refusal: parsed.refusal })
  };
}

export async function readInterventionFeedback(
  db: Pick<InterventionRepository, "workEvidence">,
  input: Scope & { feedbackIds: readonly string[] }
) {
  const rows = await db.workEvidence.findMany({
    where: {
      id: { in: [...input.feedbackIds] },
      userId: input.ownerId,
      domain: "habit_intervention",
      modelId: MODEL.code
    },
    select: evidenceSelection
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return input.feedbackIds.map((id) => {
    const row = byId.get(id);
    if (!row) throw new InterventionRuleUnavailable("INTERVENTION_FEEDBACK_NOT_FOUND");
    const parsed = interventionFeedbackContext.safeParse(row.context);
    if (!parsed.success || parsed.data.habitId !== input.habitId) {
      throw new InterventionRuleUnavailable("INTERVENTION_FEEDBACK_INVALID");
    }
    interventionFeedbackDto(row, input.ownerId, parsed.data);
    return { row, feedback: parsed.data };
  });
}

function workEvidenceData(
  input: Scope & {
    requestId: string;
    atMs: number;
    quote: string;
    rubric: string;
    context: Prisma.InputJsonValue;
  }
) {
  return {
    userId: input.ownerId,
    domain: "habit_intervention",
    stage: 1,
    actionQuote: input.quote,
    outcomeQuote: null,
    digest: sha256Text(`intervention:${input.rubric}:${input.ownerId}:${input.requestId}`),
    reportDay: new Date(input.atMs).toISOString().slice(0, 10),
    modelId: MODEL.code,
    rubric: input.rubric,
    observedOn: new Date(input.atMs),
    assistanceLevel: "unknown",
    independentContribution: false,
    reviewStatus: "user_confirmed",
    timePrecision: "exact",
    createdAt: new Date(input.atMs),
    context: input.context
  };
}

export async function createInterventionControl(
  db: Pick<InterventionRepository, "workEvidence">,
  input: Scope & {
    request: Extract<InterventionRuleWrite, { operation: "control" }>;
    authorizedAtMs: number;
  }
) {
  const context: InterventionControlContext = {
    format: "intervention-rule-control-v1",
    requestId: input.request.requestId,
    habitId: input.habitId,
    goalId: input.request.goalId,
    ...input.request.control,
    dataOrigin: process.env.STEPMARK_ISOLATED_SCRATCH_ROOT
      ? "synthetic"
      : "authorized_product_sample"
  };
  const data = workEvidenceData({
    ...input,
    requestId: input.request.requestId,
    atMs: input.authorizedAtMs,
    quote: "owner intervention control preferences",
    rubric: "control-v1",
    context
  });
  const existing = await db.workEvidence.findFirst({
    where: { userId: input.ownerId, domain: "habit_intervention", digest: data.digest },
    select: evidenceSelection
  });
  if (existing) {
    if (canonicalJsonText(existing.context) !== canonicalJsonText(context)) {
      throw new InterventionRuleUnavailable("INTERVENTION_REQUEST_ID_REUSED");
    }
    if (existing.reviewStatus !== "user_confirmed") {
      throw new InterventionRuleUnavailable("INTERVENTION_AUTHORIZATION_REVOKED");
    }
    return { controlEvidenceId: existing.id, revision: existing.revision, deduplicated: true };
  }
  const row = await db.workEvidence.create({ data, select: { id: true, revision: true } });
  return { controlEvidenceId: row.id, revision: row.revision, deduplicated: false };
}

export async function createInterventionFeedback(
  db: Pick<InterventionRepository, "workEvidence">,
  input: Scope & {
    request: Extract<InterventionRuleWrite, { operation: "feedback" }>;
    context: Omit<
      InterventionFeedbackContext,
      | "format"
      | "requestId"
      | "habitId"
      | "kind"
      | "source"
      | "closed"
      | "independent"
      | "dataOrigin"
      | "availableAtMs"
    >;
    dataOrigin: DataOrigin;
    authorizedAtMs: number;
  }
) {
  const request = input.request;
  const context: InterventionFeedbackContext = {
    format: "intervention-rule-feedback-v1",
    requestId: request.requestId,
    habitId: input.habitId,
    ...input.context,
    kind: request.kind,
    ...(request.kind === "progress" ? { value: request.value } : {}),
    ...(request.kind === "burden" ? { burden: request.burden } : {}),
    ...(request.kind === "refusal" ? { refusal: true as const } : {}),
    availableAtMs: input.authorizedAtMs,
    closed: false,
    independent: true,
    source: "self_report",
    dataOrigin: input.dataOrigin as "synthetic" | "authorized_product_sample"
  };
  const data = {
    ...workEvidenceData({
      ...input,
      requestId: request.requestId,
      atMs: input.authorizedAtMs,
      quote: request.quote,
      rubric: MODEL.policyVersion,
      context
    }),
    assistanceLevel: "independent",
    independentContribution: true
  };
  const existing = await db.workEvidence.findFirst({
    where: { userId: input.ownerId, domain: "habit_intervention", digest: data.digest },
    select: evidenceSelection
  });
  if (existing) {
    if (
      canonicalJsonText(existing.context) !== canonicalJsonText(context) ||
      existing.actionQuote !== request.quote
    ) {
      throw new InterventionRuleUnavailable("INTERVENTION_REQUEST_ID_REUSED");
    }
    return { feedbackId: existing.id, revision: existing.revision, deduplicated: true };
  }
  const row = await db.workEvidence.create({ data, select: { id: true, revision: true } });
  return { feedbackId: row.id, revision: row.revision, deduplicated: false };
}

function jobIdentity(job: InterventionRuleJob) {
  const { authorizedAtMs: _authorizedAtMs, ...identity } = job;
  return identity;
}

/** Temporary B09 adapter over the existing ModelFitJob queue; immutable retries never overwrite input. */
export async function enqueueInterventionRuleResearch(
  db: InterventionJobRepository,
  input: Scope & { job: InterventionRuleJob }
) {
  const job = parseInterventionRuleJob(input.job);
  const dedupeKey = `intervention:${input.ownerId}:${job.stage}:${job.requestId}`;
  const created = await db.modelFitJob.createMany({
    skipDuplicates: true,
    data: {
      userId: input.ownerId,
      subjectType: MODEL.subjectType,
      subjectId: input.habitId,
      modelCode: MODEL.code,
      requestSource: MODEL.requestSource,
      jobType: MODEL.jobType,
      dedupeKey,
      inputPayload: job,
      requestedRevision: 1
    }
  });
  const stored = await db.modelFitJob.findUnique({ where: { dedupeKey } });
  if (!stored) throw new InterventionRuleUnavailable("INTERVENTION_JOB_RECEIPT_MISSING");
  if (
    stored.userId !== input.ownerId ||
    stored.subjectType !== MODEL.subjectType ||
    stored.subjectId !== input.habitId ||
    stored.modelCode !== MODEL.code ||
    stored.jobType !== MODEL.jobType ||
    stored.requestSource !== MODEL.requestSource ||
    canonicalJsonText(jobIdentity(parseInterventionRuleJob(stored.inputPayload))) !==
      canonicalJsonText(jobIdentity(job))
  )
    throw new InterventionRuleUnavailable("INTERVENTION_REQUEST_ID_REUSED");
  return {
    jobId: stored.id,
    status: stored.status,
    jobRevision: stored.requestedRevision,
    merged: created.count === 0,
    ...(created.count === 0 ? { deduplicated: true as const } : {})
  };
}

export type { EvidenceRow as InterventionEvidenceRow };
export type InterventionRuleRequestInput = InterventionRuleRequest;
export type InterventionRuleDecideJobInput = InterventionRuleDecideJob;
export type InterventionDbClient = PrismaClient;
