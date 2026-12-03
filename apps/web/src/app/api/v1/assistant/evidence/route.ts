import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { assistanceLevelSchema, timePrecisionSchema } from "@stepmark/contracts";
import { coreAbilityCodes } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import { getDb } from "@/server/db";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
import {
  invalidateSubjectSnapshots,
  markSubjectParametersPendingRefit
} from "@/server/quant-snapshots";
import { validateClientLocalDate } from "@/server/assistant-command";
import { WORK_EVIDENCE_RUBRIC, workDomains, workEvidenceSelect } from "@/server/work-evidence";
import { enqueueWorkEvidenceHabitAbilityResearch } from "@/server/work-evidence-store";
import { enqueueAbilityEvidenceResearch } from "@/server/model-fit/enqueue";

export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store" };
const pageSize = 12;
const correctionSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    outcomeQuote: z.string().trim().min(6).max(180).nullable().optional(),
    abilityCode: z.enum(coreAbilityCodes).nullable().optional(),
    taskId: z.string().trim().min(1).max(100).nullable().optional(),
    observedOn: z.iso.date().nullable().optional(),
    subdimension: z.string().trim().min(1).max(80).nullable().optional(),
    behaviorLevel: z.number().int().min(0).max(4).nullable().optional(),
    assistanceLevel: assistanceLevelSchema.optional(),
    independentContribution: z.boolean().optional(),
    taskDifficulty: z.enum(["easy", "moderate", "hard", "unknown"]).optional(),
    reviewStatus: z.enum(["provisional", "user_confirmed", "rejected"]).optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    timePrecision: timePrecisionSchema.optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Object.keys(value).every((key) => key === "expectedRevision")) {
      ctx.addIssue({ code: "custom", message: "at least one corrected field is required" });
    }
  });

export async function GET(request: NextRequest) {
  try {
    const { userId } = await principalFromRequest(request);
    const rawOffset = request.nextUrl.searchParams.get("offset") ?? "0";
    if (!/^(0|[1-9]\d{0,4})$/u.test(rawOffset)) throw new ApiError(400, "INVALID_OFFSET");
    const offset = Number(rawOffset);
    const now = new Date();
    const localDate =
      request.nextUrl.searchParams.get("localDate") ?? now.toISOString().slice(0, 10);
    try {
      validateClientLocalDate(localDate, now);
    } catch {
      throw new ApiError(400, "INVALID_LOCAL_DATE");
    }
    const start = new Date(localDate + "T00:00:00.000Z");
    start.setUTCDate(start.getUTCDate() - 29);
    const firstDay = start.toISOString().slice(0, 10);
    const db = getDb();
    const [items, rows] = await Promise.all([
      db.workEvidence.findMany({
        where: { userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: offset,
        take: pageSize + 1,
        select: workEvidenceSelect
      }),
      // Keep the earliest report when older data contains the same action
      // under multiple domains. Summaries stay inside the reported date window.
      db.$queryRaw<{ domain: string; reportedDays: number; outcomeDays: number }[]>`
        SELECT recent."domain", COUNT(DISTINCT recent."reportDay")::int AS "reportedDays",
          COUNT(DISTINCT recent."reportDay") FILTER (
            WHERE recent."stage" = 2 AND recent."rubric" = ${WORK_EVIDENCE_RUBRIC}
          )::int AS "outcomeDays"
        FROM "WorkEvidence" AS recent
        WHERE recent."userId" = ${userId}::uuid
          AND recent."reviewStatus" <> 'rejected'
          AND recent."reportDay" BETWEEN ${firstDay} AND ${localDate}
          AND NOT EXISTS (
            SELECT 1
            FROM "WorkEvidence" AS earlier
            WHERE earlier."userId" = recent."userId" AND earlier."digest" = recent."digest"
              AND earlier."reviewStatus" <> 'rejected'
              AND (earlier."createdAt",earlier."id") < (recent."createdAt",recent."id")
          )
        GROUP BY recent."domain"
      `
    ]);
    const byDomain = new Map(rows.map((row) => [row.domain, row]));
    const summary = Object.entries(workDomains).map(([domain, label]) => {
      const row = byDomain.get(domain);
      return {
        domain,
        label,
        reportedDays: row?.reportedDays ?? 0,
        outcomeDays: row?.outcomeDays ?? 0
      };
    });
    const page = items.slice(0, pageSize).map((item) => ({
      ...item,
      outcomeNeedsReview: !!item.outcomeQuote && item.rubric !== WORK_EVIDENCE_RUBRIC
    }));
    return NextResponse.json(
      {
        items: page,
        summary,
        labels: workDomains,
        nextOffset: items.length > pageSize ? offset + pageSize : null
      },
      { headers }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const id = z.uuid().safeParse(request.nextUrl.searchParams.get("id"));
    if (!id.success) throw new ApiError(404, "NOT_FOUND");
    const input = await boundedJson(request, correctionSchema, 4096);
    await enforceRateLimit("work-evidence-correct", principal.userId, 40, 60 * 60 * 1000);
    const db = getDb();
    const updated = await db.$transaction(async (tx) => {
      const previous = await tx.workEvidence.findFirst({
        where: { id: id.data, userId: principal.userId },
        select: {
          revision: true,
          domain: true,
          reportDay: true,
          taskId: true,
          observedOn: true,
          outcomeQuote: true,
          stage: true,
          abilityCode: true,
          subdimension: true,
          behaviorLevel: true,
          assistanceLevel: true,
          independentContribution: true,
          taskDifficulty: true,
          reviewStatus: true,
          confidence: true,
          timePrecision: true
        }
      });
      if (!previous) throw new ApiError(404, "NOT_FOUND");
      if (previous.revision !== input.expectedRevision)
        throw new ApiError(409, "STALE_WORK_EVIDENCE_REVISION");
      if (input.observedOn && input.observedOn > previous.reportDay)
        throw new ApiError(400, "ACTION_AFTER_REPORT");
      const data: Prisma.WorkEvidenceUpdateManyMutationInput = { revision: { increment: 1 } };
      if (input.outcomeQuote !== undefined) {
        data.outcomeQuote = input.outcomeQuote;
        data.stage = input.outcomeQuote === null ? 1 : 2;
      }
      if (input.abilityCode !== undefined) data.abilityCode = input.abilityCode;
      if (input.taskId !== undefined) data.taskId = input.taskId;
      if (input.observedOn !== undefined) {
        data.observedOn = input.observedOn ? new Date(input.observedOn + "T00:00:00Z") : null;
        data.timePrecision = input.observedOn ? "day" : "unknown";
      }
      if (input.subdimension !== undefined) data.subdimension = input.subdimension;
      if (input.behaviorLevel !== undefined) data.behaviorLevel = input.behaviorLevel;
      if (input.assistanceLevel !== undefined) data.assistanceLevel = input.assistanceLevel;
      if (input.independentContribution !== undefined)
        data.independentContribution = input.independentContribution;
      if (input.taskDifficulty !== undefined) data.taskDifficulty = input.taskDifficulty;
      if (input.reviewStatus !== undefined) data.reviewStatus = input.reviewStatus;
      if (input.confidence !== undefined) data.confidence = input.confidence;
      if (input.timePrecision !== undefined && input.observedOn === undefined)
        data.timePrecision = input.timePrecision;
      const result = await tx.workEvidence.updateMany({
        where: { id: id.data, userId: principal.userId, revision: input.expectedRevision },
        data
      });
      if (result.count !== 1) throw new ApiError(409, "STALE_WORK_EVIDENCE_REVISION");
      await tx.auditLog.create({
        data: {
          userId: principal.userId,
          action: "work_evidence.correct",
          subject: id.data,
          details: {
            previous: { ...previous, observedOn: previous.observedOn?.toISOString() ?? null },
            next: input,
            revision: previous.revision + 1
          }
        }
      });
      const previousSubject = previous.abilityCode ?? previous.domain;
      const nextSubject =
        input.abilityCode === undefined ? previousSubject : (input.abilityCode ?? previous.domain);
      const affectedSubjects = new Set([previousSubject, nextSubject]);
      for (const subjectId of affectedSubjects) {
        await invalidateSubjectSnapshots({
          db: tx,
          userId: principal.userId,
          subjectType: "ability",
          subjectId
        });
        await markSubjectParametersPendingRefit({
          db: tx,
          userId: principal.userId,
          subjectType: "ability",
          subjectId,
          modelCode: "ability-dynamic-irt-v1"
        });
      }
      await enqueueAbilityEvidenceResearch(tx, {
        userId: principal.userId,
        abilityCodes: [...affectedSubjects],
        source: "correction"
      });
      await enqueueWorkEvidenceHabitAbilityResearch(tx, {
        userId: principal.userId,
        abilityCodes: [...affectedSubjects],
        source: "correction"
      });
      return tx.workEvidence.findUniqueOrThrow({
        where: { id: id.data },
        select: workEvidenceSelect
      });
    });
    return NextResponse.json({ evidence: updated }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const id = z.uuid().safeParse(request.nextUrl.searchParams.get("id"));
    if (!id.success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("work-evidence-delete", principal.userId, 40, 60 * 60 * 1000);
    const db = getDb();
    await db.$transaction(async (tx) => {
      const existing = await tx.workEvidence.findFirst({
        where: { id: id.data, userId: principal.userId },
        select: { abilityCode: true, domain: true }
      });
      const result = await tx.workEvidence.deleteMany({
        where: { id: id.data, userId: principal.userId }
      });
      if (!result.count) throw new ApiError(404, "NOT_FOUND");
      if (existing) {
        const subjectId = existing.abilityCode ?? existing.domain;
        await invalidateSubjectSnapshots({
          db: tx,
          userId: principal.userId,
          subjectType: "ability",
          subjectId
        });
        await markSubjectParametersPendingRefit({
          db: tx,
          userId: principal.userId,
          subjectType: "ability",
          subjectId,
          modelCode: "ability-dynamic-irt-v1"
        });
        await enqueueAbilityEvidenceResearch(tx, {
          userId: principal.userId,
          abilityCodes: [subjectId],
          source: "correction"
        });
        await enqueueWorkEvidenceHabitAbilityResearch(tx, {
          userId: principal.userId,
          abilityCodes: [subjectId],
          source: "correction"
        });
      }
    });
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
