import type { Prisma } from "@/generated/prisma/client";
import { QUANT_MODELS, type QuantModelDefinition } from "./quant-models";
import { calculateHabitShadowState, deriveHabitStateObservations } from "./quant-habit-state";
import { deriveHistoricalSourcedObservations, deriveSourcedObservations } from "./quant-habit-observation-source";
import { groundedChatInitiation, habitChatInitiationSources } from "./chat-automaticity";
import { habitSelfRatingSource } from "./habit-service";
import type { HabitStateParameters } from "@stepmark/core";
import { HABIT_SOURCE_POLICY_VERSION, legacyHabitSourceIds, usableHabitParameter } from "./habit-source-policy";

export type QuantDb = Pick<
  Prisma.TransactionClient,
  "modelVersion" | "quantStateSnapshot" | "habitReflection" | "personalModelParameter"
>;

const eventAvailabilityFields = {
  createdAt: true,
  corrections: {
    orderBy: { revision: "desc" },
    take: 1,
    select: { revision: true, correctedAt: true }
  }
} as const;

function eventAvailableAt(event: {
  createdAt: Date;
  revision: number;
  corrections: readonly { revision: number; correctedAt: Date }[];
}) {
  if (event.revision === 0) return event.createdAt.getTime();
  const correction = event.corrections[0];
  return correction?.revision === event.revision
    ? Math.max(event.createdAt.getTime(), correction.correctedAt.getTime())
    : null;
}

type HabitAvailability = { atMs: number; createdAt: Date; eventAvailableAtMs: number | null };

function ratingAvailableAt(row: HabitAvailability, revisionAvailableAtMs?: number) {
  if (row.eventAvailableAtMs === null || revisionAvailableAtMs === undefined) return null;
  return Math.max(row.atMs, row.createdAt.getTime(), row.eventAvailableAtMs, revisionAvailableAtMs);
}

export async function ensureModelVersion(db: QuantDb, definition: QuantModelDefinition) {
  return db.modelVersion.upsert({
    where: { code_version: { code: definition.code, version: definition.version } },
    create: definition,
    update: {}
  });
}

export async function ensureQuantModels(db: QuantDb) {
  for (const definition of QUANT_MODELS) await ensureModelVersion(db, definition);
}

export async function invalidateSubjectSnapshots(input: {
  db: QuantDb;
  userId: string;
  subjectType: "habit" | "ability";
  subjectId: string;
  now?: Date;
}) {
  return input.db.quantStateSnapshot.updateMany({
    where: {
      userId: input.userId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      staleAt: null
    },
    data: { staleAt: input.now ?? new Date() }
  });
}

// Rank linked and standalone observations by their actual evidence dates before
// applying the cap. An undated or belatedly entered note cannot evict newer evidence.
export async function readHabitSelfRatings(
  db: Pick<QuantDb, "habitReflection">,
  userId: string,
  habitId: string,
  limit: number,
  window: { from?: Date; through: Date; knownBy?: Date; excludeLevel?: number }
) {
  const knownBy = window.knownBy ? { createdAt: { lte: window.knownBy } } : {};
  const where = { habitId, habit: { userId }, initiationLevel: { not: window.excludeLevel ?? null }, ...habitSelfRatingSource, ...knownBy };
  const occurredAt = { ...(window.from ? { gte: window.from } : {}), lte: window.through };
  const [linked, standalone] = await Promise.all([
    db.habitReflection.findMany({
      where: {
        ...where,
        event: { is: { eligible: true, completed: true, occurredAt, ...knownBy } }
      },
      orderBy: [{ event: { occurredAt: "desc" } }, { id: "desc" }],
      take: limit,
      select: {
        id: true,
        initiationLevel: true,
        revision: true,
        createdAt: true,
        event: { select: { id: true, revision: true, occurredAt: true, ...eventAvailabilityFields } }
      }
    }),
    db.habitReflection.findMany({
      where: {
        ...where,
        eventId: null,
        observedAt: { ...occurredAt, not: null },
        timePrecision: { in: ["day", "exact"] }
      },
      orderBy: [{ observedAt: "desc" }, { id: "desc" }],
      take: limit,
      select: { id: true, initiationLevel: true, revision: true, observedAt: true, createdAt: true }
    })
  ]);
  return [
    ...linked.map((row) => ({
      id: row.id,
      atMs: row.event!.occurredAt.getTime(),
      level: row.initiationLevel,
      revision: row.revision,
      createdAt: row.createdAt,
      eventId: row.event!.id,
      eventRevision: row.event!.revision,
      eventAvailableAtMs: eventAvailableAt(row.event!)
    })),
    ...standalone.map((row) => ({
      id: row.id,
      atMs: row.observedAt!.getTime(),
      level: row.initiationLevel,
      revision: row.revision,
      createdAt: row.createdAt,
      eventId: null,
      eventRevision: null,
      eventAvailableAtMs: 0
    }))
  ].sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id));
}

export async function loadHabitStateObservations(
  db: Pick<QuantDb, "habitReflection">,
  userId: string,
  habitId: string,
  limit: number
) {
  const rows = await readHabitSelfRatings(db, userId, habitId, limit, { through: new Date() });
  return deriveHabitStateObservations(rows.slice(-limit));
}

export type HabitEvidenceRevision = {
  id: string;
  revision: number;
  source: "self_rating" | "chat_coded";
  atMs: number;
  availableAtMs: number | null;
  eventId: string | null;
  eventRevision: number | null;
};

/** Reads one immutable input snapshot together with its ordered evidence identity. */
export async function readHabitObservationSnapshot(
  db: Pick<Prisma.TransactionClient, "habitReflection" | "auditLog">,
  userId: string,
  habitId: string,
  limit: number,
  nowMs = Date.now()
) {
  const through = new Date(nowMs);
  const [selfRows, chatRows] = await Promise.all([
    readHabitSelfRatings(db, userId, habitId, limit, { through, knownBy: through }),
    db.habitReflection.findMany({
      where: {
        habitId,
        habit: { userId },
        createdAt: { lte: through },
        ...habitChatInitiationSources,
        aiStatus: "COMPLETED",
        aiConsent: true,
        note: { not: null },
        event: { eligible: true, completed: true, occurredAt: { lte: through }, createdAt: { lte: through } }
      },
      orderBy: [{ event: { occurredAt: "desc" } }, { id: "desc" }],
      take: Math.min(limit, 48),
      select: {
        id: true,
        revision: true,
        createdAt: true,
        reviewedAt: true,
        note: true,
        aiQuote: true,
        aiLevel: true,
        initiationLevel: true,
        aiPromptVersion: true,
        event: { select: { id: true, revision: true, occurredAt: true, opportunityKey: true, ...eventAvailabilityFields } }
      }
    })
  ]);
  const selfRatings = selfRows.slice(-limit);
  const revisedIds = [...selfRatings, ...chatRows].filter((row) => row.revision > 0).map((row) => row.id);
  const revisions = revisedIds.length ? await db.auditLog.findMany({
    where: { userId, action: "habit_reflection.correct", subject: { in: revisedIds } },
    orderBy: { createdAt: "asc" },
    select: { subject: true, createdAt: true, details: true }
  }) : [];
  const revisedAt = new Map(revisions.flatMap(({ subject, createdAt, details }) => {
    const revision = details && typeof details === "object" && !Array.isArray(details) ? details.revision : null;
    return typeof revision === "number" ? [[`${subject}:${revision}`, createdAt.getTime()] as const] : [];
  }));
  const revisionAt = ({ id, revision }: { id: string; revision: number }) =>
    revision === 0 ? 0 : revisedAt.get(`${id}:${revision}`);
  const selfSourced = selfRatings.map((row) => ({
    ...row,
    availableAtMs: ratingAvailableAt(row, revisionAt(row)),
    source: "self_rating" as const
  }));
  const chatSourced = chatRows.flatMap((row) => {
    const hit = groundedChatInitiation(row, nowMs);
    const revisedAtMs = revisionAt(row);
    const availableAtMs = hit && row.reviewedAt && row.event && revisedAtMs !== undefined
      ? ratingAvailableAt(
          { atMs: hit.atMs, createdAt: row.createdAt, eventAvailableAtMs: eventAvailableAt(row.event) },
          Math.max(revisedAtMs, row.reviewedAt.getTime())
        )
      : null;
    return hit
      ? [{
          id: row.id,
          revision: row.revision,
          atMs: hit.atMs,
          level: hit.level,
          source: "chat_coded" as const,
          eventId: row.event?.id ?? null,
          eventRevision: row.event?.revision ?? null,
          availableAtMs
        }]
      : [];
  });
  const sourced = [...selfSourced, ...chatSourced];
  const evidence: HabitEvidenceRevision[] = sourced
    .map(({ id, revision, source, atMs, availableAtMs, eventId, eventRevision }) => ({
      id, revision, source, atMs, availableAtMs, eventId, eventRevision
    }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.source.localeCompare(b.source));
  return {
    observations: deriveSourcedObservations(sourced),
    historicalObservations: deriveHistoricalSourcedObservations(sourced, nowMs),
    availableObservations: deriveSourcedObservations(sourced.filter((row) => row.availableAtMs !== null && row.availableAtMs <= nowMs)),
    evidence
  };
}

export async function refreshHabitShadowSnapshot(input: {
  db: QuantDb;
  userId: string;
  habitId: string;
  invalidateParameters?: boolean;
}) {
  const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
  if (!definition) throw new Error("QUANT_MODEL_NOT_FOUND");
  const model = await ensureModelVersion(input.db, definition);
  if (input.invalidateParameters) {
    await input.db.personalModelParameter.updateMany({
      where: {
        userId: input.userId,
        scopeType: "habit",
        scopeId: input.habitId,
        modelVersionId: model.id,
        status: "ACTIVE"
      },
      data: { status: "PENDING_REFIT", reason: "evidence_corrected_or_deleted" }
    });
  }
  const [observations, parameters, legacyHabits] = await Promise.all([
    loadHabitStateObservations(input.db, input.userId, input.habitId, 120),
    input.db.personalModelParameter.findMany({
      where: {
        userId: input.userId,
        scopeType: "habit",
        scopeId: input.habitId,
        modelVersionId: model.id,
        status: "ACTIVE"
      },
      select: { parameterKey: true, value: true, reason: true }
    }),
    legacyHabitSourceIds(input.db, input.userId, [input.habitId])
  ]);
  const state = calculateHabitShadowState(
    observations,
    definition.config as unknown as HabitStateParameters,
    Object.fromEntries(parameters.filter(row => usableHabitParameter(row, legacyHabits.has(input.habitId)))
      .map((row) => [row.parameterKey, row.value]))
  );
  await invalidateSubjectSnapshots({
    db: input.db,
    userId: input.userId,
    subjectType: "habit",
    subjectId: input.habitId
  });
  if (!state) return null;
  if (model.status !== "SHADOW" && model.status !== "ACTIVE") {
    throw new Error("QUANT_MODEL_NOT_COMPUTABLE");
  }
  return input.db.quantStateSnapshot.create({
    data: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      modelVersionId: model.id,
      state: { ...state, sourcePolicyVersion: HABIT_SOURCE_POLICY_VERSION },
      evidenceThrough: state.lastEvidenceAtMs === null ? null : new Date(state.lastEvidenceAtMs)
    }
  });
}

export async function markSubjectParametersPendingRefit(input: {
  db: QuantDb;
  userId: string;
  subjectType: "habit" | "ability";
  subjectId: string;
  modelCode: string;
}) {
  const model = await input.db.modelVersion.findFirst({
    where: { code: input.modelCode },
    orderBy: { createdAt: "desc" },
    select: { id: true }
  });
  if (!model) return 0;
  return input.db.personalModelParameter.updateMany({
    where: {
      userId: input.userId,
      scopeType: input.subjectType,
      scopeId: input.subjectId,
      modelVersionId: model.id,
      status: "ACTIVE"
    },
    data: { status: "PENDING_REFIT", reason: "evidence_corrected_or_deleted" }
  });
}
