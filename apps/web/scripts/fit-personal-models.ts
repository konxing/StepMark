import {
  fitPersonalHabitModel,
  PERSONAL_HABIT_FIT_VERSION,
  type HabitStateParameters
} from "@stepmark/core";
import type { Prisma } from "../src/generated/prisma/client";
import { getDb } from "../src/server/db";
import { QUANT_MODELS } from "../src/server/quant-models";
import { ensureModelVersion, loadHabitStateObservations } from "../src/server/quant-snapshots";

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .find((value) => value.startsWith(prefix))
    ?.slice(prefix.length);
}

function asDate(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

async function main() {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const userId = argument("userId");
  const habitId = argument("habitId");
  if (!userId || !uuid.test(userId) || !habitId || !uuid.test(habitId)) {
    throw new Error("Usage: fit-personal-models --userId=<uuid> --habitId=<uuid> [--dry-run]");
  }
  const dryRun = process.argv.includes("--dry-run");
  const db = getDb();
  const habit = await db.habit.findFirst({
    where: { id: habitId, userId, archivedAt: null },
    select: { id: true }
  });
  if (!habit) throw new Error("HABIT_NOT_FOUND");
  const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
  const baseline = QUANT_MODELS.find((model) => model.code === "habit-evidence-baseline-v1");
  if (!definition || !baseline) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const { code, version } = definition;
  const scope = { userId, scopeType: "habit", scopeId: habitId };
  const subject = { userId, subjectType: "habit", subjectId: habitId };

  const readInputs = async (client: Prisma.TransactionClient) => {
    const [observations, active, previous] = await Promise.all([
      loadHabitStateObservations(client, userId, habitId, 500),
      client.personalModelParameter.findMany({
        where: { ...scope, status: "ACTIVE", modelVersion: { code, version } },
        orderBy: { parameterKey: "asc" },
        select: { id: true, parameterKey: true, value: true }
      }),
      client.modelValidationRun.findFirst({
        where: { ...subject, candidateModelVersion: { code }, testThrough: { not: null } },
        orderBy: { testThrough: "desc" },
        select: { id: true, testThrough: true }
      })
    ]);
    return { observations, active, previous };
  };

  const inputs = await readInputs(db);
  const prior = definition.config as unknown as HabitStateParameters;
  const incumbent = { ...prior };
  for (const row of inputs.active) {
    if (row.parameterKey === "alpha" || row.parameterKey === "beta" || row.parameterKey === "rho") {
      incumbent[row.parameterKey] = row.value;
    }
  }
  const result = fitPersonalHabitModel(inputs.observations, prior, {
    testedThrough: inputs.previous?.testThrough?.getTime() ?? null,
    incumbent
  });
  const summary = {
    userId,
    habitId,
    evidenceCount: inputs.observations.length,
    fitted: result.fit.fitted,
    fittedKeys: result.fit.fittedKeys,
    fitterVersion: PERSONAL_HABIT_FIT_VERSION,
    ...result.validation,
    window: result.window,
    holdoutCount: result.holdoutCount,
    candidate: result.candidate,
    baselines: result.baselines
  };
  // Four two-day blocks are the absolute minimum for the existing bootstrap.
  // Let smaller windows accumulate instead of consuming each new day on its own.
  const testedDays = new Set(result.predictions.map((row) => Math.floor(row.atMs / 86_400_000)))
    .size;
  if (dryRun || !result.candidate || testedDays < 8) {
    console.log(JSON.stringify({ ...summary, recorded: false }, null, 2));
    return;
  }

  await db.$transaction(
    async (tx) => {
      const stillOwned = await tx.habit.findFirst({
        where: { id: habitId, userId, archivedAt: null },
        select: { id: true }
      });
      if (!stillOwned || JSON.stringify(await readInputs(tx)) !== JSON.stringify(inputs)) {
        throw new Error("FIT_INPUTS_CHANGED_RETRY");
      }
      const candidateModel = await ensureModelVersion(tx, definition);
      const baselineModel = await ensureModelVersion(tx, baseline);
      const modelScope = { ...scope, modelVersionId: candidateModel.id };
      const { decision, reason } = result.validation;
      if (decision === "ADOPT") {
        await tx.personalModelParameter.updateMany({
          where: { ...modelScope, parameterKey: { in: result.fit.fittedKeys }, status: "ACTIVE" },
          data: { status: "SUPERSEDED" }
        });
      }
      const status =
        decision === "ADOPT" ? "ACTIVE" : decision === "REJECT" ? "REJECTED" : "CANDIDATE";
      const estimates = result.fit.fittedKeys.map((key) => ({
        parameterKey: key,
        value: result.fit.parameters[key],
        posteriorSd: result.fit.posteriorSd[key]!
      }));
      await tx.personalModelParameter.createMany({
        data: estimates.map((estimate) => ({
          ...modelScope,
          ...estimate,
          evidenceCount: result.fit.evidenceCount,
          fittedThrough: asDate(result.window.trainThrough),
          status,
          reason
        }))
      });
      if (decision === "ADOPT") {
        await tx.quantStateSnapshot.updateMany({
          where: { ...subject, modelVersionId: candidateModel.id, staleAt: null },
          data: { staleAt: new Date() }
        });
      }
      await tx.modelValidationRun.create({
        data: {
          ...subject,
          candidateModelVersionId: candidateModel.id,
          baselineModelVersionId: baselineModel.id,
          trainFrom: asDate(result.window.trainFrom),
          trainThrough: asDate(result.window.trainThrough),
          testFrom: asDate(result.window.testFrom),
          testThrough: asDate(result.window.testThrough),
          metrics: {
            candidate: result.candidate,
            baselines: result.baselines,
            holdoutCount: result.holdoutCount,
            testedDays,
            fitterVersion: PERSONAL_HABIT_FIT_VERSION,
            estimates,
            incumbent: { alpha: incumbent.alpha, beta: incumbent.beta, rho: incumbent.rho }
          },
          decision,
          reason,
          rollbackModelVersionId: baselineModel.id
        }
      });
    },
    { isolationLevel: "Serializable" }
  );
  console.log(JSON.stringify({ ...summary, recorded: true }, null, 2));
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "PERSONAL_MODEL_FIT_FAILED");
  process.exitCode = 1;
});
