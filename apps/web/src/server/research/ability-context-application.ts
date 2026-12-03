import type { PrismaClient } from "@/generated/prisma/client";
import { enqueueAbilityContextResearch } from "../model-fit/enqueue";
import { readWorkerConfig } from "../model-fit-worker-config";
import { requireModelFitQueueCapacity } from "../model-fit-queue-budget";
import { readTrustedResearchDescribe } from "../native/research-runtime";
import type { AbilityContextJob, AbilityContextRequest } from "./ability-context-input";
import {
  AbilityContextUnavailable,
  readAbilityContextStudy,
  readAbilityContextTarget
} from "./ability-context-repository";
import { readScorableAbilityContextForecast } from "./ability-context-service";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { supportsResearchCapability, type AbilityCode } from "./research-capabilities";
import { ABILITY_CONTEXT_MODEL as MODEL } from "./research-job-definitions";

export async function requestAbilityContextStudy(
  db: PrismaClient,
  ownerId: string,
  abilityCode: AbilityCode,
  request: AbilityContextRequest
) {
  const authorizedAtMs = Date.now();
  const worker = readWorkerConfig();
  const described = worker.enabled ? await readTrustedResearchDescribe() : null;
  if (!described || !supportsResearchCapability(described, {
    modelCode: MODEL.code, modelVersion: MODEL.version, mode: MODEL.mode, stages: MODEL.stages
  })) throw new AbilityContextUnavailable("ABILITY_CONTEXT_ENGINE_UNAVAILABLE");

  const { consentToResearch: _consentToResearch, ...study } = request;
  const authorization = { authorizedAtMs, goalRevisions: [] };
  const scope = { ownerId, abilityCode, asOfMs: authorizedAtMs };
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${ownerId}::uuid FOR UPDATE`;
    if (!await isAssistantResearchAuthorized(tx, ownerId, authorization)) {
      throw new AbilityContextUnavailable("ABILITY_CONTEXT_AUTHORIZATION_REVOKED");
    }
    await requireModelFitQueueCapacity(tx, worker.maxQueueDepth);
    let job: AbilityContextJob;
    if (study.stage === "forecast") {
      if (study.target.targetFromMs <= authorizedAtMs) {
        throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_WINDOW_STARTED");
      }
      const evidence = await readAbilityContextStudy(tx, { ...study, ...scope });
      const target = await readAbilityContextTarget(tx, { ...study, ...scope });
      job = {
        ...study, schemaVersion: 1, authorizedAtMs,
        calibrationDigest: evidence.calibrationDigest,
        evidenceDigest: evidence.evidenceDigest,
        contextDigest: target.contextDigest,
        targetContextRevision: target.revision
      };
    } else {
      const { frozen, label } = await readScorableAbilityContextForecast(tx, {
        ...study, ...scope
      });
      job = {
        ...study, schemaVersion: 1, authorizedAtMs,
        forecastRevision: frozen.revision,
        forecastResponseHash: frozen.responseHash,
        labelId: label.id,
        labelRevision: label.revision
      };
    }
    return enqueueAbilityContextResearch(tx, { userId: ownerId, abilityCode, job });
  });
}
