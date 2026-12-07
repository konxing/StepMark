import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { assistanceLevelSchema, timePrecisionSchema } from "@stepmark/contracts";
import { abilityCodes } from "@stepmark/core";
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
import { validateClientLocalDate } from "@/server/assistant-command";
import { isReportedWorkRubric, WORK_EVIDENCE_RUBRIC, workDomains, workEvidenceSelect } from "@/server/work-evidence";
import { lockGrowthEvidenceOwner, refreshDerivedAbilitySources, refreshIndependentAbilityEvidence, reviseWorkEvidence } from "@/server/work-evidence-store";
import { confirmGrowthContext, projectGrowthMetadata, readGrowthMetadata } from "@/server/work-evidence-context";
import { readPersonalModelAiConsent } from "@/server/personal-model-ai-consent";
import { readDerivedAssessmentContext } from "@/server/ability-assessment";
import { cancelNaturalAbilityAssessments } from "@/server/ability-assessment-enqueue";
import { workEvidenceAssessmentRevision } from "@/server/work-evidence-assessment-revision";

export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store" };
const pageSize = 12;
const correctionSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    outcomeQuote: z.string().trim().min(6).max(180).nullable().optional(),
    abilityCode: z.enum(abilityCodes).nullable().optional(),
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

const confirmationSchema = z.strictObject({
  expectedRevision: z.int().min(0), confirmContext: z.literal(true), consentUserId: z.uuid().optional()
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
    const [items, rows, consent] = await Promise.all([
      db.workEvidence.findMany({
        where: { userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: offset,
        take: pageSize + 1,
        select: { ...workEvidenceSelect, context: true }
      }),
      // Keep the earliest report when older data contains the same action
      // under multiple domains. Summaries stay inside the reported date window.
      db.$queryRaw<{ domain: string; reportedDays: number; outcomeDays: number; recordedEvents: number }[]>`
        SELECT recent."domain", COUNT(DISTINCT recent."reportDay")::int AS "reportedDays",
          COUNT(*)::int AS "recordedEvents",
          COUNT(DISTINCT recent."reportDay") FILTER (
            WHERE recent."stage" = 2 AND recent."rubric" = ${WORK_EVIDENCE_RUBRIC}
          )::int AS "outcomeDays"
        FROM "WorkEvidence" AS recent
        WHERE recent."userId" = ${userId}::uuid
          AND recent."rubric" IN ('reported-action-v1', ${WORK_EVIDENCE_RUBRIC})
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
      `,
      readPersonalModelAiConsent(db, userId)
    ]);
    const byDomain = new Map(rows.map((row) => [row.domain, row]));
    const summary = Object.entries(workDomains).map(([domain, label]) => {
      const row = byDomain.get(domain);
      return {
        domain,
        label,
        reportedDays: row?.reportedDays ?? 0,
        recordedEvents: row?.recordedEvents ?? 0,
        outcomeDays: row?.outcomeDays ?? 0
      };
    });
    const grantAt = consent.granted ? consent.grantedAt?.getTime() : undefined;
    const pageItems = items.slice(0, pageSize).map(({ context, ...item }) => ({
      ...item, ...projectGrowthMetadata(context, grantAt), assessment: readDerivedAssessmentContext(context)
    }));
    const sourceIds = [...new Set(pageItems.flatMap(({ assessment }) => assessment?.sourceRefs.map(({ evidenceId }) => evidenceId) ?? []))];
    const sources = sourceIds.length ? await db.workEvidence.findMany({
      where: { userId, id: { in: sourceIds }, reviewStatus: { not: "rejected" } }, select: { id: true, revision: true, assessmentRevision: true }
    }) : [];
    const current = new Map(sources.map((source) => [source.id, workEvidenceAssessmentRevision(source)]));
    const page = pageItems.map(({ assessment, ...item }) => ({
      ...item,
      ...(assessment ? { assessment: { ...assessment, active: item.reviewStatus === "ai_reviewed" &&
        assessment.sourceRefs.every(({ evidenceId, revision }) => current.get(evidenceId) === revision) } } : {}),
      outcomeNeedsReview: !!item.outcomeQuote && item.rubric !== WORK_EVIDENCE_RUBRIC && !assessment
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
    const input = await boundedJson(request, z.union([confirmationSchema, correctionSchema]), 4096);
    if (principal.kind === "DESKTOP" && !("confirmContext" in input)) {
      throw new ApiError(403, "DESKTOP_SCOPE_DENIED");
    }
    if ("confirmContext" in input && (input.consentUserId !== undefined || principal.kind === "DESKTOP") &&
        input.consentUserId?.toLowerCase() !== principal.userId) {
      throw new ApiError(409, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
    }
    await enforceRateLimit("work-evidence-correct", principal.userId, 40, 60 * 60 * 1000);
    const db = getDb();
    const updated = await db.$transaction(async (tx) => {
      await lockGrowthEvidenceOwner(tx, principal.userId);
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
          timePrecision: true,
          rubric: true,
          context: true
        }
      });
      if (!previous) throw new ApiError(404, "NOT_FOUND");
      if (previous.revision !== input.expectedRevision)
        throw new ApiError(409, "STALE_WORK_EVIDENCE_REVISION");
      if ("confirmContext" in input) {
        const consent = await readPersonalModelAiConsent(tx, principal.userId);
        if (!consent.granted || !consent.grantedAt) throw new ApiError(403, "CONTEXT_CONSENT_REQUIRED");
        if (!isReportedWorkRubric(previous.rubric) || previous.reviewStatus === "rejected") {
          throw new ApiError(409, "CONTEXT_CANDIDATE_UNAVAILABLE");
        }
        const grantAt = consent.grantedAt.getTime();
        const current = readGrowthMetadata(previous.context);
        const metadata = confirmGrowthContext(previous.context, grantAt, Date.now());
        if (!metadata) throw new ApiError(409, "CONTEXT_CANDIDATE_UNAVAILABLE");
        if (current?.context?.status !== "confirmed") {
          const changed = await reviseWorkEvidence(tx, {
            userId: principal.userId, id: id.data, revision: input.expectedRevision,
            data: { context: metadata }, action: "work_evidence.context_confirm",
            audit: { source: "user_self_report", researchEligible: false }
          });
          if (!changed) throw new ApiError(409, "STALE_WORK_EVIDENCE_REVISION");
        }
        return {
          ...await tx.workEvidence.findFirstOrThrow({ where: { id: id.data, userId: principal.userId }, select: workEvidenceSelect }),
          ...projectGrowthMetadata(metadata, grantAt)
        };
      }
      const taskContext = previous.context !== null && !readGrowthMetadata(previous.context);
      if ((previous.reviewStatus === "system_verified" || taskContext) &&
          (input.reviewStatus !== "rejected" || Object.keys(input).some((key) =>
            key !== "expectedRevision" && key !== "reviewStatus"))) {
        throw new ApiError(403, "INDEPENDENT_EVIDENCE_REVIEW_REQUIRED");
      }
      if (input.observedOn && input.observedOn > previous.reportDay)
        throw new ApiError(400, "ACTION_AFTER_REPORT");
      const data: Prisma.WorkEvidenceUpdateManyMutationInput = {};
      const metadata = readGrowthMetadata(previous.context) ?? (isReportedWorkRubric(previous.rubric)
        ? { format: "assistant-growth-v1" as const } : null);
      let changedMetadata = false;
      if (input.outcomeQuote !== undefined) {
        data.outcomeQuote = input.outcomeQuote;
        data.stage = input.outcomeQuote === null ? 1 : 2;
        if (metadata?.materials && previous.outcomeQuote && input.outcomeQuote !== previous.outcomeQuote) {
          const withdrawn = previous.outcomeQuote;
          metadata.materials = metadata.materials.filter((quote) => !quote.includes(withdrawn));
          changedMetadata = true;
        }
      }
      if (input.abilityCode !== undefined) data.abilityCode = input.abilityCode;
      if (input.taskId !== undefined) data.taskId = input.taskId;
      if (input.observedOn !== undefined) {
        data.observedOn = input.observedOn ? new Date(input.observedOn + "T00:00:00Z") : null;
        data.timePrecision = input.observedOn ? "day" : "unknown";
        if (metadata?.timing) {
          const { timeZone, timezoneOffsetMinutes } = metadata.timing;
          metadata.assessmentClock ??= { ...(timeZone === undefined ? {} : { timeZone }),
            ...(timezoneOffsetMinutes === undefined ? {} : { timezoneOffsetMinutes }) };
          delete metadata.timing;
          changedMetadata = true;
        }
      }
      if (input.subdimension !== undefined) data.subdimension = input.subdimension;
      if (input.behaviorLevel !== undefined) data.behaviorLevel = input.behaviorLevel;
      if (input.assistanceLevel !== undefined) data.assistanceLevel = input.assistanceLevel;
      if (input.independentContribution !== undefined)
        data.independentContribution = input.independentContribution;
      if (metadata && (input.assistanceLevel !== undefined || input.independentContribution !== undefined)) {
        metadata.assessmentAttribution = {
          ...metadata.assessmentAttribution,
          ...(input.assistanceLevel === undefined ? {} : { assistance: input.assistanceLevel }),
          ...(input.independentContribution === undefined ? {} : { contribution: input.independentContribution })
        };
        changedMetadata = true;
      }
      if (input.taskDifficulty !== undefined) data.taskDifficulty = input.taskDifficulty;
      if (input.reviewStatus !== undefined) data.reviewStatus = input.reviewStatus;
      if (input.confidence !== undefined) data.confidence = input.confidence;
      if (input.timePrecision !== undefined && input.observedOn === undefined)
        data.timePrecision = input.timePrecision;
      if (changedMetadata && metadata) data.context = metadata;
      const { context: _privateContext, ...previousFields } = previous;
      const changed = await reviseWorkEvidence(tx, {
        userId: principal.userId, id: id.data, revision: input.expectedRevision,
        action: "work_evidence.correct", data,
        audit: { previous: { ...previousFields, observedOn: previous.observedOn?.toISOString() ?? null }, next: input }
      });
      if (!changed) throw new ApiError(409, "STALE_WORK_EVIDENCE_REVISION");
      if (!isReportedWorkRubric(previous.rubric)) {
        const previousSubject = previous.abilityCode ?? previous.domain;
        const nextSubject =
          input.abilityCode === undefined ? previousSubject : (input.abilityCode ?? previous.domain);
        await refreshIndependentAbilityEvidence(tx, principal.userId, [previousSubject, nextSubject]);
      }
      return tx.workEvidence.findFirstOrThrow({
        where: { id: id.data, userId: principal.userId },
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
      await lockGrowthEvidenceOwner(tx, principal.userId);
      const existing = await tx.workEvidence.findFirst({
        where: { id: id.data, userId: principal.userId },
        select: { abilityCode: true, domain: true, rubric: true, revision: true, assessmentRevision: true }
      });
      const result = await tx.workEvidence.deleteMany({
        where: { id: id.data, userId: principal.userId }
      });
      if (!result.count) throw new ApiError(404, "NOT_FOUND");
      if (existing && isReportedWorkRubric(existing.rubric)) {
        await cancelNaturalAbilityAssessments(tx, { userId: principal.userId, evidenceId: id.data });
        await refreshDerivedAbilitySources(tx, principal.userId, id.data, workEvidenceAssessmentRevision(existing));
      }
      if (existing && !isReportedWorkRubric(existing.rubric)) {
        await refreshIndependentAbilityEvidence(tx, principal.userId, [existing.abilityCode ?? existing.domain]);
      }
    });
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

/** WeChat's request API uses PUT for an owner-confirmed revision. */
export { PATCH as PUT };
