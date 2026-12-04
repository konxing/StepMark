import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { ApiError } from "./security";
import {
  createGrowthPractice, growthPracticeSelect, practicePredictionInput, practicePredictionOutcome, updateGrowthPractice
} from "./growth-practice";

type Store = Pick<Prisma.TransactionClient, "growthPractice">;
type Scope = { id: string; userId: string };
type Create = z.output<typeof createGrowthPractice>;
type Update = z.output<typeof updateGrowthPractice>;
type Outcome = z.output<typeof practicePredictionOutcome>;

const recordedOutcome = practicePredictionOutcome.extend({
  recordedAt: z.iso.datetime(), source: z.literal("self_report"), brier: z.number().min(0).max(1).nullable()
});
const storedPrediction = practicePredictionInput.extend({
  issuedAt: z.iso.datetime(), resolution: recordedOutcome.nullable(), previous: z.array(recordedOutcome).max(16)
});

export function readPracticePrediction(value: unknown) {
  if (value === null || value === undefined) return null;
  const parsed = storedPrediction.safeParse(value);
  if (!parsed.success || parsed.data.issuedAt >= parsed.data.deadline) throw new ApiError(409, "PRACTICE_PREDICTION_INVALID");
  return parsed.data;
}

export async function createPracticeRow(db: Store, userId: string, input: Create, now = new Date()) {
  const { prediction, ...fields } = input;
  const where = { userId_requestId: { userId, requestId: input.requestId } };
  const replay = (practice: Prisma.GrowthPracticeGetPayload<{ select: typeof growthPracticeSelect }>) => {
    const previous = readPracticePrediction(practice.prediction);
    if (practice.dimension !== fields.dimension || practice.title !== fields.title || practice.question !== fields.question ||
        practice.nextAction !== fields.nextAction || practice.successCriteria !== fields.successCriteria ||
        Boolean(previous) !== Boolean(prediction) || (prediction && (
          previous?.event !== prediction.event || previous.probability !== prediction.probability ||
          previous.deadline !== prediction.deadline || previous.check !== prediction.check))) {
      throw new ApiError(409, "GROWTH_PRACTICE_REQUEST_REUSED");
    }
    return { practice, created: false };
  };
  const earlier = await db.growthPractice.findUnique({ where, select: growthPracticeSelect });
  if (earlier) return replay(earlier);
  if (prediction && Date.parse(prediction.deadline) <= now.getTime()) throw new ApiError(400, "PRACTICE_PREDICTION_DEADLINE_PAST");
  const created = await db.growthPractice.createMany({
    data: { ...fields, userId, ...(prediction ? { prediction: { ...prediction, issuedAt: now.toISOString(), resolution: null, previous: [] } } : {}) },
    skipDuplicates: true
  });
  const practice = await db.growthPractice.findUniqueOrThrow({ where, select: growthPracticeSelect });
  return created.count === 1 ? { practice, created: true } : replay(practice);
}

export async function currentPractice(db: Store, scope: Scope, revision: number) {
  const practice = await db.growthPractice.findFirst({ where: scope, select: growthPracticeSelect });
  if (!practice) throw new ApiError(404, "GROWTH_PRACTICE_NOT_FOUND");
  if (practice.revision !== revision) throw new ApiError(409, "GROWTH_PRACTICE_CHANGED");
  return practice;
}

export async function revisePractice(db: Store, scope: Scope, revision: number,
  fields: Prisma.GrowthPracticeUpdateManyMutationInput, openOnly: boolean) {
  const [practice] = await db.growthPractice.updateManyAndReturn({
    where: { ...scope, revision, ...(openOnly ? { completedAt: null } : {}) },
    data: { ...fields, revision: { increment: 1 } }, select: growthPracticeSelect
  });
  if (!practice) throw new ApiError(409, "GROWTH_PRACTICE_CHANGED");
  return practice;
}

export async function updatePracticeRow(db: Store, scope: Scope, input: Update, now = new Date()) {
  const { revision, complete, ...fields } = input;
  const current = await currentPractice(db, scope, revision);
  const prediction = readPracticePrediction(current.prediction);
  if (prediction && (fields.dimension !== "prediction" || (complete && !prediction.resolution))) {
    throw new ApiError(409, "PRACTICE_PREDICTION_PENDING");
  }
  return revisePractice(db, scope, revision, { ...fields, completedAt: complete ? now : null }, true);
}

export async function settlePracticePrediction(db: Store, scope: Scope, revision: number, input: Outcome, now = new Date()) {
  const current = await currentPractice(db, scope, revision);
  const prediction = readPracticePrediction(current.prediction);
  if (!prediction) throw new ApiError(409, "PRACTICE_PREDICTION_NOT_ISSUED");
  if (now.getTime() < Date.parse(prediction.deadline)) throw new ApiError(409, "PRACTICE_PREDICTION_NOT_DUE");
  if (prediction.resolution?.outcome === input.outcome && prediction.resolution.evidence === input.evidence) return current;
  if (prediction.previous.length >= 16) throw new ApiError(409, "PRACTICE_PREDICTION_REVISION_LIMIT");
  const brier = input.outcome === "unknown" ? null : (prediction.probability - (input.outcome === "occurred" ? 1 : 0)) ** 2;
  return revisePractice(db, scope, revision, { prediction: {
    ...prediction,
    resolution: { ...input, brier, recordedAt: now.toISOString(), source: "self_report" },
    previous: prediction.resolution ? [...prediction.previous, prediction.resolution] : prediction.previous
  } }, false);
}
