import { conversationAdvice } from "./assistant-advice";
import { completionSticker } from "./assistant-encouragement";
import type { HabitExecutionClock } from "./habit-execution-calendar";
import type { Prisma } from "@/generated/prisma/client";
import {
  assistantMessageDigest,
  validateClientLocalDate,
  type SafeAssistantCommand
} from "./assistant-command";
import type { SafeGoalAction } from "./assistant-goal-command";
import { executeAssistantHabitAction, linkedGoalReceipt, type AssistantHabitResult } from "./assistant-habit-actions";
import { getDb } from "./db";
import { ApiError } from "./security";
import type { groundedWorkEvidence } from "./work-evidence";
import {
  applyAssistantGrowthEvidence, saveAssistantWorkEvidence,
  type GrowthEvidenceExecution, type GrowthEvidenceReceipt
} from "./work-evidence-store";
import { enqueueHabitFitCheck } from "./model-fit/enqueue";
import { executeGoalAction } from "./goal-service";
import { writeComBHypotheses, type SourcedComBHypothesis } from "./habit-com-b";
import type { DecisionReceipt } from "./assistant-decision";
import type { AssistantResearchAuthorization } from "./research/assistant-research-authorization";

export type AssistantResult = AssistantHabitResult & {
  analysisIntent?: SafeAssistantCommand["intent"];
  conversationHabitContextSource?: "validated_retelling";
  workEvidenceAdded?: number;
  growthEvidence?: GrowthEvidenceReceipt;
  goal?: unknown;
  /** Reason from the server's goal authorizer only. Never the provider's proposed follow-up. */
  goalClarification?: string;
  decision?: DecisionReceipt;
  followUp?: string | null;
};

function goalActionReceipt(goal: unknown, linked?: AssistantHabitResult["linkedGoal"]) {
  if (!goal || typeof goal !== "object") return "";
  const action = goal as Record<string, unknown>;
  if (linked && action.goalId === linked.goalId && action.op === linked.op) return "";
  switch (action.op) {
    case "create_goal": return typeof action.title === "string" ? `已建立目标「${action.title}」。` : "目标已保存。";
    case "record_progress": {
      if (action.replayed) return "已经处理过这条进展，没有重复累计。";
      const title = typeof action.title === "string" ? `「${action.title}」` : "";
      const amount = action.amount as { kind?: string; value?: number; unit?: string } | undefined;
      if (!amount?.unit || typeof amount.value !== "number" || !Number.isFinite(amount.value) ||
          (amount.kind !== "absolute" && amount.kind !== "delta"))
        return title + (action.corrected ? "进展已更正并重新计算。" : "进展已记录。");
      const quantity = (amount.kind === "delta" ? "当次新增" : "累计到达") + ` ${amount.value} ${amount.unit}`;
      return title + (action.corrected ? `进展已更正为${quantity}。` : `进展已记录，${quantity}。`);
    }
    case "change_status": return action.replayed ? "目标已是这个状态，没有重复修改。" : "目标状态已更新。";
    case "link": return "目标关联已保存。";
    default: return "目标已更新。";
  }
}

/** Same projection for the first committed mutation and a recovered analysis.
 * Clients and history prefer the query answer to a status line when both exist. */
export function analysisReceiptFields(analyzed: AssistantResult, message: string) {
  const wrote = Boolean(analyzed.change || analyzed.goal || analyzed.progress || analyzed.workEvidenceAdded);
  const needsClarification = analyzed.analysisIntent === "clarify" || analyzed.actionStatus === "needs_clarification";
  const assent = /^(?:好|好的|可以|行|嗯|同意|就这样|就按这个)[。！!\s]*$/u.test(message);
  const goal = analyzed.goalClarification ? `这项目标操作未执行。${analyzed.goalClarification}` : "";
  const notices = [analyzed.change ? `已保存${analyzed.change.habitTitle}的记录。` : "",
    linkedGoalReceipt(analyzed.linkedGoal), goalActionReceipt(analyzed.goal, analyzed.linkedGoal),
    analyzed.workEvidenceAdded ? `已记录 ${analyzed.workEvidenceAdded} 条成长证据。` : "",
    !analyzed.workEvidenceAdded && analyzed.growthEvidence?.status === "duplicate" &&
      analyzed.conversationHabitContextSource !== "validated_retelling" ? "成长证据已有记录，本次没有重复记录。" : ""];
  if (goal && !analyzed.progress) notices.push(goal);
  if (goal || analyzed.goal) {
    if (analyzed.actionStatus === "needs_clarification") notices.push("习惯记录仍需确认。");
  } else if (needsClarification && !analyzed.change) {
    notices.push(`${wrote ? "仍有未保存的部分。" : "本次没有保存新的习惯或目标。"}${analyzed.reply}`);
  } else if (!wrote && assent) {
    notices.push("本次没有保存新的习惯或目标。");
  }
  const notice = notices.filter(Boolean).join("\n");
  return {
    ...(analyzed.progress ? { analysisReply: [analyzed.reply, goal].filter(Boolean).join("\n") } : {}),
    ...(notice ? { analysisNotice: notice } : {})
  };
}

type AssistantExecution = {
  userId: string;
  requestId: string;
  message: string;
  localDate: string;
  clock?: HabitExecutionClock | undefined;
  command: SafeAssistantCommand;
  model: string;
  /** Analysis metadata is opt-in; direct execution keeps its existing shape. */
  analysisIntent?: SafeAssistantCommand["intent"];
  signal?: AbortSignal;
  /** Supplied only after this turn verifies the owned prior occurrence. */
  validatedRetellingContext?: { habitId: string; habitTitle: string; eventId: string };
  requestFingerprint?: string;
  researchAuthorization?: AssistantResearchAuthorization;
  workEvidence?: ReturnType<typeof groundedWorkEvidence>;
  growthEvidence?: GrowthEvidenceExecution;
  goalAction?: SafeGoalAction | null;
  /** Server-grounded COM-B hypotheses about the anchored habit behavior. */
  comB?: SourcedComBHypothesis[];
  decide?: (tx: Prisma.TransactionClient, result: AssistantResult) => Promise<{
    decision: DecisionReceipt; followUp: string | null;
  }>;
};

async function readReceipt(
  db: Pick<Prisma.TransactionClient, "assistantAction">,
  where: Prisma.AssistantActionWhereUniqueInput,
  messageDigest: string
): Promise<AssistantResult | undefined> {
  const receipt = await db.assistantAction.findUnique({
    where,
    select: { messageDigest: true, result: true }
  });
  if (!receipt) return undefined;
  if (receipt.messageDigest !== messageDigest)
    throw new ApiError(409, "ASSISTANT_REQUEST_ID_REUSED");
  if (!receipt.result || typeof receipt.result !== "object" || Array.isArray(receipt.result) ||
      typeof receipt.result.reply !== "string") throw new ApiError(409, "ASSISTANT_RECEIPT_RECOVERY_REQUIRED");
  const { researchAuthorization: _authorization, ...result } = receipt.result as unknown as AssistantResult & {
    researchAuthorization?: AssistantResearchAuthorization;
  };
  return result;
}

export async function executeAssistantCommand(args: AssistantExecution): Promise<AssistantResult> {
  const requireLiveRequest = () => {
    if (args.signal?.aborted) throw new ApiError(408, "ASSISTANT_REQUEST_CANCELLED");
  };
  requireLiveRequest();
  const { userId, requestId, message, command, model, workEvidence = [], goalAction = null } = args;
  const localDate = validateClientLocalDate(args.localDate);
  if (command.occurredOn && command.occurredOn > localDate) {
    throw new ApiError(400, "FUTURE_OPPORTUNITY_DATE");
  }
  const hasWorkEvidence = workEvidence.length > 0 || Boolean(args.growthEvidence?.changes.length);
  const hasGoalAction = goalAction !== null && goalAction.op !== "none" && goalAction.op !== "update_plan";
  const filter = conversationAdvice(() => {});
  filter.write(command.reply);
  const advice = filter.finish("");
  const noWriteReply = advice || (command.reply ? "本次没有保存新的记录。" : "");
  const goalClarification = goalAction?.op === "none" ? goalAction.followUp : null;
  const replyWithGoalClarification = (reply: string) => goalClarification && !reply.includes(goalClarification)
    ? [reply, goalClarification].filter(Boolean).join("\n")
    : reply;
  const appendReceipt = (reply: string, receipt: string) =>
    [reply.slice(0, Math.max(0, 23999 - receipt.length)).replace(/[\uD800-\uDBFF]$/u, "").trimEnd(),
      receipt.slice(0, 24000)].filter(Boolean).join("\n");

  // Ordinary replies have no durable receipt unless the message records work
  // evidence or a goal mutation.
  if (
    (command.intent === "chat" || command.intent === "clarify") &&
    !hasWorkEvidence &&
    !hasGoalAction &&
    !args.decide &&
    !args.growthEvidence?.reviewResubmission
  ) {
    return {
      reply: replyWithGoalClarification(noWriteReply).slice(0, 24000) || "我没有改动任何记录。",
      ...(goalClarification ? { goalClarification } : {}),
      change: null,
      progress: null,
      ...(args.growthEvidence ? {
        workEvidenceAdded: 0,
        growthEvidence: {
          entries: [],
          status: args.growthEvidence.needsConfirmation ? "needs_confirmation" :
            args.growthEvidence.duplicate ? "duplicate" : "none"
        } satisfies GrowthEvidenceReceipt
      } : {})
    };
  }

  const messageDigest = assistantMessageDigest(message);
  const receiptDigest = args.requestFingerprint ?? messageDigest;
  const db = getDb();
  const where = { userId_requestId: { userId, requestId } };
  const old = await readReceipt(db, where, receiptDigest);
  if (old !== undefined) return old;

  // The mutation and its replay receipt commit together.
  try {
    return await db.$transaction(async (tx) => {
      if (args.decide) {
        // Serialize a decision receipt with competing executions and revocation for this owner.
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      }
      requireLiveRequest();
      const previous = await readReceipt(tx, where, receiptDigest);
      if (previous !== undefined) return previous;

      const fallback =
        command.intent === "clarify" ? "请再说具体一点，我不会在不确定时修改记录。" : "我理解了。";
      const result: AssistantResult = (await executeAssistantHabitAction({
        tx,
        userId,
        localDate,
        clock: args.clock,
        command,
        goalAction,
        message,
        model
      })) ?? {
        reply: (hasWorkEvidence || hasGoalAction
          ? advice || fallback
          : noWriteReply || fallback
        ).slice(0, 24000),
        change: null,
        progress: null
      };
      if (result.change && !hasGoalAction && advice) result.reply = appendReceipt(advice, result.reply);

      if (args.growthEvidence) {
        result.growthEvidence = await applyAssistantGrowthEvidence(tx, {
          userId, requestId, reportDay: localDate, model, command, message, plan: args.growthEvidence, ...(args.signal ? { signal: args.signal } : {})
        });
        result.workEvidenceAdded = result.growthEvidence.entries.length;
        if (!result.workEvidenceAdded && !result.change && !result.progress && !result.actionStatus)
          result.reply = noWriteReply || fallback;
      } else if (hasWorkEvidence) {
        result.workEvidenceAdded = await saveAssistantWorkEvidence(tx, userId, localDate, model, workEvidence);
      }
      // A verified habit plan already created or reused its own goal. Running
      // another create for that title would roll back both writes with a 409.
      if (result.linkedGoal) result.goal = result.linkedGoal;
      const alreadyLinked = result.linkedGoal && goalAction?.op === "create_goal" &&
        goalAction.title === result.linkedGoal.title;
      if (hasGoalAction && goalAction && goalAction.op !== "update_plan" && !alreadyLinked) {
        const saved = await executeGoalAction(tx, {
          userId,
          requestId,
          messageDigest,
          action: goalAction,
          model
        });
        result.goal = saved.op === "record_progress" && goalAction.kind === "correction" ? { ...saved, corrected: true } : saved;
        if (saved.op === "change_status" && saved.status === "COMPLETED" && !saved.replayed) {
          Object.assign(result, completionSticker(message, "goal"));
        }
        const receipt = goalActionReceipt(result.goal);
        const explanation = result.change || result.progress || result.actionStatus ? result.reply : advice;
        result.reply = appendReceipt(explanation, receipt);
      } else if (goalClarification) {
        result.goalClarification = goalClarification;
        if (!result.progress) result.reply = replyWithGoalClarification(result.reply).slice(0, 24000);
      }
      if (result.actionStatus === "needs_clarification" || result.goalClarification || result.growthEvidence?.status === "needs_confirmation") {
        delete result.encouragement;
      }
      if (args.comB?.length && result.change?.habitId) {
        await writeComBHypotheses(tx, {
          userId,
          habitId: result.change.habitId,
          hypotheses: args.comB
        });
      }
      if (command.requestRefit && result.change && result.change.kind !== "habit_created") {
        // Only the worker fits and validates parameters.
        await enqueueHabitFitCheck(tx, {
          userId,
          habitId: result.change.habitId,
          source: "ai_request",
          scope: `ai:${requestId}`
        });
      }
      if (args.decide) {
        Object.assign(result, await args.decide(tx, result));
      }
      if (args.analysisIntent !== undefined) {
        result.analysisIntent = args.analysisIntent;
        // A poll can see the transaction before the conversation worker finishes.
        if (result.goalClarification || result.goal) Object.assign(result, analysisReceiptFields(result, message));
      }
      if (args.validatedRetellingContext && command.intent === "chat" && args.analysisIntent === "chat" &&
          !result.change && !result.progress) {
        result.conversationHabitContextSource = "validated_retelling";
        result.habitContext = args.validatedRetellingContext;
      }
      requireLiveRequest();
      const wroteEvidence = Boolean(result.workEvidenceAdded || result.growthEvidence?.reviewRecorded || result.growthEvidence?.reviewPending);
      if ((command.intent !== "check_progress" && command.intent !== "chat" && command.intent !== "clarify") ||
          wroteEvidence || hasGoalAction || args.decide) {
        const receipt =
          (wroteEvidence || args.decide) && !result.change && !result.progress && !result.goal && result.actionStatus !== "needs_clarification"
            ? { ...result, reply: "这条消息已处理。" }
            : result;
        await tx.assistantAction.create({
          data: {
            userId,
            requestId,
            messageDigest: receiptDigest,
            intent: command.intent,
            ...(args.decide ? { followUpAsked: Boolean(result.followUp) } : {}),
            result: JSON.parse(JSON.stringify({
              ...receipt,
              ...(args.researchAuthorization ? { researchAuthorization: args.researchAuthorization } : {})
            })) as Prisma.InputJsonValue
          }
        });
      }
      return result;
    });
  } catch (error) {
    // A competing request may commit its receipt while this transaction rolls back.
    const recorded = await readReceipt(db, where, receiptDigest);
    if (recorded !== undefined) return recorded;
    throw error;
  }
}
