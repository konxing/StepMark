import { z } from "zod";
import { analyzeAssistantRequest } from "./assistant-analysis";
import { assistantRequestFingerprint, assistantRequestSchema, requireAssistantAccount } from "./assistant-request";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_ANALYSIS_MODEL } from "./assistant-conversation";
import { acquireAiAdmission, AiCapacityError } from "./ai-admission";
import { ApiError } from "./security";
import { requireMatchingAssistantRequest } from "./assistant-receipt";
import type { JobHandler } from "./model-fit/contracts";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { PendingConversationDependency } from "./assistant-conversation-dependency";
import { analysisReceiptFields, type AssistantResult } from "./assistant-execute";
import { AssistantHabitPlanCatalogError, assistantHabitPlanCatalogFeedbackSchema } from "./assistant-provider";

export function presentAnalysisResult<T extends AssistantResult>(analyzed: T, conversationRequestId: string, message: string) {
  return { ...analyzed, conversationRequestId, ...analysisReceiptFields(analyzed, message) };
}

async function retainAnalysisWithConversation(db: PrismaClient, userId: string, requestId: string, result: unknown) {
  const where = { userId_requestId: { userId, requestId } };
  const conversation = await db.assistantAction.findUnique({ where, select: { intent: true, result: true } });
  if (conversation?.intent !== "conversation") return;
  await db.assistantAction.update({ where, data: { result: JSON.parse(JSON.stringify({
    ...(conversation.result as object), analysisReceipt: result
  })) as Prisma.InputJsonValue } });
}

const payload = z.object({ body: assistantRequestSchema, sessionBinding: z.string(),
  previousConversationRequestId: z.uuid().optional(),
  habitPlanCatalogRepair: z.object({ requestId: z.uuid(), feedback: assistantHabitPlanCatalogFeedbackSchema }).strict().optional()
}).refine(input => !input.habitPlanCatalogRepair || input.habitPlanCatalogRepair.requestId === input.body.requestId);
export const conversationAnalysisHandler: JobHandler = {
  matches: job => job.jobType === CONVERSATION_ANALYSIS_JOB && job.modelCode === CONVERSATION_ANALYSIS_MODEL && job.subjectType === "conversation",
  available: true,
  terminalStatus: error => error instanceof ApiError && (error.code === "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED" ||
    error.code === "ASSISTANT_CONSENT_ACCOUNT_CHANGED") ? "CANCELLED" : undefined,
  deferUntil: (error, now) => error instanceof PendingConversationDependency ? error.retryAt
    : error instanceof AiCapacityError ? new Date(now.getTime() + error.retryAfter * 1000) : undefined,
  prepare: ({ db, job, fence }) => ({
    run: async () => {
      const input = payload.parse(job.inputPayload);
      requireAssistantAccount(job.userId, input.body);
      const receipt = await db.assistantAction.findUnique({ where: { userId_requestId: { userId:job.userId, requestId:input.body.requestId } } });
      if (receipt) {
        requireMatchingAssistantRequest(receipt,assistantRequestFingerprint(job.userId,input.body));
        const result = presentAnalysisResult(receipt.result as AssistantResult, job.subjectId, input.body.message);
        await db.assistantAction.update({ where: { userId_requestId: { userId: job.userId, requestId: input.body.requestId } },
          data: { result: JSON.parse(JSON.stringify(result)) } });
        await retainAnalysisWithConversation(db, job.userId, job.subjectId, result);
        return result;
      }
      const owner = await db.user.findFirst({ where:{id:job.userId,deletedAt:null}, select:{id:true} });
      if (!owner) throw new Error("CONVERSATION_OWNER_UNAVAILABLE");
      const permit = await acquireAiAdmission(db, "background", fence.signal);
      try {
        const analyzed = await analyzeAssistantRequest(db, job.userId, input.body,
          assistantRequestFingerprint(job.userId, input.body), input.sessionBinding, fence.signal, permit, undefined,
          input.habitPlanCatalogRepair?.feedback, input.previousConversationRequestId);
        const result = presentAnalysisResult(analyzed, job.subjectId, input.body.message);
        const stored = await db.assistantAction.findUnique({ where:{ userId_requestId:{userId:job.userId,requestId:input.body.requestId} }, select:{result:true} });
        await db.assistantAction.upsert({ where:{ userId_requestId:{userId:job.userId,requestId:input.body.requestId} },
          create:{ userId:job.userId,requestId:input.body.requestId,intent:"conversation_analysis",
            messageDigest:assistantRequestFingerprint(job.userId,input.body),result:JSON.parse(JSON.stringify(result)) },
          update:{result:{...(stored?.result as object ?? {}),...JSON.parse(JSON.stringify(result))}} });
        await retainAnalysisWithConversation(db, job.userId, job.subjectId,
          { ...(stored?.result as object ?? {}), ...result });
        return result;
      } catch (error) {
        if (error instanceof AssistantHabitPlanCatalogError && !input.habitPlanCatalogRepair &&
            fence.attempt < 3 && !fence.signal.aborted) {
          // Retain feedback only for this still-owned lease. The normal queue
          // retry acquires a fresh, counted admission and keeps its attempt cap.
          await db.modelFitJob.updateMany({ where: {
            id: job.id, userId: job.userId, subjectType: job.subjectType, subjectId: job.subjectId,
            jobType: job.jobType, modelCode: job.modelCode, status: "CLAIMED", attempts: fence.attempt,
            leaseToken: fence.leaseToken, requestedRevision: fence.requestedRevision,
            cancelRequestedAt: null, claimExpiresAt: { gt: new Date() }
          }, data: { inputPayload: { ...input, habitPlanCatalogRepair: {
            requestId: input.body.requestId, feedback: error.catalogFeedback
          } } as Prisma.InputJsonValue } });
        }
        throw error;
      } finally { await permit.release(); }
    },
    completion: result => ({ data: { result: JSON.parse(JSON.stringify(result)) } })
  })
};
