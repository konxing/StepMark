import type { PrismaClient } from "@/generated/prisma/client";
import { enqueueLearningDualResearch } from "../model-fit/enqueue";
import { readWorkerConfig } from "../model-fit-worker-config";
import { requireModelFitQueueCapacity } from "../model-fit-queue-budget";
import { readTrustedResearchDescribe } from "../native/research-runtime";
import type { LearningDualJob, LearningDualRequest } from "./learning-dual-input";
import {
  LearningDualUnavailable,
  readLearningDualStudy,
  requireLearningTask
} from "./learning-dual-repository";
import { readScorableLearningForecast } from "./learning-dual-service";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { supportsResearchCapability } from "./research-capabilities";
import { LEARNING_DUAL_MODEL as MODEL } from "./research-job-definitions";

export async function requestLearningDualStudy(
  db: PrismaClient,
  ownerId: string,
  seriesKey: string,
  request: LearningDualRequest
) {
  const authorizedAtMs = Date.now();
  const worker = readWorkerConfig();
  const described = worker.enabled ? await readTrustedResearchDescribe() : null;
  if (!described || !supportsResearchCapability(described, {
    modelCode: MODEL.code,
    modelVersion: MODEL.version,
    mode: MODEL.mode,
    stages: MODEL.stages
  })) throw new LearningDualUnavailable("LEARNING_ENGINE_UNAVAILABLE");

  const { consentToResearch: _consentToResearch, ...study } = request;
  const authorization = { authorizedAtMs, goalRevisions: [] };
  const scope = { ownerId, seriesKey, asOfMs: authorizedAtMs };
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${ownerId}::uuid FOR UPDATE`;
    if (!await isAssistantResearchAuthorized(tx, ownerId, authorization)) {
      throw new LearningDualUnavailable("LEARNING_AUTHORIZATION_REVOKED");
    }
    await requireModelFitQueueCapacity(tx, worker.maxQueueDepth);
    let job: LearningDualJob;
    if (study.stage === "forecast") {
      if (study.target.targetFromMs <= authorizedAtMs) {
        throw new LearningDualUnavailable("LEARNING_FORECAST_WINDOW_STARTED");
      }
      await requireLearningTask(tx, { ...study, asOfMs: authorizedAtMs });
      if (study.target.transfer) {
        if (study.target.taskId === study.taskId) {
          throw new LearningDualUnavailable("LEARNING_TRANSFER_TARGET_INVALID");
        }
        await requireLearningTask(tx, {
          taskId: study.target.taskId!,
          taskVersion: study.target.taskVersion!,
          asOfMs: authorizedAtMs
        });
      }
      const evidence = await readLearningDualStudy(tx, { ...study, ...scope });
      job = {
        ...study,
        schemaVersion: 1,
        authorizedAtMs,
        evidenceDigest: evidence.evidenceDigest
      };
    } else {
      const { frozen, label } = await readScorableLearningForecast(tx, { ...study, ...scope });
      job = {
        ...study,
        schemaVersion: 1,
        authorizedAtMs,
        forecastRevision: frozen.revision,
        forecastResponseHash: frozen.responseHash,
        labelId: label.id,
        labelRevision: label.revision
      };
    }
    return enqueueLearningDualResearch(tx, { userId: ownerId, seriesKey, job });
  });
}
