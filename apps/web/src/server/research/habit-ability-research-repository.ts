import type { Prisma } from "@/generated/prisma/client";
import { REPORTED_WORK_RUBRICS } from "../work-evidence";
import { canonicalJsonText, sha256Text } from "../evidence-trace";

export const HABIT_ABILITY_CODES = ["thinking", "expression", "observation", "prediction"] as const;
export type HabitAbilityCode = (typeof HABIT_ABILITY_CODES)[number];
export type HabitIndicator = "initiation" | "execution" | "practice_volume";

export type LaggedTargetObservation = Readonly<{
  participantKey: string;
  targetKey: string;
  taskId: string;
  occurredAtMs: number;
  availableAtMs: number;
  abilityLevel: number;
  difficulty: "easy" | "moderate" | "hard";
  assistance: string;
  independentContribution: boolean;
  reviewStatus: string;
  targetScale: "ordinal_0_4";
}>;

/** habitId is application scope metadata; the Rust IPC mapper deliberately omits it. */
export type LaggedHabitObservation = Readonly<{
  participantKey: string;
  habitId: string;
  occurredAtMs: number;
  availableAtMs: number;
  value: number;
  taskId?: string;
  source: "habit_event" | "habit_reflection";
}>;

export type HabitAbilityResearchSnapshot = Readonly<{
  participantKey: string;
  habitId: string;
  abilityCode: HabitAbilityCode;
  habitIndicator: HabitIndicator;
  asOfMs: number;
  windowStartMs: number;
  windowEndMs: number;
  observations: LaggedTargetObservation[];
  habit: LaggedHabitObservation[];
  inputRevisionText: string;
  inputRevisionHash: string;
  inputRevision: string;
}>;

export type HabitAbilitySnapshotInput = Readonly<{
  userId: string;
  habitId: string;
  abilityCode: HabitAbilityCode;
  habitIndicator: HabitIndicator;
  asOfMs: number;
  windowStartMs?: number;
  windowEndMs?: number;
}>;

type RepositoryDb = Pick<
  Prisma.TransactionClient,
  "habit" | "workEvidence" | "habitEvent" | "habitReflection"
>;

const targetSelection = {
  id: true,
  revision: true,
  taskId: true,
  observedOn: true,
  createdAt: true,
  behaviorLevel: true,
  taskDifficulty: true,
  assistanceLevel: true,
  independentContribution: true,
  reviewStatus: true
} as const;

const eventSelection = {
  id: true,
  eligible: true,
  completed: true,
  occurredAt: true,
  createdAt: true,
  revision: true
} as const;

const reflectionSelection = {
  id: true,
  eventId: true,
  initiationLevel: true,
  executionLevel: true,
  observedAt: true,
  reviewedAt: true,
  reviewStatus: true,
  revision: true,
  createdAt: true,
  event: { select: { occurredAt: true } }
} as const;

type TargetRow = Prisma.WorkEvidenceGetPayload<{ select: typeof targetSelection }>;
type EventRow = Prisma.HabitEventGetPayload<{ select: typeof eventSelection }>;
type ReflectionRow = Prisma.HabitReflectionGetPayload<{ select: typeof reflectionSelection }>;

function timestamp(value: number, code: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(code);
  return value;
}

function insideWindow(occurredAtMs: number, availableAtMs: number, input: {
  asOfMs: number;
  windowStartMs: number;
  windowEndMs: number;
}): boolean {
  return occurredAtMs >= input.windowStartMs &&
    occurredAtMs <= input.windowEndMs &&
    occurredAtMs <= input.asOfMs &&
    availableAtMs <= input.asOfMs;
}

function toTarget(row: TargetRow, userId: string): LaggedTargetObservation | null {
  if (
    !row.observedOn ||
    row.taskId === null || row.behaviorLevel === null ||
    row.behaviorLevel < 0 || row.behaviorLevel > 4 ||
    !["easy", "moderate", "hard"].includes(row.taskDifficulty)
  ) return null;
  const occurredAtMs = row.observedOn.getTime();
  const availableAtMs = Math.max(occurredAtMs, row.createdAt.getTime());
  return {
    participantKey: userId,
    targetKey: `work-evidence:${row.id}`,
    taskId: row.taskId,
    occurredAtMs,
    availableAtMs,
    abilityLevel: row.behaviorLevel,
    difficulty: row.taskDifficulty as LaggedTargetObservation["difficulty"],
    assistance: row.assistanceLevel,
    independentContribution: row.independentContribution,
    reviewStatus: row.reviewStatus,
    targetScale: "ordinal_0_4"
  };
}

function eventToHabit(row: EventRow, userId: string, habitId: string): LaggedHabitObservation | null {
  if (!row.eligible) return null;
  const occurredAtMs = row.occurredAt.getTime();
  return {
    participantKey: userId,
    habitId,
    occurredAtMs,
    availableAtMs: Math.max(occurredAtMs, row.createdAt.getTime()),
    value: row.completed ? 1 : 0,
    taskId: row.id,
    source: "habit_event"
  };
}

function reflectionToHabit(
  row: ReflectionRow,
  input: HabitAbilitySnapshotInput
): LaggedHabitObservation | null {
  const value = input.habitIndicator === "initiation" ? row.initiationLevel : row.executionLevel;
  if (value === null || value < 0 || value > 4) return null;
  const observed = row.observedAt ?? row.event?.occurredAt;
  if (!observed) return null;
  const occurredAtMs = observed.getTime();
  const availableAtMs = Math.max(
    occurredAtMs,
    row.createdAt.getTime(),
    row.reviewedAt?.getTime() ?? 0
  );
  return {
    participantKey: input.userId,
    habitId: input.habitId,
    occurredAtMs,
    availableAtMs,
    value,
    ...(row.eventId ? { taskId: row.eventId } : {}),
    source: "habit_reflection"
  };
}

/**
 * Build one owner's lagged input. Raw WorkEvidence quotes and every reflection
 * note/quote are intentionally absent from both the selections and the revision.
 */
export async function readHabitAbilityResearchSnapshot(
  db: RepositoryDb,
  rawInput: HabitAbilitySnapshotInput
): Promise<HabitAbilityResearchSnapshot> {
  const asOfMs = timestamp(rawInput.asOfMs, "RESEARCH_AS_OF_INVALID");
  const windowStartMs = timestamp(rawInput.windowStartMs ?? 0, "RESEARCH_WINDOW_INVALID");
  const windowEndMs = timestamp(rawInput.windowEndMs ?? asOfMs, "RESEARCH_WINDOW_INVALID");
  if (windowStartMs > windowEndMs || windowEndMs > asOfMs) {
    throw new Error("RESEARCH_WINDOW_INVALID");
  }
  if (!HABIT_ABILITY_CODES.includes(rawInput.abilityCode)) throw new Error("RESEARCH_ABILITY_INVALID");
  const input = { ...rawInput, asOfMs, windowStartMs, windowEndMs };
  const asOf = new Date(asOfMs);

  const ownedHabit = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId },
    select: { id: true }
  });
  if (!ownedHabit) throw new Error("RESEARCH_HABIT_NOT_FOUND");

  const [targetRows, eventRows, reflectionRows] = await Promise.all([
    db.workEvidence.findMany({
      where: {
        userId: input.userId,
        abilityCode: input.abilityCode,
        rubric: { notIn: [...REPORTED_WORK_RUBRICS] },
        reviewStatus: { in: ["system_verified", "user_confirmed"] },
        independentContribution: true,
        assistanceLevel: { in: ["independent", "tool_assisted"] },
        observedOn: { not: null, gte: new Date(windowStartMs), lte: new Date(windowEndMs) },
        createdAt: { lte: asOf },
        taskId: { not: null },
        behaviorLevel: { gte: 0, lte: 4 },
        taskDifficulty: { in: ["easy", "moderate", "hard"] }
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 1000,
      select: targetSelection
    }),
    db.habitEvent.findMany({
      where: { habitId: input.habitId, habit: { userId: input.userId }, createdAt: { lte: asOf } },
      orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
      take: 1000,
      select: eventSelection
    }),
    db.habitReflection.findMany({
      where: { habitId: input.habitId, habit: { userId: input.userId }, createdAt: { lte: asOf } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 1000,
      select: reflectionSelection
    })
  ]);

  const observations = targetRows
    .map((row) => toTarget(row, input.userId))
    .filter((row): row is LaggedTargetObservation => row !== null)
    .filter((row) => insideWindow(row.occurredAtMs, row.availableAtMs, input))
    .sort((a, b) => a.occurredAtMs - b.occurredAtMs || a.targetKey.localeCompare(b.targetKey));

  const habit = (
    input.habitIndicator === "practice_volume"
      ? eventRows.map((row) => eventToHabit(row, input.userId, input.habitId))
      : reflectionRows.map((row) => reflectionToHabit(row, input))
  )
    .filter((row): row is LaggedHabitObservation => row !== null)
    .filter((row) => insideWindow(row.occurredAtMs, row.availableAtMs, input))
    .sort((a, b) =>
      a.occurredAtMs - b.occurredAtMs ||
      a.source.localeCompare(b.source) ||
      (a.taskId ?? "").localeCompare(b.taskId ?? "")
    );

  const revisionPayload = {
    format: "stepmark-habit-ability-lagged-snapshot-v1",
    participantKey: input.userId,
    habitId: input.habitId,
    abilityCode: input.abilityCode,
    habitIndicator: input.habitIndicator,
    asOfMs,
    windowStartMs,
    windowEndMs,
    observations,
    habit
  };
  const inputRevisionText = canonicalJsonText(revisionPayload);
  const inputRevisionHash = sha256Text(inputRevisionText);
  return {
    ...revisionPayload,
    observations,
    habit,
    inputRevisionText,
    inputRevisionHash,
    inputRevision: `sha256:${inputRevisionHash}`
  };
}
