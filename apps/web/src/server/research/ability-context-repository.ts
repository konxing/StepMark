import { join, resolve } from "node:path";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { parseTaskCalibration } from "./ability-research-repository";
import {
  abilityContextCalibration,
  abilityContextRecord,
  type AbilityContextCalibration,
  type AbilityContextForecastJob,
  type AbilityContextRecord
} from "./ability-context-input";
import { ABILITY_CONTEXT_MODEL as MODEL } from "./research-job-definitions";
import type { AbilityCode } from "./research-capabilities";

const DAY_MS = 86_400_000;
const reviewed = ["system_verified", "user_confirmed"] as const;
const evidenceSelection = {
  id: true, revision: true, reportDay: true, observedOn: true, createdAt: true,
  subdimension: true, behaviorLevel: true, assistanceLevel: true,
  independentContribution: true, taskDifficulty: true, reviewStatus: true,
  confidence: true, context: true
} as const;

type Repository = Pick<
  Prisma.TransactionClient,
  "workEvidence" | "task" | "modelVersion" | "quantStateSnapshot" | "$queryRaw"
>;
type Scope = { ownerId: string; abilityCode: AbilityCode; asOfMs: number };
type StudyIdentity = Pick<AbilityContextForecastJob, "taskId" | "taskVersion">;

export class AbilityContextUnavailable extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function syntheticIsolation(db: Pick<Repository, "$queryRaw">) {
  try {
    const { STEPMARK_ISOLATED_SCRATCH_ROOT, DATABASE_URL, DIRECT_URL } = process.env;
    if (!STEPMARK_ISOLATED_SCRATCH_ROOT || !DATABASE_URL || DATABASE_URL !== DIRECT_URL) return false;
    const url = new URL(DATABASE_URL);
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres" || url.username !== "stepmark" || !url.port) {
      return false;
    }
    const [identity] = await db.$queryRaw<Array<{ directory: string; database: string; host: string; port: number }>>`
      SELECT current_setting('data_directory') AS directory, current_database() AS database,
             host(inet_server_addr()) AS host, inet_server_port() AS port
    `;
    return identity?.database === "postgres" && identity.host === "127.0.0.1" &&
      identity.port === Number(url.port) && resolve(identity.directory) === resolve(join(STEPMARK_ISOLATED_SCRATCH_ROOT, "data"));
  } catch {
    return false;
  }
}

async function readCalibration(
  db: Repository,
  input: Scope & StudyIdentity
): Promise<{
  profile: AbilityContextCalibration;
  calibrationDigest: string;
  dataOrigin: AbilityContextCalibration["dataOrigin"];
}> {
  const task = await db.task.findFirst({
    where: { id: input.taskId, rubricVersion: input.taskVersion, publishedAt: { lte: new Date(input.asOfMs) } },
    select: { constructCode: true, rubricVersion: true, calibration: true }
  });
  const taskCalibration = task ? parseTaskCalibration(task.calibration, task.rubricVersion) : null;
  if (!task || !taskCalibration || taskCalibration.effectiveFromMs > input.asOfMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_TASK_VERSION_MISMATCH");
  }
  const snapshot = await db.quantStateSnapshot.findFirst({
    where: {
      userId: input.ownerId, subjectType: "ability", subjectId: input.abilityCode,
      calculatedAt: { lte: new Date(input.asOfMs) },
      OR: [{ staleAt: null }, { staleAt: { gt: new Date(input.asOfMs) } }],
      modelVersion: {
        code: MODEL.code, version: MODEL.version, kind: "ability", status: "RESEARCH",
        createdAt: { lte: new Date(input.asOfMs) }
      }
    },
    orderBy: [{ calculatedAt: "desc" }, { id: "desc" }],
    select: { id: true, calculatedAt: true, staleAt: true, state: true }
  });
  const parsed = abilityContextCalibration.safeParse(snapshot?.state);
  if (!snapshot || !parsed.success) throw new AbilityContextUnavailable("ABILITY_CONTEXT_CALIBRATION_UNAVAILABLE");
  const profile = parsed.data;
  if (
    profile.taskId !== input.taskId || profile.taskVersion !== input.taskVersion ||
    profile.abilityCode !== input.abilityCode ||
    profile.baseline.calibrationVersion !== taskCalibration.version ||
    profile.baseline.effectiveFromMs > input.asOfMs ||
    (profile.dataOrigin === "synthetic" && !await syntheticIsolation(db))
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_CALIBRATION_UNAVAILABLE");
  const calibrationDigest = sha256Text(canonicalJsonText({
    snapshotId: snapshot.id,
    calculatedAtMs: snapshot.calculatedAt.getTime(),
    staleAtMs: snapshot.staleAt?.getTime() ?? null,
    profile
  }));
  return { profile, calibrationDigest, dataOrigin: profile.dataOrigin };
}

function ratingDto(
  row: Prisma.WorkEvidenceGetPayload<{ select: typeof evidenceSelection }>,
  input: Scope & StudyIdentity,
  context: AbilityContextRecord
) {
  if (row.behaviorLevel === null || !row.observedOn) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_RATING_INVALID");
  }
  const occurredAtMs = row.observedOn.getTime();
  const availableAtMs = Math.max(row.createdAt.getTime(), occurredAtMs);
  if (context.reportedAtMs > availableAtMs || context.reportedAtMs > input.asOfMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_CONTEXT_LATE");
  }
  return {
    participantKey: "owner",
    seriesKey: `ability.${input.abilityCode}`,
    evidenceId: row.id,
    revision: Math.max(1, row.revision + 1),
    occurredAtMs,
    availableAtMs,
    source: row.reviewStatus === "system_verified" ? "task_verified" : "task_user_confirmed",
    target: input.abilityCode,
    scale: "ordinal_0_4",
    value: row.behaviorLevel,
    taskId: input.taskId,
    rubricVersion: input.taskVersion,
    subdimension: row.subdimension ?? "unclassified",
    difficulty: row.taskDifficulty,
    assistance: row.assistanceLevel,
    independentContribution: row.independentContribution,
    reviewStatus: row.reviewStatus,
    ...(row.confidence === null ? {} : { confidence: row.confidence }),
    localDate: row.reportDay,
    context
  };
}

export async function readAbilityContextAvailability(db: Repository, input: Scope) {
  const snapshot = await db.quantStateSnapshot.findFirst({
    where: {
      userId: input.ownerId, subjectType: "ability", subjectId: input.abilityCode,
      calculatedAt: { lte: new Date(input.asOfMs) },
      OR: [{ staleAt: null }, { staleAt: { gt: new Date(input.asOfMs) } }],
      modelVersion: {
        code: MODEL.code, version: MODEL.version, kind: "ability", status: "RESEARCH",
        createdAt: { lte: new Date(input.asOfMs) }
      }
    },
    orderBy: [{ calculatedAt: "desc" }, { id: "desc" }],
    select: { state: true }
  });
  const parsed = abilityContextCalibration.safeParse(snapshot?.state);
  if (!parsed.success) {
    return { longTerm: null, reasonCode: "ABILITY_CONTEXT_CALIBRATION_UNAVAILABLE" };
  }
  try {
    await readCalibration(db, {
      ...input, taskId: parsed.data.taskId, taskVersion: parsed.data.taskVersion
    });
  } catch (error) {
    if (error instanceof AbilityContextUnavailable) return { longTerm: null, reasonCode: error.code };
    throw error;
  }
  return {
    longTerm: {
      theta: parsed.data.baseline.theta,
      calibrationVersion: parsed.data.baseline.calibrationVersion,
      scaleVersion: parsed.data.baseline.scaleVersion,
      modified: false as const
    },
    reasonCode: null
  };
}

export async function readAbilityContextStudy(
  db: Repository,
  input: Scope & StudyIdentity
) {
  const calibration = await readCalibration(db, input);
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.ownerId, abilityCode: input.abilityCode, taskId: input.taskId,
      rubric: input.taskVersion, behaviorLevel: { not: null }, observedOn: { not: null, lte: new Date(input.asOfMs) },
      createdAt: { lte: new Date(input.asOfMs) }, reviewStatus: { in: [...reviewed] },
      assistanceLevel: "independent", independentContribution: true
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 1001,
    select: evidenceSelection
  });
  if (rows.length > 1000) throw new AbilityContextUnavailable("ABILITY_CONTEXT_OBSERVATION_BUDGET_EXCEEDED");
  const ratings = rows.flatMap((row) => {
    if (row.context === null) return [];
    const context = abilityContextRecord.safeParse(row.context);
    if (!context.success) throw new AbilityContextUnavailable("ABILITY_CONTEXT_CONTEXT_INVALID");
    return [ratingDto(row, input, context.data)];
  });
  return {
    ...calibration,
    ratings,
    evidenceDigest: sha256Text(canonicalJsonText(ratings))
  };
}

export async function readAbilityContextTarget(
  db: Pick<Repository, "workEvidence">,
  input: Scope & StudyIdentity & { contextEvidenceId: string }
) {
  const row = await db.workEvidence.findFirst({
    where: {
      id: input.contextEvidenceId, userId: input.ownerId, abilityCode: input.abilityCode,
      taskId: input.taskId, rubric: input.taskVersion, behaviorLevel: null,
      createdAt: { lte: new Date(input.asOfMs) }, reviewStatus: { in: [...reviewed] },
      assistanceLevel: "independent", independentContribution: true
    },
    select: evidenceSelection
  });
  const parsed = abilityContextRecord.safeParse(row?.context);
  if (!row || !parsed.success || parsed.data.reportedAtMs > input.asOfMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_TARGET_CONTEXT_UNAVAILABLE");
  }
  const revision = Math.max(1, row.revision + 1);
  return {
    id: row.id,
    revision,
    context: parsed.data,
    contextDigest: sha256Text(canonicalJsonText({
      id: row.id, revision, createdAtMs: row.createdAt.getTime(),
      observedAtMs: row.observedOn?.getTime() ?? null, reviewStatus: row.reviewStatus,
      context: parsed.data
    }))
  };
}

export async function readIndependentAbilityContextLabel(
  db: Pick<Repository, "workEvidence">,
  input: Scope & StudyIdentity & {
    issuedAtMs: number;
    target: { targetKey: string; targetFromMs: number; targetThroughMs: number };
  }
) {
  const { target } = input;
  if (input.asOfMs <= target.targetThroughMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_LABEL_WINDOW_OPEN");
  }
  if (target.targetFromMs % DAY_MS !== 0 || target.targetThroughMs !== target.targetFromMs + DAY_MS - 1) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_TARGET_WINDOW_UNSUPPORTED");
  }
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.ownerId, abilityCode: input.abilityCode, taskId: input.taskId,
      rubric: input.taskVersion, behaviorLevel: { not: null }, observedOn: new Date(target.targetFromMs),
      createdAt: {
        gt: new Date(Math.max(target.targetThroughMs, input.issuedAtMs)),
        lte: new Date(input.asOfMs)
      },
      reviewStatus: { in: [...reviewed] }, assistanceLevel: "independent", independentContribution: true
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 2,
    select: evidenceSelection
  });
  if (rows.length !== 1) {
    throw new AbilityContextUnavailable(
      rows.length === 0 ? "ABILITY_CONTEXT_LABEL_UNAVAILABLE" : "ABILITY_CONTEXT_LABEL_AMBIGUOUS"
    );
  }
  const label = rows[0]!;
  return {
    id: label.id,
    revision: Math.max(1, label.revision + 1),
    dto: {
      targetKey: target.targetKey,
      actual: label.behaviorLevel!,
      labelAvailableAtMs: label.createdAt.getTime()
    }
  };
}
