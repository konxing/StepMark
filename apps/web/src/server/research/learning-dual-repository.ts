import { join, resolve } from "node:path";
import { z } from "zod";
import type { DataOrigin } from "@stepmark/core/ai-native";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { LearningDualForecastJob } from "./learning-dual-input";

const DAY_MS = 86_400_000;
const timestamp = z.int().nonnegative().max(8_640_000_000_000_000);
const reference = z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9._:-]*$/iu);
const reviewed = ["system_verified", "user_confirmed"] as const;

const learningEvent = z.strictObject({
  format: z.literal("learning-dual-event-v1"),
  dataOrigin: z.enum(["authorized_product_sample", "synthetic"]),
  seriesKey: reference,
  taskId: z.uuid(),
  taskVersion: reference,
  kind: z.enum(["practice", "test"]),
  atMs: timestamp,
  source: z.enum(["self_report", "task_verified", "task_user_confirmed"]),
  consent: z.boolean(),
  transfer: z.boolean(),
  dose: z.strictObject({
    value: z.number().min(0).max(1),
    unit: z.literal("explicit_fraction_0_1"),
    normalization: z.literal("none")
  }).optional()
});

const evidenceSelection = {
  id: true,
  revision: true,
  taskId: true,
  rubric: true,
  behaviorLevel: true,
  assistanceLevel: true,
  independentContribution: true,
  reviewStatus: true,
  context: true,
  createdAt: true
} as const;

type EvidenceRow = Prisma.WorkEvidenceGetPayload<{ select: typeof evidenceSelection }>;
type Repository = Pick<Prisma.TransactionClient, "workEvidence" | "task" | "$queryRaw">;
type Scope = { ownerId: string; seriesKey: string; asOfMs: number };
type StudyIdentity = Pick<LearningDualForecastJob, "taskId" | "taskVersion">;

export class LearningDualUnavailable extends Error {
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

export async function requireLearningTask(
  db: Pick<Repository, "task">,
  input: StudyIdentity & { asOfMs: number }
) {
  const task = await db.task.findFirst({
    where: {
      id: input.taskId,
      rubricVersion: input.taskVersion,
      publishedAt: { lte: new Date(input.asOfMs) }
    },
    select: { id: true }
  });
  if (!task) throw new LearningDualUnavailable("LEARNING_TASK_VERSION_MISMATCH");
}

function parsedEvent(row: EvidenceRow, input: Scope & StudyIdentity) {
  const parsed = learningEvent.safeParse(row.context);
  if (!parsed.success) throw new LearningDualUnavailable("LEARNING_EVENT_INVALID");
  const event = parsed.data;
  if (
    event.seriesKey !== input.seriesKey || event.taskId !== input.taskId ||
    event.taskVersion !== input.taskVersion || row.taskId !== input.taskId ||
    row.rubric !== input.taskVersion || event.atMs > row.createdAt.getTime() ||
    row.createdAt.getTime() > input.asOfMs
  ) throw new LearningDualUnavailable("LEARNING_EVENT_INVALID");
  if (
    (row.reviewStatus === "system_verified" && event.source !== "task_verified") ||
    (row.reviewStatus === "user_confirmed" && event.kind === "test" && event.source !== "task_user_confirmed")
  ) throw new LearningDualUnavailable("LEARNING_EVENT_SOURCE_MISMATCH");
  return event;
}

function eventDto(row: EvidenceRow, event: z.infer<typeof learningEvent>) {
  const base = {
    eventId: row.id,
    revision: Math.max(1, row.revision + 1),
    kind: event.kind,
    atMs: event.atMs,
    availableAtMs: row.createdAt.getTime(),
    taskId: event.taskId,
    taskVersion: event.taskVersion,
    source: event.source,
    consent: event.consent,
    transfer: event.transfer
  };
  if (event.kind === "practice") {
    if (row.behaviorLevel !== null) throw new LearningDualUnavailable("LEARNING_PRACTICE_RESULT_FORBIDDEN");
    if (!event.dose) throw new LearningDualUnavailable("LEARNING_PRACTICE_DOSE_UNAVAILABLE");
    return { ...base, dose: event.dose.value };
  }
  if (row.behaviorLevel === null) return null;
  if (row.assistanceLevel !== "independent" || row.independentContribution !== true) return null;
  if (row.behaviorLevel !== 0 && row.behaviorLevel !== 1) {
    throw new LearningDualUnavailable("LEARNING_TEST_RESULT_INVALID");
  }
  return { ...base, result: row.behaviorLevel };
}

export async function readLearningDualStudy(
  db: Repository,
  input: Scope & StudyIdentity
) {
  await requireLearningTask(db, input);
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.ownerId,
      domain: "learning",
      taskId: input.taskId,
      rubric: input.taskVersion,
      reviewStatus: { in: [...reviewed] },
      createdAt: { lte: new Date(input.asOfMs) },
      context: { path: ["seriesKey"], equals: input.seriesKey }
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 1001,
    select: evidenceSelection
  });
  if (rows.length > 1000) throw new LearningDualUnavailable("LEARNING_OBSERVATION_BUDGET_EXCEEDED");
  const origins = new Set<DataOrigin>();
  const events = rows.flatMap((row) => {
    const event = parsedEvent(row, input);
    if (!event.consent) return [];
    const dto = eventDto(row, event);
    if (!dto) return [];
    origins.add(event.dataOrigin);
    return [dto];
  });
  if (origins.size > 1) throw new LearningDualUnavailable("LEARNING_DATA_ORIGIN_MIXED");
  const dataOrigin: DataOrigin = origins.values().next().value ?? "authorized_product_sample";
  if (dataOrigin === "synthetic" && !await syntheticIsolation(db)) {
    throw new LearningDualUnavailable("LEARNING_DATA_ORIGIN_FORBIDDEN");
  }
  return { events, dataOrigin, evidenceDigest: sha256Text(canonicalJsonText(events)) };
}

export async function readIndependentLearningLabel(
  db: Pick<Repository, "workEvidence">,
  input: Scope & StudyIdentity & {
    issuedAtMs: number;
    target: { targetKey: string; targetFromMs: number; targetThroughMs: number };
  }
) {
  const { target } = input;
  if (input.asOfMs <= target.targetThroughMs) {
    throw new LearningDualUnavailable("LEARNING_LABEL_WINDOW_OPEN");
  }
  if (target.targetFromMs % DAY_MS !== 0 || target.targetThroughMs !== target.targetFromMs + DAY_MS - 1) {
    throw new LearningDualUnavailable("LEARNING_TARGET_WINDOW_UNSUPPORTED");
  }
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.ownerId,
      domain: "learning",
      taskId: input.taskId,
      rubric: input.taskVersion,
      behaviorLevel: { in: [0, 1] },
      observedOn: new Date(target.targetFromMs),
      createdAt: {
        gt: new Date(Math.max(target.targetThroughMs, input.issuedAtMs)),
        lte: new Date(input.asOfMs)
      },
      reviewStatus: { in: [...reviewed] },
      assistanceLevel: "independent",
      independentContribution: true,
      context: { path: ["seriesKey"], equals: input.seriesKey }
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 2,
    select: evidenceSelection
  });
  if (rows.length !== 1) {
    throw new LearningDualUnavailable(rows.length === 0 ? "LEARNING_LABEL_UNAVAILABLE" : "LEARNING_LABEL_AMBIGUOUS");
  }
  const row = rows[0]!;
  const event = parsedEvent(row, input);
  if (
    event.kind !== "test" || event.transfer || !event.consent ||
    event.atMs < target.targetFromMs || event.atMs > target.targetThroughMs
  ) throw new LearningDualUnavailable("LEARNING_LABEL_INVALID");
  return {
    id: row.id,
    revision: Math.max(1, row.revision + 1),
    dataOrigin: event.dataOrigin,
    dto: {
      targetKey: target.targetKey,
      actual: row.behaviorLevel!,
      labelAvailableAtMs: row.createdAt.getTime()
    }
  };
}
