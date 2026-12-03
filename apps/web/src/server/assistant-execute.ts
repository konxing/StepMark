import type { Prisma } from "@/generated/prisma/client";
import {
  assistantMessageDigest,
  validateClientLocalDate,
  type SafeAssistantCommand
} from "./assistant-command";
import type { SafeGoalAction } from "./assistant-goal-command";
import { executeAssistantHabitAction, type AssistantHabitResult } from "./assistant-habit-actions";
import { getDb } from "./db";
import { ApiError } from "./security";
import type { groundedWorkEvidence } from "./work-evidence";
import { saveAssistantWorkEvidence } from "./work-evidence-store";
import { invalidateAllAbilitySnapshots, refreshHabitShadowSnapshot } from "./quant-snapshots";
import { enqueueHabitFitCheck } from "./model-fit/enqueue";
import { executeGoalAction } from "./goal-service";
import { writeComBHypotheses, type SourcedComBHypothesis } from "./habit-com-b";
import type { DecisionReceipt } from "./assistant-decision";

export type AssistantResult = AssistantHabitResult & {
  workEvidenceAdded?: number;
  goal?: unknown;
  decision?: DecisionReceipt;
  followUp?: string | null;
};

type AssistantExecution = {
  userId: string;
  requestId: string;
  message: string;
  localDate: string;
  command: SafeAssistantCommand;
  model: string;
  workEvidence?: ReturnType<typeof groundedWorkEvidence>;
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
  return receipt.result as AssistantResult;
}

export async function executeAssistantCommand(args: AssistantExecution): Promise<AssistantResult> {
  const { userId, requestId, message, command, model, workEvidence = [], goalAction = null } = args;
  const localDate = validateClientLocalDate(args.localDate);
  const hasWorkEvidence = workEvidence.length > 0;
  const hasGoalAction = goalAction !== null && goalAction.op !== "none";
  const noWriteReply =
    /(?:已(?:经)?|帮你|为你)(?:帮你|为你|替你)?(?:记下|记录好|保存|创建|建立|更新|归档|取消)|(?:已经|已)把.{1,30}(?:记入|记到|保存|更新)/u.test(
      command.reply
    )
      ? "本次没有保存新的记录。你可以明确说出要记录的目标或实际进展。"
      : command.reply;

  // Ordinary replies have no durable receipt unless the message records work
  // evidence or a goal mutation.
  if (
    (command.intent === "chat" || command.intent === "clarify") &&
    !hasWorkEvidence &&
    !hasGoalAction &&
    !args.decide
  ) {
    return {
      reply: goalAction?.followUp || (noWriteReply || "我没有改动任何记录。").slice(0, 500),
      change: null,
      progress: null
    };
  }

  const messageDigest = assistantMessageDigest(message);
  const db = getDb();
  const where = { userId_requestId: { userId, requestId } };
  const old = await readReceipt(db, where, messageDigest);
  if (old !== undefined) return old;

  // The mutation and its replay receipt commit together.
  try {
    return await db.$transaction(async (tx) => {
      if (args.decide) {
        // Serialize a decision receipt with competing executions and revocation for this owner.
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      }
      const previous = await readReceipt(tx, where, messageDigest);
      if (previous !== undefined) return previous;

      const fallback =
        command.intent === "clarify" ? "请再说具体一点，我不会在不确定时修改记录。" : "我理解了。";
      const result: AssistantResult = (await executeAssistantHabitAction({
        tx,
        userId,
        localDate,
        command,
        message,
        model
      })) ?? {
        reply: (hasWorkEvidence || hasGoalAction
          ? command.reply || fallback
          : noWriteReply || fallback
        ).slice(0, 500),
        change: null,
        progress: null
      };

      if (hasWorkEvidence) {
        result.workEvidenceAdded = await saveAssistantWorkEvidence(
          tx,
          userId,
          localDate,
          model,
          workEvidence
        );
        if (result.workEvidenceAdded > 0) {
          await invalidateAllAbilitySnapshots({ db: tx, userId });
        }
      }
      if (hasGoalAction && goalAction) {
        result.goal = await executeGoalAction(tx, {
          userId,
          requestId,
          messageDigest,
          action: goalAction,
          model
        });
        const receipt = {
          create_goal: "目标已保存。",
          record_progress: (result.goal as { replayed?: boolean })?.replayed
            ? "已经处理过这条进展，没有重复累计。"
            : goalAction.kind === "correction"
              ? "进展已更正并重新计算。"
              : "进展已记录。",
          update_plan: "新计划版本已保存。",
          change_status: "目标状态已更新。",
          link: "目标关联已保存。",
          none: ""
        }[goalAction.op];
        result.reply = result.change || result.progress ? result.reply + receipt : receipt;
      } else if (goalAction?.followUp && !result.change && !result.progress) {
        result.reply = goalAction.followUp;
      }
      if (args.comB?.length && result.change?.habitId) {
        await writeComBHypotheses(tx, {
          userId,
          habitId: result.change.habitId,
          hypotheses: args.comB
        });
      }
      if (result.change?.habitId) {
        await refreshHabitShadowSnapshot({ db: tx, userId, habitId: result.change.habitId });
        if (command.requestRefit) {
          // AI only requests a review; the bounded worker decides and validates.
          await enqueueHabitFitCheck(tx, {
            userId,
            habitId: result.change.habitId,
            source: "ai_request",
            scope: `ai:${requestId}`
          });
        }
      }
      if (args.decide) {
        Object.assign(result, await args.decide(tx, result));
      }
      if (command.intent !== "check_progress" || hasWorkEvidence || hasGoalAction || args.decide) {
        const receipt =
          (hasWorkEvidence || args.decide) && !result.change && !result.progress && !result.goal
            ? { ...result, reply: "这条消息已处理。" }
            : result;
        await tx.assistantAction.create({
          data: {
            userId,
            requestId,
            messageDigest,
            intent: command.intent,
            ...(args.decide ? { followUpAsked: Boolean(result.followUp) } : {}),
            result: JSON.parse(JSON.stringify(receipt)) as Prisma.InputJsonValue
          }
        });
      }
      return result;
    });
  } catch (error) {
    // A competing request may commit its receipt while this transaction rolls back.
    const recorded = await readReceipt(db, where, messageDigest);
    if (recorded !== undefined) return recorded;
    throw error;
  }
}
