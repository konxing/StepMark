import type { PrismaClient } from "@/generated/prisma/client";
import { enqueueHierarchicalHabitResearch, ModelFitQueueFullError } from "../model-fit-queue";
import { readWorkerConfig } from "../model-fit-worker-config";
import { readTrustedResearchDescribe } from "../native/research-runtime";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { type HierarchicalHabitJob, type HierarchicalHabitRequest } from "./hierarchical-habit-input";
import { HierarchicalHabitUnavailable, readHierarchicalStudy } from "./hierarchical-habit-repository";
import { readScorableHierarchicalForecast } from "./hierarchical-habit-service";
import { supportsResearchCapability } from "./research-capabilities";
import { HIERARCHICAL_HABIT_MODEL as MODEL } from "./research-job-definitions";

export async function requestHierarchicalHabitStudy(
  db: PrismaClient, ownerId: string, habitId: string, request: HierarchicalHabitRequest
) {
  const authorizedAtMs = Date.now();
  const worker = readWorkerConfig();
  const described = worker.enabled ? await readTrustedResearchDescribe() : null;
  if (!described || !supportsResearchCapability(described, {
    modelCode: MODEL.code, modelVersion: MODEL.version, mode: MODEL.mode, stages: MODEL.stages
  })) throw new HierarchicalHabitUnavailable("HIERARCHICAL_ENGINE_UNAVAILABLE");

  const { consentToResearch: _consentToResearch, ...study } = request;
  const authorization = { authorizedAtMs, goalRevisions: [] };
  const scope = { ownerId, targetId: habitId, asOfMs: authorizedAtMs };
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${ownerId}::uuid FOR UPDATE`;
    if (!await isAssistantResearchAuthorized(tx, ownerId, authorization)) {
      throw new HierarchicalHabitUnavailable("HIERARCHICAL_AUTHORIZATION_REVOKED");
    }
    if (!await tx.habit.findFirst({ where: { id: habitId, userId: ownerId, archivedAt: null }, select: { id: true } })) {
      throw new HierarchicalHabitUnavailable("HIERARCHICAL_HABIT_NOT_FOUND");
    }
    const depth = await tx.modelFitJob.count({ where: { status: { in: ["PENDING", "CLAIMED"] } } });
    if (depth >= worker.maxQueueDepth) throw new ModelFitQueueFullError();
    let job: HierarchicalHabitJob;
    if (study.stage === "forecast") {
      if (study.target.targetFromMs <= Date.now()) {
        throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_WINDOW_STARTED");
      }
      const evidence = await readHierarchicalStudy(tx, { ...study, ...scope });
      job = {
        ...study, schemaVersion: 1, authorizedAtMs,
        calibrationDigest: evidence.calibrationDigest, evidenceDigest: evidence.evidenceDigest
      };
    } else {
      const { frozen, label } = await readScorableHierarchicalForecast(tx, { ...study, ...scope });
      job = {
        ...study, schemaVersion: 1, authorizedAtMs, forecastRevision: frozen.revision,
        forecastResponseHash: frozen.responseHash, labelId: label.id, labelRevision: label.revision
      };
    }
    return enqueueHierarchicalHabitResearch(tx, { userId: ownerId, habitId, job });
  });
}
