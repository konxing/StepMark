import type { PrismaClient } from "@/generated/prisma/client";

/** Source correction only; the mathematical model and adoption criteria are unchanged. */
export const HABIT_SOURCE_POLICY_VERSION = "explicit-self-rating-v2";
const parameterTag = `[source-policy:${HABIT_SOURCE_POLICY_VERSION}]`;

export function habitParameterReason(reason: string) {
  return `${reason.slice(0, 499 - parameterTag.length)} ${parameterTag}`;
}

export function usableHabitParameter(row: { reason?: string }, legacySourcePresent: boolean) {
  return !legacySourcePresent || row.reason?.includes(parameterTag) === true;
}

export function usableHabitSourceValue(value: unknown, legacySourcePresent: boolean) {
  return !legacySourcePresent || (value !== null && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).sourcePolicyVersion === HABIT_SOURCE_POLICY_VERSION);
}

/** One owner-scoped query gates only habits that actually contain the old automatic source. */
export async function legacyHabitSourceIds(db: Pick<PrismaClient, "habitReflection">, userId: string, habitIds: readonly string[]) {
  if (!habitIds.length) return new Set<string>();
  const rows = await db.habitReflection.findMany({
    where: { habit: { userId }, habitId: { in: [...new Set(habitIds)] }, aiPromptVersion: "literal-self-report-v1" },
    distinct: ["habitId"], select: { habitId: true }
  });
  return new Set(rows.map(row => row.habitId));
}
