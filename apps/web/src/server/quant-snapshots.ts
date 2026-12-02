import type { Prisma } from "@/generated/prisma/client";
import { QUANT_MODELS, type QuantModelDefinition } from "./quant-models";
import { calculateHabitShadowState, deriveHabitStateObservations } from "./quant-habit-state";
import { deriveSourcedObservations } from "./quant-habit-observation-source";
import { groundedChatInitiation } from "./chat-automaticity";
import type { HabitStateParameters } from "@stepmark/core";

export type QuantDb = Pick<
  Prisma.TransactionClient,
  "modelVersion" | "quantStateSnapshot" | "habitReflection" | "personalModelParameter"
>;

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

export async function getActiveModel(db: QuantDb, kind: "habit" | "ability") {
  return db.modelVersion.findFirst({
    where: { kind, status: "ACTIVE" },
    orderBy: { createdAt: "desc" }
  });
}

export async function saveShadowSnapshot(input: {
  db: QuantDb;
  userId: string;
  subjectType: "habit" | "ability";
  subjectId: string;
  modelCode: string;
  state: Prisma.InputJsonValue;
  evidenceThrough?: Date | null;
}) {
  const definition = QUANT_MODELS.find((model) => model.code === input.modelCode);
  if (!definition) throw new Error("QUANT_MODEL_NOT_FOUND");
  const model = await ensureModelVersion(input.db, definition);
  if (model.status !== "SHADOW" && model.status !== "ACTIVE") {
    throw new Error("QUANT_MODEL_NOT_COMPUTABLE");
  }
  return input.db.quantStateSnapshot.create({
    data: {
      userId: input.userId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      modelVersionId: model.id,
      state: input.state,
      evidenceThrough: input.evidenceThrough ?? null
    }
  });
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

export async function invalidateAllAbilitySnapshots(input: {
  db: QuantDb;
  userId: string;
  now?: Date;
}) {
  return input.db.quantStateSnapshot.updateMany({
    where: { userId: input.userId, subjectType: "ability", staleAt: null },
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
  window?: { from: Date; through: Date }
) {
  const where = { habitId, habit: { userId }, initiationLevel: { not: null } };
  const occurredAt = window ? { gte: window.from, lte: window.through } : undefined;
  const [linked, standalone] = await Promise.all([
    db.habitReflection.findMany({
      where: {
        ...where,
        event: { is: { eligible: true, completed: true, ...(occurredAt ? { occurredAt } : {}) } }
      },
      orderBy: [{ event: { occurredAt: "desc" } }, { id: "desc" }],
      take: limit,
      select: {
        id: true,
        initiationLevel: true,
        revision: true,
        event: { select: { id: true, revision: true, occurredAt: true } }
      }
    }),
    db.habitReflection.findMany({
      where: {
        ...where,
        eventId: null,
        observedAt: { not: null, ...(occurredAt ?? {}) },
        timePrecision: { in: ["day", "exact"] }
      },
      orderBy: [{ observedAt: "desc" }, { id: "desc" }],
      take: limit,
      select: { id: true, initiationLevel: true, revision: true, observedAt: true }
    })
  ]);
  return [
    ...linked.map((row) => ({
      id: row.id,
      atMs: row.event!.occurredAt.getTime(),
      level: row.initiationLevel,
      revision: row.revision,
      eventId: row.event!.id,
      eventRevision: row.event!.revision
    })),
    ...standalone.map((row) => ({
      id: row.id,
      atMs: row.observedAt!.getTime(),
      level: row.initiationLevel,
      revision: row.revision,
      eventId: null,
      eventRevision: null
    }))
  ].sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id));
}

export async function loadHabitStateObservations(
  db: Pick<QuantDb, "habitReflection">,
  userId: string,
  habitId: string,
  limit: number
) {
  return deriveHabitStateObservations((await readHabitSelfRatings(db, userId, habitId, limit)).slice(-limit));
}

export type HabitEvidenceRevision = {
  id: string;
  revision: number;
  source: "self_rating" | "chat_coded";
  atMs: number;
  eventId: string | null;
  eventRevision: number | null;
};

/** Reads one immutable input snapshot together with its ordered evidence identity. */
export async function readHabitObservationSnapshot(
  db: Pick<QuantDb, "habitReflection">,
  userId: string,
  habitId: string,
  limit: number,
  nowMs = Date.now()
) {
  const [selfRows, chatRows] = await Promise.all([
    readHabitSelfRatings(db, userId, habitId, limit),
    db.habitReflection.findMany({
      where: {
        habitId,
        habit: { userId },
        initiationLevel: null,
        aiStatus: "COMPLETED",
        aiConsent: true,
        aiLevel: { not: null },
        aiQuote: { not: null },
        note: { not: null },
        aiPromptVersion: "conversation-intent-v1",
        event: { eligible: true, completed: true }
      },
      orderBy: [{ event: { occurredAt: "desc" } }, { id: "desc" }],
      take: Math.min(limit, 48),
      select: {
        id: true,
        revision: true,
        note: true,
        aiQuote: true,
        aiLevel: true,
        event: { select: { id: true, revision: true, occurredAt: true, opportunityKey: true } }
      }
    })
  ]);
  const selfSourced = selfRows.slice(-limit).map((row) => ({
    ...row,
    source: "self_rating" as const
  }));
  const chatSourced = chatRows.flatMap((row) => {
    const hit = groundedChatInitiation(row, nowMs);
    return hit
      ? [{
          id: row.id,
          revision: row.revision,
          atMs: hit.atMs,
          level: hit.level,
          source: "chat_coded" as const,
          eventId: row.event?.id ?? null,
          eventRevision: row.event?.revision ?? null
        }]
      : [];
  });
  const evidence: HabitEvidenceRevision[] = [...selfSourced, ...chatSourced]
    .map(({ id, revision, source, atMs, eventId, eventRevision }) => ({
      id, revision, source, atMs, eventId, eventRevision
    }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.source.localeCompare(b.source));
  return {
    observations: deriveSourcedObservations([...selfSourced, ...chatSourced]),
    evidence
  };
}

/**
 * Direct self ratings and grounded chat-coded statements as separate sources.
 * Chat statements are shadow evidence only until paired calibration data exists.
 */
export async function loadSourcedHabitObservations(
  db: Pick<QuantDb, "habitReflection">,
  userId: string,
  habitId: string,
  limit: number,
  nowMs = Date.now()
) {
  return (await readHabitObservationSnapshot(db, userId, habitId, limit, nowMs)).observations;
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
  const [observations, parameters] = await Promise.all([
    loadHabitStateObservations(input.db, input.userId, input.habitId, 120),
    input.db.personalModelParameter.findMany({
      where: {
        userId: input.userId,
        scopeType: "habit",
        scopeId: input.habitId,
        modelVersionId: model.id,
        status: "ACTIVE"
      },
      select: { parameterKey: true, value: true }
    })
  ]);
  const state = calculateHabitShadowState(
    observations,
    definition.config as unknown as HabitStateParameters,
    Object.fromEntries(parameters.map((row) => [row.parameterKey, row.value]))
  );
  await invalidateSubjectSnapshots({
    db: input.db,
    userId: input.userId,
    subjectType: "habit",
    subjectId: input.habitId
  });
  if (!state) return null;
  return saveShadowSnapshot({
    db: input.db,
    userId: input.userId,
    subjectType: "habit",
    subjectId: input.habitId,
    modelCode: definition.code,
    state,
    evidenceThrough: state.lastEvidenceAtMs === null ? null : new Date(state.lastEvidenceAtMs)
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
