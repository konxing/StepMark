import type { NextRequest } from "next/server";
import type { z } from "zod";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { assistantMessageDigest } from "./assistant-command";
import { confirmPracticeRequest, verifyPracticeProof, type PracticeProof } from "./assistant-practice";
import { findAssistantReceipt, requireMatchingAssistantRequest } from "./assistant-receipt";
import { createPracticeRow, currentPractice, readPracticePrediction, revisePractice, settlePracticePrediction } from "./growth-practice-store";
import { growthLimits } from "@/lib/growth-practice";
import { ApiError, hashToken, SESSION_COOKIE, type Principal } from "./security";
import { isReportedWorkRubric } from "./work-evidence";
import { normalizePracticeAssessmentAssistance, readGrowthAssessmentAttribution, readGrowthMetadata, type GrowthMetadata } from "./work-evidence-context";
import { lockGrowthEvidenceOwner, reviseWorkEvidence } from "./work-evidence-store";
import { isAssistantResearchAuthorized } from "./research/assistant-research-authorization";

type Confirmation = z.output<typeof confirmPracticeRequest>;

export function practiceSessionBinding(request: NextRequest) {
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : request.cookies.get(SESSION_COOKIE)?.value;
  if (!token) throw new ApiError(401, "UNAUTHENTICATED");
  return hashToken(token);
}

const sourceLabel: Record<PracticeProof["assistance"], string> = {
  unknown: "辅助程度未知", independent_claimed: "本人称独立完成", ai_assisted: "AI 辅助", tool_assisted: "工具辅助", delegated: "他人或 AI 代做"
};

export async function findPracticeFeedbackEvidence(db: Pick<Prisma.TransactionClient, "workEvidence">, userId: string,
  report: string, entries: NonNullable<PracticeProof["evidence"]>[]) {
  if (entries.length !== 1) return;
  const entry = entries[0]!;
  const row = await db.workEvidence.findFirst({
    where: { ...entry, userId, reviewStatus: { not: "rejected" } },
    select: { actionQuote: true, outcomeQuote: true }
  });
  if (row && [row.actionQuote, row.outcomeQuote].some((quote) =>
    quote && Math.min(quote.length, report.length) >= 5 && (report.includes(quote) || quote.includes(report)))) return entry;
}

async function linkEvidence(tx: Prisma.TransactionClient, userId: string, practiceId: string, proof: PracticeProof) {
  if (!proof.evidence) return false;
  const { id, revision } = proof.evidence;
  const row = await tx.workEvidence.findFirst({ where: { id, userId, revision, reviewStatus: { not: "rejected" } },
    select: { rubric: true, context: true } });
  if (!row || !isReportedWorkRubric(row.rubric)) throw new ApiError(409, "PRACTICE_EVIDENCE_CHANGED");
  const context = readGrowthMetadata(row.context);
  if ((row.context !== null && !context) || (context?.practice && context.practice.id !== practiceId)) {
    throw new ApiError(409, "PRACTICE_EVIDENCE_ALREADY_LINKED");
  }
  const assistance = normalizePracticeAssessmentAssistance(proof.assistance);
  if (context?.practice && (assistance === undefined ||
    (context.practice.assistance === proof.assistance && context.assessmentAttribution?.assistance === assistance))) return false;
  const metadata: GrowthMetadata = { ...context, format: "assistant-growth-v1",
    practice: { id: practiceId, source: "self_report", assistance: proof.assistance } };
  if (assistance !== undefined) metadata.assessmentAttribution = { ...metadata.assessmentAttribution, assistance };
  const changed = await reviseWorkEvidence(tx, { userId, id, revision, action: "work_evidence.practice_link",
    data: { context: metadata }, audit: { practiceId, source: "user_confirmed", assistance: proof.assistance } });
  if (!changed) throw new ApiError(409, "PRACTICE_EVIDENCE_CHANGED");
  return assistance !== undefined && readGrowthAssessmentAttribution(context).assistance !== assistance;
}

export async function confirmAssistantPractice(db: PrismaClient, principal: Principal, session: string,
  input: Confirmation, signal: AbortSignal) {
  const userId = principal.userId;
  if (input.consentUserId.toLowerCase() !== userId) throw new ApiError(409, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
  const requestId = input.requestId.toLowerCase();
  const digest = "v2." + Buffer.from(assistantMessageDigest(JSON.stringify(["practice-confirm-v1", userId, session,
    requestId, input.proof, input.complete ?? false, input.editedPlan ?? null])), "hex").toString("base64url");
  return db.$transaction(async (tx) => {
    await lockGrowthEvidenceOwner(tx, userId);
    if (signal.aborted) throw new ApiError(408, "ASSISTANT_REQUEST_CANCELLED");
    const live = await tx.session.findFirst({ where: { tokenHash: session, userId, kind: principal.kind === "WECHAT" ? "WECHAT" : "WEB",
      expiresAt: { gt: new Date() }, revokedAt: null, user: { deletedAt: null } }, select: { id: true } });
    if (!live) throw new ApiError(401, "UNAUTHENTICATED");
    const existing = await findAssistantReceipt(tx, userId, requestId);
    if (existing) {
      requireMatchingAssistantRequest(existing, digest);
      return existing.result;
    }
    const proof = verifyPracticeProof(input.proof, userId, session);
    if (!proof || proof.id !== requestId) throw new ApiError(409, "PRACTICE_PROPOSAL_CHANGED");
    if (proof.researchAuthorization) {
      const { authorizedAtMs, goalRevisions, persistentGrantAtMs } = proof.researchAuthorization;
      if (!await isAssistantResearchAuthorized(tx, userId, { authorizedAtMs, goalRevisions,
        ...(persistentGrantAtMs === undefined ? {} : { persistentGrantAtMs }) })) {
        throw new ApiError(409, "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED");
      }
    }
    const { action } = proof;
    let saved;
    let workEvidenceChanged = false;
    let status: "accepted" | "feedback" | "completed" | "settled";
    if (action.op === "suggest") {
      if (input.complete) throw new ApiError(400, "PRACTICE_CONFIRM_INVALID");
      const plan = input.editedPlan ?? action.plan;
      saved = (await createPracticeRow(tx, userId, { ...plan, requestId })).practice;
      status = "accepted";
    } else {
      if (input.editedPlan) throw new ApiError(400, "PRACTICE_CONFIRM_INVALID");
      const scope = { id: action.practice.id, userId };
      const current = await currentPractice(tx, scope, action.practice.revision);
      workEvidenceChanged = await linkEvidence(tx, userId, scope.id, proof);
      if (action.predictionResolution) {
        saved = await settlePracticePrediction(tx, scope, current.revision, action.predictionResolution);
        status = "settled";
      } else {
        if (current.completedAt) throw new ApiError(409, "GROWTH_PRACTICE_CHANGED");
        const forecast = readPracticePrediction(current.prediction);
        if (input.complete && forecast && !forecast.resolution) throw new ApiError(409, "PRACTICE_PREDICTION_PENDING");
        const reflection = `用户自述 · ${sourceLabel[proof.assistance]}${action.reflection ? `。AI 复盘建议：${action.reflection}` : "。"}`;
        const evidence = current.evidence.includes(action.quote) ? current.evidence :
          [current.evidence, action.quote].filter(Boolean).join("\n");
        if (evidence.length > growthLimits.evidence) throw new ApiError(409, "PRACTICE_EVIDENCE_LIMIT");
        saved = await revisePractice(tx, scope, current.revision, {
          evidence, reflection, ...(input.complete ? { completedAt: new Date() } : {})
        }, true);
        status = input.complete ? "completed" : "feedback";
      }
    }
    if (signal.aborted) throw new ApiError(408, "ASSISTANT_REQUEST_CANCELLED");
    const replies = { accepted: "实践已加入。", feedback: "实践反馈已保存。", completed: "实践已完成。", settled: "预测核对结果已保存。" };
    const forecast = readPracticePrediction(saved.prediction);
    const result = { reply: replies[status], change: null, progress: null,
      practice: { id: saved.id, revision: saved.revision, status, dimension: saved.dimension,
        source: "self_report", assistance: proof.assistance, ...(workEvidenceChanged ? { workEvidenceChanged } : {}),
        ...(forecast?.resolution ? {
          predictionOutcome: forecast.resolution.outcome, brier: forecast.resolution.brier
        } : {}) } } satisfies Prisma.InputJsonObject;
    await tx.assistantAction.create({ data: { userId, requestId, messageDigest: digest, intent: "practice_confirm", result } });
    return result;
  });
}
