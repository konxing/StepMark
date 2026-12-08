import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { ApiError, enforceRateLimit, errorResponse, principalFromRequest } from "@/server/security";
import { getLogicFormOverview } from "@/server/assessment-forms";
import { projectDeferredAssessment } from "@/server/deferred-assessment";
import { growthPracticeSelect } from "@/server/growth-practice";
import { workEvidenceSelect } from "@/server/work-evidence";
import { readGrowthMetadata } from "@/server/work-evidence-context";
import { readDerivedAssessmentContext } from "@/server/ability-assessment";
import { abilityLinksFromAssociations, readHabitPracticeContext } from "@/server/habit-training-evidence";

export const runtime = "nodejs";
/** Small owner-scoped pages prevent large JSON responses and avoid exposing secrets. */
const kindSchema = z.enum([
  "habits",
  "events",
  "corrections",
  "reflections",
  "practice",
  "automaticity",
  "assessments",
  "estimates",
  "judgements",
  "assistant_actions",
  "growth_practices",
  "work_evidence",
  "goals",
  "goal_stages",
  "goal_progress_evidence",
  "goal_plan_revisions",
  "goal_links"
]);
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const params = new URL(request.url).searchParams;
    const kind = kindSchema.safeParse(params.get("kind"));
    if (!kind.success) throw new ApiError(400, "INVALID_EXPORT_KIND");
    const rawOffset = params.get("offset") ?? "0";
    if (!/^(0|[1-9][0-9]{0,5})$/.test(rawOffset)) throw new ApiError(400, "INVALID_OFFSET");
    const offset = Number(rawOffset);
    if (offset > 100000) throw new ApiError(400, "OFFSET_TOO_LARGE");
    await enforceRateLimit("export-user", principal.userId, 60, 60 * 60 * 1000);
    const db = getDb();
    const paging = { skip: offset, take: 101, orderBy: { id: "asc" as const } };
    let data: unknown[];
    switch (kind.data) {
      case "habits": {
        const rows = await db.habit.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: {
            id: true,
            title: true,
            cue: true,
            action: true,
            createdAt: true,
            archivedAt: true,
            associations: { select: { constructCode: true, evidenceLevel: true, updatedAt: true, revision: true, context: true } }
          }
        });
        data = rows.map(({ associations, ...habit }) => ({
          ...habit,
          associations: associations.map(({ context: _context, ...association }) => association),
          abilityLinks: abilityLinksFromAssociations(associations)
        }));
        break;
      }
      case "events": {
        const rows = await db.habitEvent.findMany({
          where: { habit: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            habitId: true,
            opportunityKey: true,
            eligible: true,
            completed: true,
            outcomeState: true,
            contextTag: true,
            occurredAt: true,
            createdAt: true,
            revision: true,
            context: true
          }
        });
        data = rows.map(({ context, ...event }) => {
          const practice = readHabitPracticeContext(context);
          return practice ? { ...event, abilityPractice: practice } : event;
        });
        break;
      }
      case "corrections":
        data = await db.habitEventCorrection.findMany({
          where: { event: { habit: { userId: principal.userId } } },
          ...paging,
          select: {
            id: true,
            eventId: true,
            revision: true,
            previousEligible: true,
            previousCompleted: true,
            updatedEligible: true,
            updatedCompleted: true,
            previousOutcomeState: true,
            updatedOutcomeState: true,
            contextTag: true,
            source: true,
            correctedAt: true
          }
        });
        break;
      case "assistant_actions": {
        const rows = await db.assistantAction.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: { id: true, requestId: true, intent: true, result: true, createdAt: true }
        });
        data = rows.map(({ result, ...row }) => {
          if (!result || typeof result !== "object" || Array.isArray(result)) return { ...row, result };
          const { researchAuthorization: _authorization, decision, ...record } = result;
          return {
            ...row, result: decision ? {
              reply: "已处理。研究状态可在助手回执中查看。",
              change: record.change, progress: record.progress, goal: record.goal,
              workEvidenceAdded: record.workEvidenceAdded
            } : record
          };
        });
        break;
      }
      case "growth_practices":
        data = await db.growthPractice.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: growthPracticeSelect
        });
        break;
      case "work_evidence": {
        const rows = await db.workEvidence.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: { ...workEvidenceSelect, context: true }
        });
        data = rows.map(({ context, ...item }) => {
          const metadata = readGrowthMetadata(context);
          const assessment = readDerivedAssessmentContext(context);
          return { ...item, ...(metadata ? { growthMetadata: metadata } : {}), ...(assessment ? { abilityAssessment: assessment } : {}) };
        });
        break;
      }
      case "goals":
        data = await db.goal.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: {
            id: true,
            title: true,
            description: true,
            goalType: true,
            status: true,
            completionCriterion: true,
            progressMode: true,
            quantityTotal: true,
            quantityUnit: true,
            dueDate: true,
            planVersion: true,
            derivedProgress: true,
            currentStageId: true,
            nextAction: true,
            revision: true,
            archivedAt: true,
            createdAt: true,
            updatedAt: true
          }
        });
        break;
      case "goal_stages":
        data = await db.goalStage.findMany({
          where: { goal: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            goalId: true,
            stageKey: true,
            title: true,
            objective: true,
            content: true,
            completionCriterion: true,
            dependsOn: true,
            estimatedMinutes: true,
            weight: true,
            status: true,
            orderIndex: true,
            planVersion: true,
            revision: true,
            createdAt: true,
            updatedAt: true
          }
        });
        break;
      case "goal_progress_evidence":
        data = await db.goalProgressEvidence.findMany({
          where: { goal: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            goalId: true,
            stageId: true,
            requestId: true,
            kind: true,
            quote: true,
            content: true,
            progressValue: true,
            progressKind: true,
            understandingLevel: true,
            issueText: true,
            occurredAt: true,
            timePrecision: true,
            aiSummary: true,
            modelId: true,
            source: true,
            reviewStatus: true,
            supersedesId: true,
            revision: true,
            createdAt: true
          }
        });
        break;
      case "goal_plan_revisions":
        data = await db.goalPlanRevision.findMany({
          where: { goal: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            goalId: true,
            version: true,
            reason: true,
            before: true,
            after: true,
            changedBy: true,
            createdAt: true
          }
        });
        break;
      case "goal_links":
        data = await db.goalLink.findMany({
          where: { goal: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            goalId: true,
            targetType: true,
            targetId: true,
            role: true,
            createdAt: true
          }
        });
        break;
      case "reflections":
        data = await db.habitReflection.findMany({
          where: { habit: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            habitId: true,
            eventId: true,
            note: true,
            initiationLevel: true,
            executionLevel: true,
            timePrecision: true,
            observedAt: true,
            observedLocalDate: true,
            sourceQuote: true,
            contextQuote: true,
            reviewStatus: true,
            confidence: true,
            revision: true,
            aiConsent: true,
            aiStatus: true,
            aiLevel: true,
            aiConfidence: true,
            aiQuote: true,
            aiModelId: true,
            aiPromptVersion: true,
            createdAt: true
          }
        });
        break;
      case "automaticity":
        data = await db.automaticityCheck.findMany({
          where: { habit: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            habitId: true,
            instrumentVersion: true,
            responses: true,
            indexScore: true,
            measuredAt: true
          }
        });
        break;
      case "practice":
        data = await db.practiceAttempt.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: {
            id: true,
            itemId: true,
            bankVersion: true,
            selectedKey: true,
            correct: true,
            hintUsed: true,
            dayKey: true,
            createdAt: true
          }
        });
        break;
      case "assessments": {
        const rows = await db.assessmentAttempt.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: {
            id: true,
            taskId: true,
            taskVersion: true,
            evidenceKind: true,
            rawScore: true,
            evidence: true,
            deviceInfo: true,
            createdAt: true,
            task: { select: { formCode: true, version: true } }
          }
        });
        const overview = rows.some((a) => a.task.formCode)
          ? await getLogicFormOverview(principal.userId)
          : null;
        const statuses = new Map<string, string>(
          overview?.forms.map((f) => [f.code, f.status]) ?? []
        );
        data = rows.map((a) =>
          projectDeferredAssessment(
            a,
            !a.task.formCode ||
              (statuses.get(a.task.formCode) === "completed" && a.taskVersion === a.task.version)
          )
        );
        break;
      }
      case "estimates":
        data = await db.abilityEstimate.findMany({
          where: { userId: principal.userId },
          ...paging,
          select: {
            id: true,
            constructCode: true,
            estimator: true,
            modelVersion: true,
            estimate: true,
            standardError: true,
            evidenceCount: true,
            metadata: true,
            calculatedAt: true
          }
        });
        break;
      case "judgements":
        data = await db.aIJudgement.findMany({
          where: { attempt: { userId: principal.userId } },
          ...paging,
          select: {
            id: true,
            attemptId: true,
            modelId: true,
            promptVersion: true,
            rubricVersion: true,
            evidence: true,
            reviewStatus: true,
            createdAt: true
          }
        });
        break;
    }
    const hasMore = data.length > 100;
    return NextResponse.json(
      {
        kind: kind.data,
        items: data.slice(0, 100),
        nextOffset: hasMore ? offset + 100 : null
      },
      {
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Disposition": 'attachment; filename="stepmark-export.json"',
          "X-Content-Type-Options": "nosniff"
        }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
