import { studyAbilityVolatility, type AbilityStateParameters } from "@stepmark/core";
import type { PrismaClient } from "@/generated/prisma/client";
import { QUANT_MODELS } from "./quant-models";

export type TaskCalibrationInfo = {
  version: string;
  rubricVersion: string;
  effectiveFromMs: number;
};
export type AbilityCalibrationStatus = "calibrated" | "mixed_scales" | "uncalibrated";

const ID_PATTERN = /^[a-z0-9][a-z0-9_.-]{1,79}$/;

/**
 * A task only supports calibrated ability research when it publishes a
 * calibration version tied to the same rubric, with an effective date. Anything
 * else is descriptive task performance, never a calibrated theta.
 */
export function parseTaskCalibration(
  calibration: unknown,
  rubricVersion: string | null
): TaskCalibrationInfo | null {
  if (!calibration || typeof calibration !== "object" || Array.isArray(calibration)) return null;
  const raw = calibration as Record<string, unknown>;
  if (rubricVersion === null || raw.rubricVersion !== rubricVersion) return null;
  if (typeof raw.calibrationVersion !== "string" || !ID_PATTERN.test(raw.calibrationVersion))
    return null;
  if (typeof raw.effectiveFrom !== "string") return null;
  const effectiveFromMs = Date.parse(raw.effectiveFrom);
  if (!Number.isFinite(effectiveFromMs)) return null;
  return { version: raw.calibrationVersion, rubricVersion, effectiveFromMs };
}

/**
 * Research-only ability volatility study. Reads verified, independent work evidence
 * for one ability, accepts only rows in one task/rubric calibration group observed
 * after that calibration took effect, and reports the group instead of silently
 * merging scales. Writes nothing; parameters never enter ACTIVE and theta stays null.
 */
export async function runAbilityVolatilityResearch(
  db: Pick<PrismaClient, "workEvidence" | "task">,
  input: { userId: string; abilityCode: string }
) {
  const definition = QUANT_MODELS.find((model) => model.code === "ability-dynamic-irt-v1");
  if (!definition) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const config = definition.config as unknown as AbilityStateParameters;
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.userId,
      abilityCode: input.abilityCode,
      behaviorLevel: { not: null },
      reviewStatus: { in: ["system_verified", "user_confirmed"] },
      independentContribution: true,
      observedOn: { not: null },
      taskId: { not: null }
    },
    orderBy: { observedOn: "asc" },
    take: 500,
    select: { id: true, behaviorLevel: true, observedOn: true, createdAt: true, taskId: true }
  });
  const taskIds = [...new Set(rows.map((row) => row.taskId).filter((id): id is string => !!id))];
  const tasks = taskIds.length
    ? await db.task.findMany({
        where: { id: { in: taskIds } },
        select: { id: true, calibration: true, rubricVersion: true }
      })
    : [];
  const calibrationByTask = new Map(
    tasks.map((task) => [task.id, parseTaskCalibration(task.calibration, task.rubricVersion)])
  );

  const groups = new Map<
    string,
    { taskId: string; calibration: TaskCalibrationInfo; rows: typeof rows }
  >();
  for (const row of rows) {
    const calibration = row.taskId ? calibrationByTask.get(row.taskId) : null;
    const level = row.behaviorLevel;
    const at = (row.observedOn ?? row.createdAt).getTime();
    if (
      !calibration ||
      row.taskId === null ||
      level === null ||
      !Number.isInteger(level) ||
      level < 0 ||
      level > 4 ||
      at < calibration.effectiveFromMs
    )
      continue;
    const key = `${row.taskId}:${calibration.version}`;
    const group = groups.get(key) ?? { taskId: row.taskId, calibration, rows: [] as typeof rows };
    group.rows.push(row);
    groups.set(key, group);
  }
  const ranked = [...groups.entries()].sort(
    ([aKey, a], [bKey, b]) => b.rows.length - a.rows.length || aKey.localeCompare(bKey)
  );
  const chosen = ranked[0]?.[1];
  const calibrationStatus: AbilityCalibrationStatus = !chosen
    ? "uncalibrated"
    : ranked.length > 1
      ? "mixed_scales"
      : "calibrated";
  const used = chosen?.rows ?? [];
  const observations = used.map((row) => ({
    id: row.id,
    atMs: (row.observedOn ?? row.createdAt).getTime(),
    level: row.behaviorLevel as 0 | 1 | 2 | 3 | 4
  }));
  const study = studyAbilityVolatility({
    observations,
    parameters: { ...config, calibrated: calibrationStatus !== "uncalibrated" }
  });
  return {
    kind: "ability_volatility_v1",
    abilityCode: input.abilityCode,
    modelCode: definition.code,
    modelVersion: definition.version,
    evidenceRows: rows.length,
    // A latent ability is only claimed on one verified calibration scale.
    calibrated: calibrationStatus === "calibrated",
    calibration: {
      status: calibrationStatus,
      taskId: chosen?.taskId ?? null,
      calibrationVersion: chosen?.calibration.version ?? null,
      rubricVersion: chosen?.calibration.rubricVersion ?? null,
      effectiveFrom:
        chosen === undefined ? null : new Date(chosen.calibration.effectiveFromMs).toISOString(),
      usableRows: used.length,
      excludedRows: rows.length - used.length
    },
    ...study
  };
}
