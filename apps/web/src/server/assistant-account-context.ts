import type { AssistantHistory } from "@stepmark/contracts";
import type { PrismaClient } from "@/generated/prisma/client";
import type { AssistantRequest } from "./assistant-request";
import { readAcceptedHabitProposal, type SafeAssistantCommand } from "./assistant-command";
import { authorizeConversationalGoalAction, clarifyGoalAction, declinesLinkedGoal, type ParsedGoalAction } from "./assistant-goal-command";
import { selectAssistantGoals, type AssistantGoalSelection } from "./goal-service";
import { continuedGoalAmount, mentionsGoalCorrection, mentionsPreviousEntry, reportedGoalUnit } from "./goals/grounding";
import { readAssistantPersonalContext } from "./assistant-personal-context";
import { isProfileInquiry, wantsGrowthProfile } from "./assistant-coaching";

export type AccountGoals = Omit<AssistantGoalSelection, "scope"> & {
  scope: AssistantGoalSelection["scope"] | "stale" | "pending";
  readOnly?: boolean;
  correctionEvidenceId?: string;
  pendingAnalysisId?: string;
  continuationUnit?: string;
};

const goalReference = /(?:这个|该|刚才(?:说的|建的|的)?|刚刚(?:建的|的)?|上面那个)目标/u;
const progressQuery = /^(?:那|那么|所以)?(?:现在|目前)?(?:这个目标的?)?(?:进度|进展|还剩多少|还差多少|完成了多少|到哪了|下一步)(?:页|次|本|天|分钟)?(?:呢|了|如何|是多少|怎么样|做什么|该做什么)?[？?。！!]*$/u;

// The previous referenced conversation must belong to this account and match
// the exact previous user turn. A provider reply is never a write receipt.
async function previousGoal(db: Pick<PrismaClient, "assistantAction">, userId: string, body: AssistantRequest,
  history: AssistantHistory, previousConversationRequestId?: string) {
  if (body.responseMode !== "conversation") return;
  const requestId = previousConversationRequestId ?? body.historyRefs?.filter(ref => ref.endsWith(":user")).at(-1)?.slice(0, -5);
  const lastUser = history.filter(turn => turn.role === "user").at(-1)?.text;
  if (!requestId || requestId === body.requestId || !lastUser) return;
  const row = await db.assistantAction.findUnique({ where: { userId_requestId: { userId, requestId } },
    select: { intent: true, result: true } });
  const data = row?.result as { userMessage?: string; analysisRequestId?: string; analysisPending?: boolean; analysisReceipt?: {
    conversationRequestId?: string; researchAuthorization?: unknown; decision?: unknown; actionStatus?: string; goalClarification?: string;
    goal?: { op?: string; goalId?: string; evidenceId?: string }; change?: unknown; linkedGoal?: unknown;
    workEvidenceAdded?: number; habitContext?: unknown; progress?: unknown; analysisIntent?: string;
  } } | null;
  if (row?.intent !== "conversation" || data?.userMessage !== lastUser) return;
  const receipt = data?.analysisReceipt;
  if (!receipt && data.analysisPending && typeof data.analysisRequestId === "string") {
    return { pendingAnalysisId: data.analysisRequestId };
  }
  if (!receipt || (receipt.conversationRequestId && receipt.conversationRequestId !== requestId) ||
    receipt.change || receipt.linkedGoal || receipt.workEvidenceAdded || receipt.habitContext || receipt.progress ||
    receipt.analysisIntent === "clarify" ||
    receipt.researchAuthorization || receipt.decision || receipt.goalClarification || receipt.actionStatus === "needs_clarification") return;
  if ((receipt.goal?.op === "create_goal" || receipt.goal?.op === "record_progress") && typeof receipt.goal.goalId === "string")
    return { goalId: receipt.goal.goalId, evidenceId: receipt.goal.op === "record_progress" ? receipt.goal.evidenceId : undefined };
}

export async function readAccountGoals(db: Parameters<typeof selectAssistantGoals>[0] & Pick<PrismaClient, "assistantAction">,
  userId: string, body: AssistantRequest, history: AssistantHistory, previousConversationRequestId?: string): Promise<AccountGoals> {
  if (!body.includeGoalContext || (body.consentUserId && body.consentUserId.toLowerCase() !== userId.toLowerCase()))
    return { scope: "disabled", goals: [], truncated: false };
  try {
    const selected = body.selectedGoalId?.toLowerCase();
    const query = progressQuery.test(body.message.trim());
    const correcting = mentionsPreviousEntry(body.message) && mentionsGoalCorrection(body.message);
    const continuation = !selected && body.responseMode === "conversation" ? continuedGoalAmount(body.message) : undefined;
    const previous = correcting || (!selected && (query || continuation || goalReference.test(body.message)))
      ? await previousGoal(db, userId, body, history, previousConversationRequestId) : undefined;
    if (previous?.pendingAnalysisId) return { scope: "pending", goals: [], truncated: false,
      pendingAnalysisId: previous.pendingAnalysisId };
    if (correcting && selected && previous?.goalId && selected !== previous.goalId)
      return { scope: "conflict", goals: [], truncated: false };
    // A question asked by the assistant cannot identify a saved progress row.
    // Keep explicit names and selections usable when the receipt is absent.
    const needsReference = body.responseMode === "conversation" && correcting && !selected && !previous?.goalId;
    const selection = await selectAssistantGoals(db, userId, { message: body.message, overview: wantsGrowthProfile(body),
      previousTurn: needsReference ? undefined : history.at(-1)?.text, goalId: selected ?? previous?.goalId,
      continuation: previous?.goalId ? continuation : undefined });
    if (needsReference && selection.scope !== "named") return { scope: "titles", goals: [], truncated: false };
    if (selection.scope === "conflict" || selection.scope === "missing") return selection;
    if (continuation && previous?.goalId && selection.scope === "selected") {
      const goal = selection.goals[0]!;
      const latest = goal.recentAmounts?.[0];
      if (previous.evidenceId && previous.evidenceId !== latest?.id)
        return { scope: "stale", goals: [], truncated: false };
      const priorUnit = goal.quantityUnit ?? latest?.reportedUnit;
      // An open goal has no configured scale. Only infer a first report
      // when its unit fits the activity unambiguously.
      const compatible = priorUnit ? priorUnit === continuation.unit
        : /^(?:读|看|写)$/u.test(continuation.verb) && /^(?:页|章|篇|本|字|千字)$/u.test(continuation.unit);
      if (!compatible) return { scope: "conflict", goals: [], truncated: false };
      return { ...selection, continuationUnit: continuation.unit };
    }
    if (correcting && previous?.goalId) {
      // The latest active quantity may have changed since the reply. Never
      // redirect an edit to another entry, even on the same goal.
      if (!previous.evidenceId || selection.goals[0]?.recentAmounts?.[0]?.id !== previous.evidenceId)
        return { scope: "stale", goals: [], truncated: false };
      return { ...selection, correctionEvidenceId: previous.evidenceId };
    }
    return query || isProfileInquiry(body.message) ? { ...selection, readOnly: true } : selection;
  } catch {
    // A failed optional read must not disable chat or authorize a blind write.
    return { scope: "unavailable", goals: [], truncated: false };
  }
}

export async function optionalPersonalContext(...args: Parameters<typeof readAssistantPersonalContext>) {
  try { return { personalGrowth: await readAssistantPersonalContext(...args), growthUnavailable: false }; }
  catch { return { personalGrowth: undefined, growthUnavailable: true }; }
}

export function foregroundGoalContext(selection: AccountGoals) {
  return { scope: selection.scope, truncated: selection.truncated,
    goals: selection.goals.map(({ title, status, progressMode, quantityUnit, quantityTotal, percent, completed,
      currentStage, nextAction, dueDate, openIssues, recentAmounts }) => ({
      title, status, progressMode, quantityUnit, quantityTotal, percent, completed, currentStage, nextAction, dueDate,
      ...(recentAmounts?.[0] ? { lastReportedAmount: { value: recentAmounts[0].progressValue,
        kind: recentAmounts[0].progressKind, unit: recentAmounts[0].reportedUnit ?? quantityUnit ?? null } } : {}),
      openIssues: openIssues?.slice(0, 2).map(issue => issue.slice(0, 200))
    })) };
}

const blocked = {
  stale: "上一条进展已变化或无法核对，请说明要更正的目标和原数量。",
  pending: "上一轮还没有可核对的结果，先等它处理完成。",
  disabled: "本轮未启用目标授权，目标没有改动。",
  missing: "无法找到所选目标，请说一下目标名称。",
  conflict: "无法唯一确认对应的目标和单位，请说一下目标名称和这次的进展。",
  unavailable: "暂时无法读取目标，请稍后重试。"
} as const;

export function authorizeAccountGoal(selection: AccountGoals, body: AssistantRequest, history: AssistantHistory,
  raw: ParsedGoalAction | null) {
  const { scope, goals } = selection;
  if (selection.readOnly) return null;
  if (selection.continuationUnit && (raw?.op !== "record_progress" || raw.kind !== "completed_content" ||
      raw.progressKind !== "delta" || raw.progressValue == null || !raw.quote ||
      reportedGoalUnit(raw.quote, raw.progressValue) !== selection.continuationUnit))
    return clarifyGoalAction("请核对这次新增的数量和单位。");
  if (scope === "stale" || scope === "pending") return clarifyGoalAction(blocked[scope]);
  if (selection.correctionEvidenceId && (raw?.op !== "record_progress" || raw.kind !== "correction" ||
    raw.evidenceId !== selection.correctionEvidenceId))
    return clarifyGoalAction("未能核对上一条进展，请说明原来的数量和更正后的数量。");
  if (scope === "disabled" || scope === "missing" || scope === "conflict" || scope === "unavailable") {
    const requested = body.selectedGoalId || (raw && raw.op !== "none") ||
      /(?:关联|链接|连接).{0,6}目标/u.test(body.message) || authorizeConversationalGoalAction(null, body.message, [], history);
    return requested || scope === "conflict" || scope === "missing" ? clarifyGoalAction(blocked[scope]) : null;
  }
  if (selection.truncated && raw && raw.op !== "create_goal" && raw.op !== "none")
    return clarifyGoalAction("匹配的目标太多，请说一下完整的目标名称。");
  return authorizeConversationalGoalAction(raw, body.message, goals, history, body.localDate, scope === "selected" ? goals[0]?.id : undefined);
}

export function allowLinkedGoal(selection: AccountGoals, message: string, history: AssistantHistory, command: SafeAssistantCommand) {
  const title = command.habitPlan?.goalTitle.trim();
  if (!title || command.intent !== "create_habit" || selection.readOnly || selection.correctionEvidenceId || selection.scope in blocked) return false;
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
