import { z } from "zod";
import { analyzeAssistantRequest } from "./assistant-analysis";
import { assistantRequestFingerprint, assistantRequestSchema } from "./assistant-request";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_ANALYSIS_MODEL } from "./assistant-conversation";
import { acquireAiAdmission, AiCapacityError } from "./ai-admission";
import { ApiError } from "./security";
import { requireMatchingAssistantRequest } from "./assistant-receipt";
import type { JobHandler } from "./model-fit/contracts";

const payload = z.object({ body: assistantRequestSchema, sessionBinding: z.string() });
export const conversationAnalysisHandler: JobHandler = {
  matches: job => job.jobType === CONVERSATION_ANALYSIS_JOB && job.modelCode === CONVERSATION_ANALYSIS_MODEL && job.subjectType === "conversation",
  available: true,
  terminalStatus: error => error instanceof ApiError && error.code === "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED" ? "CANCELLED" : undefined,
  deferUntil: (error, now) => error instanceof AiCapacityError ? new Date(now.getTime() + error.retryAfter * 1000) : undefined,
  prepare: ({ db, job, fence }) => ({
    run: async () => {
      const input = payload.parse(job.inputPayload);
      const receipt = await db.assistantAction.findUnique({ where: { userId_requestId: { userId:job.userId, requestId:input.body.requestId } } });
      if (receipt) {
        requireMatchingAssistantRequest(receipt,assistantRequestFingerprint(job.userId,input.body));
        return receipt.result;
      }
      const owner = await db.user.findFirst({ where:{id:job.userId,deletedAt:null}, select:{id:true} });
      if (!owner) throw new Error("CONVERSATION_OWNER_UNAVAILABLE");
      const permit = await acquireAiAdmission(db, "background", fence.signal);
      try {
        const analyzed = await analyzeAssistantRequest(db, job.userId, input.body,
          assistantRequestFingerprint(job.userId, input.body), input.sessionBinding, fence.signal, permit);
        const wrote = Boolean(analyzed.change || analyzed.goal || analyzed.progress || analyzed.workEvidenceAdded);
        const needsClarification = "analysisIntent" in analyzed && analyzed.analysisIntent === "clarify";
        const assent = /^(?:好|好的|可以|行|嗯|同意|就这样|就按这个)[。！!\s]*$/u.test(input.body.message);
        const notice = [analyzed.change ? `已保存${analyzed.change.habitTitle}的记录。` : "",
          analyzed.goal ? "目标已更新。" : "", analyzed.workEvidenceAdded ? `已记录 ${analyzed.workEvidenceAdded} 条成长证据。` : "",
          !wrote && (needsClarification || assent) ? `本次没有保存新的习惯或目标。${analyzed.reply}` : ""].filter(Boolean).join("\n");
        const result = { ...analyzed, ...(notice ? {analysisNotice:notice} : {}) };
        const stored = await db.assistantAction.findUnique({ where:{ userId_requestId:{userId:job.userId,requestId:input.body.requestId} }, select:{result:true} });
        await db.assistantAction.upsert({ where:{ userId_requestId:{userId:job.userId,requestId:input.body.requestId} },
          create:{ userId:job.userId,requestId:input.body.requestId,intent:"conversation_analysis",
            messageDigest:assistantRequestFingerprint(job.userId,input.body),result:JSON.parse(JSON.stringify(result)) },
          update:{result:{...(stored?.result as object ?? {}),...JSON.parse(JSON.stringify(result))}} });
        return result;
      } finally { await permit.release(); }
    },
    completion: result => ({ data: { result: JSON.parse(JSON.stringify(result)) } })
  })
};
