import type { AssistantHistory } from "@stepmark/contracts";
import type { PrismaClient } from "@/generated/prisma/client";
import type { AssistantRequest } from "./assistant-request";
import { readAcceptedHabitProposal, type SafeAssistantCommand } from "./assistant-command";
import { authorizeConversationalGoalAction, clarifyGoalAction, declinesLinkedGoal, type ParsedGoalAction } from "./assistant-goal-command";
import { selectAssistantGoals, type AssistantGoalSelection } from "./goal-service";
import { readAssistantPersonalContext } from "./assistant-personal-context";

// Only an explicit reference to the previous goal can reuse a receipt. Never
// infer a target from the newest record, a provider ID, or a free-text promise.
async function previousGoal(db: Pick<PrismaClient, "assistantAction">, userId: string, body: AssistantRequest,
  history: AssistantHistory, previousConversationRequestId?: string) {
  if (body.responseMode !== "conversation" || !/(?:这个|该|刚才(?:说的|建的|的)?|刚刚(?:建的|的)?|上面那个)目标/u.test(body.message)) return;
  const requestId = previousConversationRequestId ?? body.historyRefs?.filter(ref => ref.endsWith(":user")).at(-1)?.slice(0, -5);
  const lastUser = history.filter(turn => turn.role === "user").at(-1)?.text;
  if (!requestId || requestId === body.requestId || !lastUser) return;
  const row = await db.assistantAction.findUnique({ where: { userId_requestId: { userId, requestId } },
    select: { intent: true, result: true } });
  const data = row?.result as { userMessage?: string; analysisReceipt?: {
    researchAuthorization?: unknown; decision?: unknown; actionStatus?: string; goalClarification?: string;
    goal?: { op?: string; goalId?: string }; change?: unknown; linkedGoal?: unknown;
  } } | null;
  const receipt = data?.analysisReceipt;
  if (row?.intent !== "conversation" || data?.userMessage !== lastUser || !receipt || receipt.change || receipt.linkedGoal ||
    receipt.researchAuthorization || receipt.decision || receipt.goalClarification || receipt.actionStatus === "needs_clarification") return;
  if (receipt.goal?.op === "create_goal" || receipt.goal?.op === "record_progress") return receipt.goal.goalId;
}

export async function readAccountGoals(db: Parameters<typeof selectAssistantGoals>[0] & Pick<PrismaClient, "assistantAction">,
  userId: string, body: AssistantRequest, history: AssistantHistory, previousConversationRequestId?: string): Promise<AssistantGoalSelection> {
  if (!body.includeGoalContext || (body.consentUserId && body.consentUserId.toLowerCase() !== userId.toLowerCase()))
    return { scope: "disabled", goals: [], truncated: false };
  try {
    const goalId = body.selectedGoalId?.toLowerCase() ?? await previousGoal(db, userId, body, history, previousConversationRequestId);
    return await selectAssistantGoals(db, userId, { message: body.message, previousTurn: history.at(-1)?.text, goalId });
  } catch {
    // A failed optional read must not disable chat or authorize a blind write.
    return { scope: "unavailable", goals: [], truncated: false };
  }
}

export async function optionalPersonalContext(...args: Parameters<typeof readAssistantPersonalContext>) {
  try { return { personalGrowth: await readAssistantPersonalContext(...args), growthUnavailable: false }; }
  catch { return { personalGrowth: undefined, growthUnavailable: true }; }
}

export function foregroundGoalContext(selection: AssistantGoalSelection) {
  return { scope: selection.scope, truncated: selection.truncated,
    goals: selection.goals.map(({ title, status, progressMode, quantityUnit, quantityTotal, percent, completed,
      currentStage, nextAction, dueDate, openIssues }) => ({
      title, status, progressMode, quantityUnit, quantityTotal, percent, completed, currentStage, nextAction, dueDate,
      openIssues: openIssues?.slice(0, 2).map(issue => issue.slice(0, 200))
    })) };
}

const blocked = {
  disabled: "本轮未启用目标授权，目标没有改动。",
  missing: "无法找到所选目标，请说一下目标名称。",
  conflict: "所选目标和提到的目标不同，请确认是哪一个。",
  unavailable: "暂时无法读取目标，请稍后重试。"
} as const;

export function authorizeAccountGoal(selection: AssistantGoalSelection, body: AssistantRequest, history: AssistantHistory,
  raw: ParsedGoalAction | null) {
  const { scope, goals } = selection;
  if (scope === "disabled" || scope === "missing" || scope === "conflict" || scope === "unavailable") {
    const requested = body.selectedGoalId || (raw && raw.op !== "none") ||
      /(?:关联|链接|连接).{0,6}目标/u.test(body.message) || authorizeConversationalGoalAction(null, body.message, [], history);
    return requested || scope === "conflict" || scope === "missing" ? clarifyGoalAction(blocked[scope]) : null;
  }
  if (selection.truncated && raw && raw.op !== "create_goal" && raw.op !== "none")
    return clarifyGoalAction("匹配的目标太多，请说一下完整的目标名称。");
  return authorizeConversationalGoalAction(raw, body.message, goals, history, body.localDate, scope === "selected" ? goals[0]?.id : undefined);
}

export function allowLinkedGoal(selection: AssistantGoalSelection, message: string, history: AssistantHistory, command: SafeAssistantCommand) {
  const title = command.habitPlan?.goalTitle.trim();
  if (!title || command.intent !== "create_habit" || selection.scope in blocked) return false;
  if (declinesLinkedGoal(message)) return false;
  const displayed = readAcceptedHabitProposal(message, history, command.proposalResponse);
  const source = (displayed?.sourceText ?? message).replace(/[*「」“”"]/gu, "");
  if (displayed) {
    const titles = [...source.matchAll(/^\s*(?:[-#]+\s*)?(?:关联)?(?:成长|学习)?目标(?:名称)?\s*[:：]\s*([^\r\n]+)/gmu)];
    return titles.length === 1 && titles[0]![1]!.trim().replace(/[。！!]$/u, "") === title;
  }
  return source.split(/[，,。！？!?；;\r\n]+/u).some(clause =>
    clause.includes("目标") && clause.includes(title) && /(?:关联|链接|添加|新建|建立|创建|设定)/u.test(clause));
}
