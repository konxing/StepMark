"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { aiErrorMessage } from "@/lib/ai-errors";
import { coachingStyles, profileQuestion, type CoachingStyle } from "@/lib/assistant-coaching";
import WorkEvidencePanel from "./work-evidence-panel";
import { useDictation } from "./use-dictation";
import { WorkbenchIcon } from "./workbench-icon";
import {
  canDiscussGoal, freezeChatRequest, permitsOriginalRequest, revokesCardConsent, withoutGoalPrefill,
  type GoalDiscussion, type PendingChatRequest
} from "./assistant-send-state";
import AssistantPracticeCard from "./assistant-practice-card";
import type { AssistantPracticeProposal, PracticeReference } from "@/lib/assistant-practice";
import type { AssistantGoalPlanProposal } from "@stepmark/contracts";
import { AssistantGoalPlanCard } from "./assistant-goal-plan-card";
import { ChatMarkdown } from "./chat-markdown";
import { chatRequestHistory, mergeChatHistory, upsertChatMessage, type ChatMessage } from "./assistant-message-state";

const assistantEndpoint = "/api/v1/assistant";
const availabilityLabels = {
  checking: "正在检查 AI 配置",
  accountChanged: "登录账户已切换。请刷新工作台后再继续对话。",
  ready: "AI 服务已配置",
  unconfigured: "AI 服务未配置",
  unavailable: "暂时无法读取 AI 配置"
};
type Availability = keyof typeof availabilityLabels;

type Reply = {
  reply: string;
  encouragement?: string;
  followUp?: string | null;
  change: { kind: string; habitId: string; habitTitle: string } | null;
  progress: {
    habitId: string;
    percent: number;
    repetitions: number;
    evidenceStale: boolean;
  } | null;
  workEvidenceAdded?: number;
  growthEvidence?: { status: string; reviewPending?: boolean; reviewUnavailable?: boolean };
  goal?: unknown;
  decision?: ResearchDecision | undefined;
  practiceProposal?: AssistantPracticeProposal | undefined;
  goalPlanProposal?: AssistantGoalPlanProposal | undefined;
  analysisRequestId?: string;
  analysisNotice?: string;
  analysisReply?: string;
  conversationRequestId?: string;
};
type AssistantReply = Reply & { error?: { code: string } };
type ResearchOutcome = {
  kind: string;
  status: string;
  capabilityRef: string;
  targetRef: string;
  jobId?: string;
  jobRevision?: number;
  jobStatus?: string;
  reason?: string;
  errorCode?: string;
  modelVersion?: string;
  resultSummary?: unknown;
};
type ResearchDecision = { decisionId: string; outcomes: ResearchOutcome[] };
type Bubble = ChatMessage & { receipt?: Reply | undefined; analysisRequestId?: string };
const stickerLabels = new Map([["highFive", "击掌"], ["starEyes", "星星眼"], ["strength", "加油"], ["trophy", "目标达成奖杯"]]);
const coachingLabels = { concise: "先说结论", steps: "分步建议", questions: "提问引导" };
type ChatPreferences = {
  consent: boolean; recordEvidence: boolean; researchConsent: boolean; personalGrowth: boolean;
  encouragementEnabled: boolean; coachingStyle?: CoachingStyle | undefined;
};
const defaultPreferences: ChatPreferences = {
  consent: false,
  recordEvidence: false,
  personalGrowth: false,
  encouragementEnabled: true,
  researchConsent: false
};
const researchStatusLabels: Record<string, string> = {
  PENDING: "排队等待",
  CLAIMED: "正在研究",
  DONE: "已完成",
  FAILED: "失败，可在下次对话重试",
  SKIPPED: "未执行",
  CANCELLED: "已取消",
  SUPERSEDED: "已被更新任务替代"
};

function hasActiveResearch(decision: ResearchDecision | null) {
  return decision?.outcomes.some((outcome) =>
    outcome.status === "queued" && ["PENDING", "CLAIMED"].includes(outcome.jobStatus ?? "PENDING")
  ) === true;
}

function resultRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function researchResultText(summary: unknown): string {
  if (typeof summary === "string") return summary;
  const value = resultRecord(summary);
  if (!value) return "";
  if (value.status === "UNAVAILABLE") return "结果不可用";
  const parts: string[] = [];
  const decision = resultRecord(value.decision);
  const hasDecision = decision?.decision === "no_action" || decision?.available === true;
  if (hasDecision) {
    parts.push(decision.decision === "no_action"
      ? "建议：本次不采取行动"
      : `建议：${typeof decision.selectedCandidateId === "string" ? decision.selectedCandidateId : "已生成"}`);
  }
  if (value.forecastAvailable === true) parts.push("预测结果已生成");
  const score = resultRecord(value.score);
  const targetsScored = score?.targetsScored;
  if (score && typeof targetsScored === "number" && Number.isInteger(targetsScored) && targetsScored > 0) {
    parts.push(`已评分 ${targetsScored} 个目标`);
    for (const [key, label] of [["meanLogLoss", "平均对数损失"], ["meanBrier", "平均 Brier"], ["meanRps", "平均 RPS"]] as const) {
      const metric = score[key];
      if (typeof metric === "number" && Number.isFinite(metric)) parts.push(`${label} ${metric.toFixed(3)}`);
    }
  }
  const outcome = resultRecord(value.outcomeScore);
  const feedbackCount = outcome?.feedbackCount;
  const refusals = outcome?.refusals;
  const hasOutcome = outcome !== null && typeof feedbackCount === "number" && Number.isInteger(feedbackCount) && feedbackCount >= 0 &&
    typeof refusals === "number" && Number.isInteger(refusals) && refusals >= 0;
  if (outcome && hasOutcome) {
    parts.push(`反馈 ${feedbackCount} 条，拒绝 ${refusals} 次`);
    for (const [key, label] of [["meanProgress", "平均进展"], ["meanBurden", "平均负担"]] as const) {
      const metric = outcome[key];
      if (typeof metric === "number" && Number.isFinite(metric)) parts.push(`${label} ${metric.toFixed(3)}`);
    }
  }
  if (parts.length === 0 && value.status === "INSUFFICIENT") {
    const reasons = Array.isArray(value.reasonCodes)
      ? value.reasonCodes.filter((reason): reason is string => typeof reason === "string").slice(0, 3).join("、")
      : "";
    parts.push(`证据不足${reasons ? `：${reasons}` : ""}`);
  }
  if (value.transfer === "unknown") parts.push("迁移效果未知");
  if (value.causalClaim === false && (hasDecision || hasOutcome)) parts.push("不作因果结论");
  return parts.join(" · ");
}

function validResearchDecision(value: unknown): ResearchDecision | null {
  if (!value || typeof value !== "object") return null;
  const decision = value as Partial<ResearchDecision>;
  return typeof decision.decisionId === "string" && Array.isArray(decision.outcomes)
    ? decision as ResearchDecision
    : null;
}

function ResearchCard({ decision }: { decision: ResearchDecision }) {
  return <details className="assistant-research" aria-label="本次研究任务">
    <summary>本次研究 · {hasActiveResearch(decision) ? "后台处理中" : "查看结果"}</summary>
    <p>研究结果供进一步核对。</p>
    {decision.outcomes.map((outcome, index) => <div key={outcome.jobId ?? `${outcome.capabilityRef}:${outcome.targetRef}:${index}`}>
      <p>{outcome.capabilityRef} · {outcome.status === "queued" ? researchStatusLabels[outcome.jobStatus ?? "PENDING"] ?? "状态未知"
        : outcome.status === "rejected" ? "未排队" : outcome.status === "no_action" ? "无需后台研究" : outcome.status}</p>
      {outcome.modelVersion && <p>研究模型版本：{outcome.modelVersion}</p>}
      {(outcome.errorCode || outcome.reason) && <p>原因：{outcome.errorCode ?? outcome.reason}</p>}
      {researchResultText(outcome.resultSummary) && <p>{researchResultText(outcome.resultSummary)}</p>}
    </div>)}
  </details>;
}

function waitForResearchPoll(signal: AbortSignal, delayMs: number) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, delayMs);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function preferencesStorageKey(userId: string) {
  return `stepmark:assistant-preferences:v1:${userId}`;
}

function readPreferences(userId: string): ChatPreferences {
  try {
    const stored = JSON.parse(localStorage.getItem(preferencesStorageKey(userId)) ?? "null") as
      | (Partial<ChatPreferences> & { scope?: string; growthEvidenceScope?: string })
      | null;
    return {
      consent: stored?.consent === true && stored.scope === "goals-v1",
      recordEvidence: stored?.recordEvidence === true && stored.growthEvidenceScope === "history-v1",
      researchConsent: stored?.researchConsent === true && stored.scope === "goals-v1",
      personalGrowth: stored?.personalGrowth === true,
      encouragementEnabled: stored?.encouragementEnabled !== false,
      coachingStyle: coachingStyles.find(value => value === stored?.coachingStyle)
    };
  } catch {
    return defaultPreferences;
  }
}

function rateLimitMessage(response: Response) {
  const raw = response.headers.get("Retry-After") ?? "";
  const seconds = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : 0;
  return seconds >= 1 && seconds <= 86400
    ? `请求已达到限制，请在约 ${Math.ceil(seconds / 60)} 分钟后重试。`
    : "请求已达到限制，请稍后再试。";
}

const suggestions = [
  { label: "弄清问题", icon: "spark", hint: "梳理事实与待验证的假设", text: "帮我梳理这个问题的事实、假设和待验证的地方：" },
  { label: "推进一件事", icon: "target", hint: "把想法变成下一步行动", text: "我想把这件事变成可执行的下一步：" },
  { label: "回顾结果", icon: "record", hint: "找出下次可以改进的地方", text: "这是我做过的一件事，帮我从结果里找出下次可调整的地方：" }
] as const;
const messageLink = /(https?:\/\/[^\s<>"'，。！？；：“”【】（）]+)/giu;

function messageContent(text: string) {
  return text.split(messageLink).map((part, index) => index % 2
    ? <a key={index} href={part} target="_blank" rel="noreferrer">{part}</a>
    : part);
}

const researchRequestKey = (owner: string) => `stepmark-assistant-research-request:${owner}`;

export default function AssistantChatPanel({
  pageUserId,
  visible,
  evidenceHost,
  onReturnToChat,
  onChanged
}: {
  pageUserId: string;
  visible: boolean;
  evidenceHost: HTMLElement | null;
  onReturnToChat: () => void;
  onChanged: (habitId: string | null) => Promise<void>;
}) {
  const [messages, setMessages] = useState<Bubble[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const analysisParents = useRef(new Map<string, string>());
  const [historyHost, setHistoryHost] = useState<HTMLElement | null>(null);
  const analysisPolls = useRef(new Set<string>());
  const [draft, setDraft] = useState("");
  const [draftOwner, setDraftOwner] = useState<string | null>(null);
  const [habitFeedback, setHabitFeedback] = useState<string | null>(null);
  const { start: startDictation, stop: stopDictation, cancel: cancelDictation, phase: dictationPhase,
    notice: dictationNotice, active: dictating } = useDictation(setDraft, 16000);
  const [requestedGoal, setRequestedGoal] = useState<GoalDiscussion>();
  const [selectedGoal, setSelectedGoal] = useState<GoalDiscussion>();
  const [selectedPractice, setSelectedPractice] = useState<PracticeReference>();
  const [growthEvidenceTarget, setGrowthEvidenceTarget] = useState<PracticeReference>();
  const [preferences, setPreferences] = useState(defaultPreferences);
  const [researchBusy, setResearchBusy] = useState(false);
  const [researchDecision, setResearchDecision] = useState<ResearchDecision | null>(null);
  const researchPoll = useRef<{ requestId: string; controller: AbortController } | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const permissionsRef = useRef<HTMLDetailsElement | null>(null);
  const researchAllowed = useRef(false);
  const researchGrantAt = useRef<string | undefined>(undefined);
  const owner = useRef<string | null>(null);
  const lastOwner = useRef<string | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(true);
  const [canJumpToLatest, setCanJumpToLatest] = useState(false);
  const [consentUser, setConsentUser] = useState<string | null>(null);
  const [availability, setAvailability] = useState<Availability>("checking");
  const [statusCheck, setStatusCheck] = useState(0);
  const [evidenceRevision, setEvidenceRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setChatNotice] = useState<{ text: string; tone: "info" | "success" | "warning" | "error" } | null>(null);
  const [retry, setRetry] = useState<PendingChatRequest | null>(null);
  const { consent, recordEvidence, researchConsent, personalGrowth } = preferences;
  useEffect(() => { setHistoryHost(document.getElementById("conversation-history-host")); }, []);
  useEffect(() => {
    const compose = (event: Event) => {
      const title = (event as CustomEvent<{ title?: string }>).detail?.title;
      if (typeof title === "string" && title.trim() && !activeRequest.current && !retry) {
        if (selectedGoal) setNotice("请先发送当前目标的消息或取消关联目标，再反馈习惯。", "info");
        else setHabitFeedback(title);
        onReturnToChat();
        requestAnimationFrame(() => document.getElementById("assistant-message")?.focus());
      }
    };
    window.addEventListener("stepmark-chat-compose", compose);
    return () => window.removeEventListener("stepmark-chat-compose", compose);
  }, [onReturnToChat, retry, selectedGoal]);

  useEffect(() => {
    if (!consentUser) { setDraftOwner(null); return; }
    const controller = new AbortController();
    const taskOwner = consentUser;
    const switchingAccounts = lastOwner.current !== null;
    let saved = "";
    try { saved = localStorage.getItem(`stepmark-chat-draft:${taskOwner}`) ?? ""; } catch {}
    setDraft(current => switchingAccounts ? saved : current || saved);
    setDraftOwner(taskOwner);
    setHistoryBusy(true);
    void fetch(`${assistantEndpoint}?view=history`, { signal: controller.signal, cache: "no-store" }).then(async response => {
      if (!response.ok) return;
      const data = await response.json() as { userId: string; messages: Bubble[]; pendingAnalysisIds?: string[]; nextCursor?: string | null };
      if (!controller.signal.aborted && owner.current === taskOwner && data.userId === taskOwner) {
        rememberAnalysisParents(data.messages);
        setMessages(current => mergeChatHistory(current, data.messages));
        setHistoryCursor(data.nextCursor ?? null);
        for (const requestId of data.pendingAnalysisIds ?? []) void watchAnalysis(requestId, taskOwner);
      }
    }).catch(() => {}).finally(() => {
      if (!controller.signal.aborted && owner.current === taskOwner) setHistoryBusy(false);
    });
    return () => controller.abort();
  }, [consentUser]);
  useEffect(() => {
    if (!consentUser || draftOwner !== consentUser) return;
    const saved = selectedGoal ? withoutGoalPrefill(draft, selectedGoal) : draft;
    try { localStorage.setItem(`stepmark-chat-draft:${consentUser}`, saved); } catch {}
  }, [draft, consentUser, draftOwner, selectedGoal]);

  function rememberAnalysisParents(items: Bubble[]) {
    for (const item of items) {
      if (item.analysisRequestId) analysisParents.current.set(item.analysisRequestId, item.turnId ?? item.id.split(":")[0]!);
      if (item.id.endsWith(":receipt") && item.turnId) analysisParents.current.set(item.id.split(":")[0]!, item.turnId);
    }
  }

  async function loadEarlierHistory() {
    if (!consentUser || !historyCursor || historyBusy) return;
    const taskOwner = consentUser;
    const scroll = transcript.current;
    const height = scroll?.scrollHeight ?? 0;
    const top = scroll?.scrollTop ?? 0;
    setHistoryBusy(true);
    try {
      const response = await fetch(`${assistantEndpoint}?view=history&before=${encodeURIComponent(historyCursor)}`, { cache: "no-store" });
      const data = await response.json() as { userId: string; messages: Bubble[]; nextCursor?: string | null };
      if (!response.ok || owner.current !== taskOwner || data.userId !== taskOwner) return;
      followsLatest.current = false;
      rememberAnalysisParents(data.messages);
      setMessages(current => mergeChatHistory(current, data.messages));
      setHistoryCursor(data.nextCursor ?? null);
      requestAnimationFrame(() => { if (scroll) scroll.scrollTop = top + scroll.scrollHeight - height; });
    } catch { if (owner.current === taskOwner) setNotice("较早对话暂未读取，请重试。", "warning"); }
    finally { if (owner.current === taskOwner) setHistoryBusy(false); }
  }

  function attachReceipt(requestId: string, receipt: Reply, text = receipt.analysisNotice ?? "") {
    const turnId = receipt.conversationRequestId ?? analysisParents.current.get(requestId) ?? requestId;
    analysisParents.current.set(requestId, turnId);
    setMessages(current => upsertChatMessage(current, { id: `${requestId}:receipt`, turnId,
      role: "assistant", kind: receipt.analysisReply ? "answer" : "status",
      text: receipt.analysisReply ?? text, receipt }));
  }

  function dismissCard(messageId: string, field: "practiceProposal" | "goalPlanProposal", text?: string) {
    setMessages(current => {
      const parent = current.find(item => item.id === messageId);
      const updated = current.map(item => item.id === messageId
        ? { ...item, receipt: item.receipt ? { ...item.receipt, [field]: undefined } : undefined } : item);
      return text && parent ? upsertChatMessage(updated, { id: `${messageId}:action-receipt`,
        turnId: parent.turnId ?? parent.id.split(":")[0]!, role: "assistant", kind: "status", text }) : updated;
    });
  }

  function clearCards() {
    setMessages(current => current.map(item => item.receipt
      ? { ...item, receipt: { ...item.receipt, practiceProposal: undefined, goalPlanProposal: undefined, decision: undefined } } : item));
  }

  function attachResearch(requestId: string, decision: ResearchDecision) {
    const turnId = analysisParents.current.get(requestId) ?? requestId;
    setMessages(current => {
      const existing = current.find(item => item.id === `${requestId}:receipt`);
      return upsertChatMessage(current, { id: `${requestId}:receipt`, turnId, role: "assistant", kind: "status",
        text: existing?.text ?? "", ...existing,
        receipt: { reply: "", change: null, progress: null, ...existing?.receipt, decision } });
    });
  }

  async function watchAnalysis(requestId: string, taskOwner: string) {
    if (analysisPolls.current.has(requestId)) return;
    analysisPolls.current.add(requestId);
    try {
    for (let attempt = 0; attempt < 60 && owner.current === taskOwner; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (owner.current !== taskOwner) return;
      const response = await fetch(`${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`, { cache: "no-store" }).catch(() => null);
      if (!response?.ok) continue;
      const recovered = await response.json() as { userId: string; receipt?: Reply; decision?:unknown; receiptState?:string; errorCode?:string };
      if (owner.current !== taskOwner || recovered.userId !== taskOwner) return;
      if (["failed","cancelled","skipped"].includes(recovered.receiptState ?? "")) {
        const text = recovered.errorCode === "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED"
          ? "研究授权已变化，本次后台分析已取消。可重新授权后发送新的请求。"
          : "本次后台分析未完成，对话已保留。需要保存的内容可重新发送，系统会检查已有记录。";
        attachReceipt(requestId, {reply:"",change:null,progress:null}, text);
        return;
      }
      if (!recovered.receipt) continue;
      const receipt = recovered.receipt;
      void watchResearchDecision(requestId, receipt.decision ?? recovered.decision, taskOwner);
      const notes = receipt.analysisNotice ?? [receipt.change ? `已保存${receipt.change.habitTitle}的记录。` : "",
        receipt.goal ? "目标已更新。" : "", receipt.workEvidenceAdded ? `已记录 ${receipt.workEvidenceAdded} 条成长证据。` : ""]
        .filter(Boolean).join("\n");
      attachReceipt(requestId, receipt, notes);
      if (receipt.change || receipt.goal || receipt.progress || receipt.workEvidenceAdded) {
        window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
        void onChanged(receipt.change?.habitId ?? receipt.progress?.habitId ?? null);
      }
      return;
    }
    if (owner.current === taskOwner) setNotice("后台分析仍在等待处理。对话已保留，重新进入后会继续更新。", "info");
    } finally { analysisPolls.current.delete(requestId); }
  }

  useEffect(() => {
    if (!visible) cancelDictation();
  }, [visible, cancelDictation]);

  function setNotice(text: string, tone: NonNullable<typeof notice>["tone"] = "error") {
    setChatNotice(text ? { text, tone } : null);
  }

  function goToLatest() {
    followsLatest.current = true;
    setCanJumpToLatest(false);
    const scroll = transcript.current;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }

  async function copyReply(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("已复制回复。", "success");
    } catch {
      setNotice("请选中回复文字后复制。", "info");
    }
  }

  useEffect(() => {
    if (visible && followsLatest.current && messages.length) goToLatest();
  }, [visible, messages, busy, researchDecision]);
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const id = query.get("practice");
    const revision = query.get("practiceRevision");
    if (id && /^[a-f0-9-]{36}$/iu.test(id) && revision !== null && /^\d{1,9}$/u.test(revision)) {
      setSelectedPractice({ id, revision: Number(revision) });
    }
  }, []);
  useEffect(() => {
    researchAllowed.current = consent && researchConsent;
  }, [consent, researchConsent]);

  useEffect(() => {
    const controller = new AbortController();
    async function loadAvailability() {
      try {
        const response = await fetch(assistantEndpoint, {
          cache: "no-store",
          signal: controller.signal
        });
        if (!response.ok) throw new Error("Assistant status request failed");
        const data = (await response.json()) as { configured?: unknown; userId?: unknown };
        if (
          typeof data.configured !== "boolean" ||
          typeof data.userId !== "string" ||
          !data.userId
        ) {
          throw new Error("Assistant status response was invalid");
        }
        if (controller.signal.aborted) return;
        // Another tab may have changed the session after the dashboard loaded.
        // Never combine the page's habits with another account's chat.
        if (data.userId !== pageUserId) {
          owner.current = null;
          setConsentUser(null);
          setPreferences(defaultPreferences);
          setAvailability("accountChanged");
          return;
        }
        const preferences = readPreferences(data.userId);
        const researchResponse = await fetch("/api/v1/quant/model-ai-consent", {
          cache: "no-store",
          signal: controller.signal
        }).catch(() => null);
        const research = researchResponse?.ok
          ? await researchResponse.json().catch(() => null) as { granted?: unknown; grantedAt?: unknown } | null
          : null;
        if (controller.signal.aborted) return;
        owner.current = data.userId;
        researchGrantAt.current = research?.granted === true && typeof research.grantedAt === "string" ? research.grantedAt : undefined;
        setConsentUser(data.userId);
        setPreferences({
          ...preferences,
          researchConsent: preferences.researchConsent && researchGrantAt.current !== undefined
        });
        setAvailability(data.configured ? "ready" : "unconfigured");
      } catch {
        if (!controller.signal.aborted) setAvailability("unavailable");
      }
    }
    void loadAvailability();
    return () => controller.abort();
  }, [statusCheck, pageUserId]);

  useEffect(() => {
    const userId = consentUser;
    if (!userId) return;
    const key = preferencesStorageKey(userId);
    const syncPreferences = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return;
      const next = readPreferences(userId);
      researchAllowed.current = next.consent && next.researchConsent;
      setPreferences(next);
      if (revokesCardConsent({ personalGrowth, researchConsent }, next)) clearCards();
      setRetry((pending) => pending && !permitsOriginalRequest(pending, { ...next, userId, researchGrantAt: researchGrantAt.current })
        ? { ...pending, receiptOnly: true } : pending);
    };
    window.addEventListener("storage", syncPreferences);
    return () => window.removeEventListener("storage", syncPreferences);
  }, [consentUser, personalGrowth, researchConsent]);

  function checkAvailability() {
    setAvailability("checking");
    setNotice("");
    setStatusCheck((value) => value + 1);
  }

  function changePreferences(next: ChatPreferences) {
    if (!consentUser) return;
    researchAllowed.current = next.consent && next.researchConsent;
    setPreferences(next);
    if (!next.recordEvidence) setGrowthEvidenceTarget(undefined);
    if (revokesCardConsent(preferences, next)) clearCards();
    setRetry((pending) => pending && !permitsOriginalRequest(pending, { ...next, userId: consentUser, researchGrantAt: researchGrantAt.current })
      ? { ...pending, receiptOnly: true } : pending);
    if (preferences.encouragementEnabled === next.encouragementEnabled && preferences.coachingStyle === next.coachingStyle) setNotice("");
    try {
      localStorage.setItem(
        preferencesStorageKey(consentUser),
        JSON.stringify({ ...next, scope: "goals-v1", growthEvidenceScope: "history-v1" })
      );
    } catch {
      setNotice("浏览器未能保存授权更改。当前页面已更新，重新进入时请确认开关状态。", "warning");
    }
  }

  async function changeResearchConsent(granted: boolean) {
    if (!consentUser || researchBusy) return;
    if (!granted) {
      researchAllowed.current = false;
      researchGrantAt.current = undefined;
      stopResearchPolling();
      changePreferences({ ...preferences, researchConsent: false });
      setResearchDecision(null);
      try { sessionStorage.removeItem(researchRequestKey(consentUser)); } catch {}
    }
    setResearchBusy(true);
    setNotice("");
    try {
      const response = await fetch("/api/v1/quant/model-ai-consent", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ granted, consentUserId: consentUser })
      });
      const saved = await response.json().catch(() => null) as { granted?: unknown; grantedAt?: unknown } | null;
      if (owner.current !== consentUser) return;
      if (!response.ok || saved?.granted !== granted || (granted && typeof saved?.grantedAt !== "string"))
        throw new Error("CONSENT_FAILED");
      researchGrantAt.current = granted ? saved.grantedAt as string : undefined;
      changePreferences({ ...preferences, researchConsent: granted });
    } catch {
      if (owner.current === consentUser) setNotice("研究授权未能更新，请稍后重试。撤回时，本页面已停止发送新的研究授权。");
    } finally {
      if (owner.current === consentUser) setResearchBusy(false);
    }
  }

  function stopResearchPolling() {
    researchPoll.current?.controller.abort();
    researchPoll.current = null;
  }

  async function watchResearchDecision(requestId: string, value: unknown, taskOwner = owner.current) {
    if (!taskOwner || owner.current !== taskOwner || !researchAllowed.current) return;
    const decision = validResearchDecision(value);
    if (!decision) return;
    try { sessionStorage.setItem(researchRequestKey(taskOwner), requestId); } catch {}
    stopResearchPolling();
    setResearchDecision(decision);
    attachResearch(requestId, decision);
    if (!hasActiveResearch(decision)) return;
    const controller = new AbortController();
    researchPoll.current = { requestId, controller };
    const current = () =>
      owner.current === taskOwner && researchAllowed.current &&
      researchPoll.current?.requestId === requestId &&
      researchPoll.current.controller === controller && !controller.signal.aborted;
    for (let attempt = 0; attempt < 40 && current(); attempt += 1) {
      try {
        await waitForResearchPoll(controller.signal, Math.min(5000, 1000 + attempt * 250));
        if (!current()) return;
        const response = await fetch(
          `${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`,
          { cache: "no-store", signal: controller.signal }
        );
        if (!response.ok) continue;
        const body = await response.json() as { userId?: string; decision?: unknown };
        if (body.userId !== taskOwner) continue;
        const latest = validResearchDecision(body.decision);
        if (!latest || latest.decisionId !== decision.decisionId || !current()) continue;
        setResearchDecision(latest);
        attachResearch(requestId, latest);
        if (!hasActiveResearch(latest)) {
          stopResearchPolling();
          return;
        }
      } catch {
        if (!current()) return;
      }
    }
    if (current()) {
      stopResearchPolling();
      setNotice("研究仍在后台进行，稍后重新进入页面可查看真实状态。", "info");
    }
  }

  useEffect(() => () => {
    stopResearchPolling();
    activeRequest.current?.abort();
    activeRequest.current = null;
  }, []);
  useEffect(() => {
    const previous = lastOwner.current;
    lastOwner.current = consentUser;
    if (previous === null) return;
    cancelDictation();
    stopResearchPolling();
    setResearchDecision(null);
    activeRequest.current?.abort();
    activeRequest.current = null;
    setMessages([]);
    analysisParents.current.clear();
    setHistoryCursor(null);
    setRetry(null);
    if (!consentUser) setDraft("");
    setHabitFeedback(null);
    setSelectedPractice(undefined);
    setGrowthEvidenceTarget(undefined);
    setSelectedGoal(undefined);
    setRequestedGoal(undefined);
    setBusy(false);
    setResearchBusy(false);
    followsLatest.current = true;
    setCanJumpToLatest(false);
  }, [consentUser, cancelDictation]);
  useEffect(() => {
    if (!consent || !researchConsent) {
      stopResearchPolling();
      setResearchDecision(null);
    }
  }, [consent, researchConsent]);

  useEffect(() => {
    if (!consentUser || !consent || !researchConsent) return;
    let requestId: string | null;
    try { requestId = sessionStorage.getItem(researchRequestKey(consentUser)); } catch { return; }
    if (!requestId) return;
    const controller = new AbortController();
    void fetch(`${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`, {
      cache: "no-store", signal: controller.signal
    }).then(async (response) => {
      if (!response.ok) return;
      const body = await response.json() as { userId?: string; decision?: unknown };
      if (body.userId !== consentUser) return;
      if (!controller.signal.aborted && researchAllowed.current && !activeRequest.current && !researchPoll.current) {
        void watchResearchDecision(requestId, body.decision, consentUser);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [consentUser, consent, researchConsent]);

  useEffect(() => {
    function prefill(event: Event) {
      const detail = (event as CustomEvent<GoalDiscussion>).detail;
      if (typeof detail?.text !== "string" || !detail.text.trim() ||
          typeof detail.id !== "string" || !detail.id.trim()) return;
      setRequestedGoal({
        id: detail.id, text: detail.text.trim().slice(0, 16000),
        title: typeof detail.title === "string" ? detail.title.trim() : "",
        fromLink: detail.fromLink === true
      });
    }
    window.addEventListener("stepmark:discuss-goal", prefill);
    return () => window.removeEventListener("stepmark:discuss-goal", prefill);
  }, []);

  // A goal deep link may resolve before the account and its saved draft.
  useEffect(() => {
    if (!requestedGoal) return;
    const draftsReady = !!consentUser && draftOwner === consentUser;
    const locked = !!retry || !!activeRequest.current || dictating;
    if (!draftsReady && availability === "checking") return;
    setRequestedGoal(undefined);
    if (!canDiscussGoal({ draft, selectedGoal, draftsReady, locked, habitFeedback })) {
      if (!requestedGoal.fromLink) {
        onReturnToChat();
        setNotice(locked ? "请先处理当前请求或结束语音输入，再讨论目标。" :
          !draftsReady ? "请先确认当前账户，再讨论目标。" :
          "已保留原草稿和关联。请先发送或清空草稿、取消习惯关联，再讨论目标。", "info");
      }
      return;
    }
    setSelectedGoal(requestedGoal);
    setDraft(requestedGoal.text);
    setNotice("");
    onReturnToChat();
    requestAnimationFrame(() => document.getElementById("assistant-message")?.focus());
  }, [requestedGoal, draft, draftOwner, consentUser, selectedGoal, retry, dictating, availability, habitFeedback, onReturnToChat]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const rawDraft = draft.trim();
    const message = retry?.body.message ?? feedbackPrefix + rawDraft;
    if (busy || dictating || activeRequest.current || !consentUser || owner.current !== consentUser || draftOwner !== consentUser ||
        (!retry && (!rawDraft || message.length > 16000 || availability !== "ready" || !consent))) return;

    const permissions = { userId: consentUser, ...preferences, researchGrantAt: researchGrantAt.current };
    const pending = retry ?? { body: freezeChatRequest({
      ...permissions, message, selectedGoalId: selectedGoal?.id, selectedPractice, growthEvidenceTarget,
      history: chatRequestHistory(messages),
      historyRefs: messages.filter(item => !item.kind || item.kind === "message")
        .map(item => item.id).filter(id => /^[0-9a-f-]{36}:(?:user|assistant)$/iu.test(id)).slice(-128)
    }), receiptOnly: false };
    const requestId = pending.body.requestId;
    setRetry(pending);
    setBusy(true);
    goToLatest();
    setNotice("");
    if (!retry) {
      setMessages((previous) =>
        upsertChatMessage(previous, { id: `${requestId}:user`, turnId: requestId, role: "user" as const, text: message })
      );
    }

    const controller = new AbortController();
    activeRequest.current = controller;
    const current = () => !controller.signal.aborted && owner.current === consentUser;
    try {
      let data: AssistantReply | null = null;
      if (retry) {
        const response = await fetch(`${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`, {
          cache: "no-store", signal: controller.signal
        });
        const recovered = (await response.json().catch(() => null)) as {
          userId?: string; receiptState?: string; receipt?: Reply;
        } | null;
        if (!current()) return;
        if (response.status === 401 || (recovered?.userId && recovered.userId !== consentUser)) {
          owner.current = null;
          setConsentUser(null);
          setPreferences(defaultPreferences);
          checkAvailability();
          return;
        }
        if (!response.ok || recovered?.userId !== consentUser) throw new Error("暂时无法确认原请求状态。");
        data = recovered.receipt ?? null;
        if (!data && (recovered.receiptState !== "not_found" ||
            !permitsOriginalRequest(pending, { ...permissions, researchGrantAt: researchGrantAt.current }) ||
            (pending.body.consentToResearch && !researchAllowed.current))) {
          setRetry({ ...pending, receiptOnly: true });
          setNotice("原请求的保存状态未确认。可以继续查询原回执，或明确发起新请求。", "warning");
          return;
        }
      }
      if (!data) {
        const response = await fetch(assistantEndpoint, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...pending.body, responseMode: "conversation", stream: true })
        });
        if (response.ok && response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "", text = "";
          const streamingId = `${requestId}:assistant`;
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              const event = /^event: (.+)$/m.exec(frame)?.[1];
              const raw = /^data: (.+)$/m.exec(frame)?.[1];
              if (!raw) continue;
              const payload = JSON.parse(raw);
              if (event === "error") throw new Error(aiErrorMessage(payload.code) ?? "本次回复未完成，请重试。");
              if (event === "complete") data = payload;
              if (event === "delta" && current()) {
                text += payload.text;
                setMessages(previous => upsertChatMessage(previous, { id: streamingId, turnId: requestId, role: "assistant", text }));
              }
            }
          }
          reader.releaseLock();
        } else data = (await response.json().catch(() => null)) as AssistantReply | null;
        if (!current()) return;
        const code = data?.error?.code;
        if (!response.ok) {
        if (code === "ASSISTANT_NOT_CONFIGURED") {
          setAvailability("unconfigured");
          throw new Error("服务器暂未配置对话 AI，可以使用手动管理。");
        }
        if (code === "ASSISTANT_CONSENT_ACCOUNT_CHANGED" || response.status === 401) {
          owner.current = null;
          setConsentUser(null);
          setPreferences(defaultPreferences);
          setRetry(null);
          checkAvailability();
          setNotice("登录账户已切换或过期。请确认当前账户与授权后再发送。");
          return;
        }
        if (response.status === 429) throw new Error(rateLimitMessage(response));
        if (code === "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED") {
          setRetry({ ...pending, receiptOnly: true });
          researchAllowed.current = false;
          researchGrantAt.current = undefined;
          changePreferences({ ...preferences, researchConsent: false });
          throw new Error("研究授权已变化。重新确认后可发起新请求。");
        }
        if (code === "ASSISTANT_REQUEST_ALREADY_ATTEMPTED" || code === "ASSISTANT_RECEIPT_RECOVERY_REQUIRED" ||
            code === "ASSISTANT_REQUEST_ID_REUSED") {
          setRetry({ ...pending, receiptOnly: true });
          throw new Error("这条请求已尝试过。请通过原编号查看已有回执。");
        }
        throw new Error(
          aiErrorMessage(code) ?? "本次请求未确认保存，请检查记录后重试，避免重复登记。"
        );
        }
      }
      if (!data || typeof data.reply !== "string") {
        throw new Error("AI 返回的数据无效，请稍后重试。");
      }
      if (data.analysisRequestId) {
        analysisParents.current.set(data.analysisRequestId, requestId);
        // Remember the async receipt before its decision exists, so a reload
        // can recover research that finished while this page was closed.
        if (pending.body.consentToResearch && researchAllowed.current) {
          try { sessionStorage.setItem(researchRequestKey(consentUser), data.analysisRequestId); } catch {}
        }
        void watchAnalysis(data.analysisRequestId, consentUser);
      }
      void watchResearchDecision(requestId, data.decision, consentUser);
      setRetry(null);
      setDraft("");
      setHabitFeedback(null);
      setSelectedGoal(undefined);
      setGrowthEvidenceTarget(undefined);
      const researchVisible = !pending.body.consentToResearch || researchAllowed.current;
      const followUp = researchVisible && typeof data.followUp === "string" ? data.followUp.trim() : "";
      const lines = [researchVisible ? data.reply : "这条请求已处理。研究授权已变化。"];
      if (typeof data.workEvidenceAdded === "number" && data.workEvidenceAdded > 0) {
        lines.push(`本次保存或更新了 ${data.workEvidenceAdded} 条成长证据。`);
      } else if (data.growthEvidence?.status === "duplicate") {
        lines.push("成长证据已有记录，本次没有重复记录。");
      }
      if (data.growthEvidence?.status === "needs_confirmation") lines.push("部分信息待确认，可补充发生日期或对应的行为。");
      if (data.growthEvidence?.reviewPending) lines.push("能力评价已排队。");
      else if (data.growthEvidence?.reviewUnavailable) lines.push("材料已保存，能力评价暂未完成。");
      const reply = lines.join("\n");
      const assistantText = followUp && !reply.includes(followUp) ? `${reply}\n${followUp}` : reply;
      setMessages(previous => upsertChatMessage(previous, { id: `${requestId}:assistant`, turnId: requestId,
        role: "assistant", text: assistantText, ...(data.analysisRequestId ? { analysisRequestId: data.analysisRequestId } : {}),
        ...(researchVisible ? { receipt: data } : {}) }));
      if (data.workEvidenceAdded) {
        setEvidenceRevision((value) => value + 1);
      }
      if (data.workEvidenceAdded || data.growthEvidence?.reviewPending || data.change || data.progress) {
        window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
      }
      if (data.change || data.progress || data.goal) {
        try {
          await onChanged(data.change?.habitId ?? data.progress?.habitId ?? null);
        } catch {
          if (current()) setNotice("记录已成功处理，但页面统计暂时刷新失败；请重新进入成长进度查看。", "warning");
        }
      }
    } catch (error) {
      if (!current()) return;
      setNotice(error instanceof Error ? error.message : "网络错误，请检查连接。");
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  }

  const feedbackPrefix = habitFeedback ? "关于习惯「" + habitFeedback + "」的近况：\n" : "";
  const feedbackTooLong = Boolean(habitFeedback && feedbackPrefix.length + draft.trim().length > 16000);
  const canSend =
    Boolean(consentUser) && draftOwner === consentUser &&
    !busy &&
    !dictating &&
    (retry !== null || (availability === "ready" && consent && !feedbackTooLong && draft.trim().length >= 1));
  const consentControl = (
    <label className="assistant-consent">
      <input
        type="checkbox"
        checked={consent}
        disabled={busy || !consentUser}
        onChange={(event) => changePreferences({ ...preferences, consent: event.target.checked })}
      />
      <span>
        允许向服务器配置的第三方 AI
        服务商发送我提交的消息、最近对话、习惯名称，以及目标、阶段、困难和进展摘要。
        可在对话中请 AI 新建目标、记录进展，保存结果以回执为准。
        本浏览器记住此账户的授权，可随时关闭。
      </span>
    </label>
  );

  function turnAttachments(item: Bubble) {
    const receipt = item.receipt;
    return <>
      {item.kind === "status" && item.text && <p className="assistant-turn-status" role="status">{item.text}</p>}
      {item.kind === "answer" && item.text && <div className="assistant-query-result"><small>当前记录</small><ChatMarkdown text={item.text} /></div>}
      {consent && consentUser && receipt?.goalPlanProposal && <AssistantGoalPlanCard
        proposal={receipt.goalPlanProposal} onDismiss={() => dismissCard(item.id, "goalPlanProposal")}
        onSaved={() => { if (owner.current !== consentUser) return; dismissCard(item.id, "goalPlanProposal", "新计划已保存。");
          void onChanged(null).catch(() => setNotice("新计划已保存，请刷新工作台。", "warning")); }} />}
      {consent && consentUser && receipt?.practiceProposal && <AssistantPracticeCard proposal={receipt.practiceProposal}
        ownerId={consentUser} onDismiss={() => dismissCard(item.id, "practiceProposal")}
        onSaved={(reference, reply, workEvidenceChanged) => {
          if (owner.current !== consentUser) return;
          dismissCard(item.id, "practiceProposal", reply); setSelectedPractice(reference);
          setEvidenceRevision(value => value + 1);
          if (workEvidenceChanged) window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
        }} />}
      {consent && researchConsent && receipt?.decision && <ResearchCard decision={receipt.decision} />}
    </>;
  }

  function turnDetails(item: Bubble) {
    const turnId = item.turnId ?? item.id.split(":")[0];
    const attached = messages.filter(part => part.id !== item.id &&
      (part.kind === "status" || part.kind === "answer" || part.id.endsWith(":receipt")) &&
      (part.turnId ?? analysisParents.current.get(part.id.split(":")[0]!)) === turnId);
    // History attaches a receipt to the reply. Live analysis attaches it to
    // the status just below. Render one local sticker for the whole turn.
    const key = item.receipt?.encouragement ?? attached.find(part => part.receipt?.encouragement)?.receipt?.encouragement;
    const label = key && stickerLabels.get(key);
    return <div className="assistant-turn-attachments">
      {turnAttachments(item)}
      {attached.map(part => <div key={part.id} id={`chat-${part.id}`}>{turnAttachments(part)}</div>)}
      {preferences.encouragementEnabled && label && <img className="encouragement-sticker"
        src={`/stickers/${key}.webp`} width={76} height={76} loading="lazy" alt={label} />}
    </div>;
  }

  return (
    <section className="assistant-chat" aria-label="StepMark AI 对话">
      <div
        className="assistant-transcript"
        ref={transcript}
        onScroll={(event) => {
          if (!visible) return;
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          followsLatest.current = scrollHeight - scrollTop - clientHeight <= 32;
          setCanJumpToLatest(!followsLatest.current);
        }}
      >
        <div className="assistant-transcript-content">
          {historyCursor && <button type="button" className="text-button assistant-earlier" disabled={historyBusy}
            onClick={() => void loadEarlierHistory()}>{historyBusy ? "正在读取…" : "加载更早对话"}</button>}
          {availability !== "ready" && (
            <div className="assistant-connection" data-state={availability}>
              <p role="status">{availabilityLabels[availability]}</p>
              {availability === "accountChanged" && (
                <button type="button" className="text-button" onClick={() => window.location.reload()}>刷新工作台</button>
              )}
              {(availability === "unconfigured" || availability === "unavailable") && (
                <div className="assistant-inline-actions">
                  <button type="button" className="text-button" onClick={checkAvailability}>
                    重新检查 AI 配置
                  </button>
                  <a href="#habit-records">使用手动管理</a>
                </div>
              )}
            </div>
          )}
          {!consent && availability === "ready" && (
            <section
              className="assistant-first-consent"
              aria-labelledby="assistant-consent-heading"
            >
              <h2 id="assistant-consent-heading">授权后使用 AI</h2>
              {consentControl}
            </section>
          )}
          {messages.length === 0 && availability === "ready" && consent && (
            <section className="assistant-empty" aria-label="开始对话">
              <span className="assistant-empty-icon" aria-hidden="true" />
              <h2>今天，想推进什么？</h2>
              <p>说说今天做了什么，或一起规划下一步。</p>
              <div className="assistant-suggestions">
                {suggestions.map(({ label, text, icon, hint }) => (
                  <button
                    type="button"
                    className="text-button"
                    key={label}
                    disabled={dictating || busy}
                    onClick={() => {
                      setDraft((current) => (current.trim() ? current : text));
                      document.getElementById("assistant-message")?.focus();
                    }}
                  >
                    <WorkbenchIcon name={icon} />
                    <span>{label}</span>
                    <small>{hint}</small>
                    <WorkbenchIcon name="arrow" />
                  </button>
                ))}
              </div>
            </section>
          )}
          <div className="assistant-messages" role="log" aria-live="polite" aria-label="对话消息">
            {messages.filter(item => !["status", "answer"].includes(item.kind ?? "") && !item.id.endsWith(":receipt")).map(item => (
              <div id={`chat-${item.id}`} className={item.role === "user" ? "assistant-message assistant-message-user" : "assistant-message"} key={item.id}>
                <span className="visually-hidden">{item.role === "user" ? "你" : "AI"}</span>
                <div className="assistant-bubble">{item.role === "assistant" ? <ChatMarkdown text={item.text} /> : messageContent(item.text)}</div>
                {item.role === "assistant" && <>
                  <button type="button" className="text-button assistant-copy" aria-label="复制回复" onClick={() => void copyReply(item.text)}>复制</button>
                  {turnDetails(item)}
                </>}
              </div>
            ))}
            {messages.filter(item => (item.kind === "status" || item.kind === "answer" || item.id.endsWith(":receipt")) &&
              !messages.some(parent => parent.id === `${item.turnId ?? analysisParents.current.get(item.id.split(":")[0]!)}:assistant`))
              .map(item => <div className="assistant-turn-attachments" key={item.id}>{turnAttachments(item)}</div>)}
          </div>
          {busy && (
            <p className="assistant-chat-help" role="status">
              正在处理请求…
            </p>
          )}
        </div>
      </div>

      <div className="assistant-footer">
        <form onSubmit={send} className="assistant-send-form">
          {canJumpToLatest && (
            <button className="text-button assistant-jump" type="button" onClick={goToLatest}>
              回到最新消息
            </button>
          )}
          {notice && (
            <p className="assistant-notice" data-tone={notice.tone} role="status">
              {notice.text}
            </p>
          )}
          {selectedGoal && (
            <div className="assistant-feedback-context">
              <span>当前目标{selectedGoal.title && ` · ${selectedGoal.title}`}</span>
              {!busy && !retry && (
                <button type="button" className="text-button" disabled={dictating} onClick={() => {
                  setDraft(current => withoutGoalPrefill(current, selectedGoal));
                  setSelectedGoal(undefined);
                  setNotice("");
                  document.getElementById("assistant-message")?.focus();
                }}>取消关联目标</button>
              )}
            </div>
          )}
          {(selectedPractice || growthEvidenceTarget || retry) && !busy && (
            <div className="assistant-inline-actions assistant-associations">
              {retry ? (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setRetry(null);
                    setNotice("下一次发送会创建新请求。", "info");
                  }}
                >
                  发起新请求
                </button>
              ) : (
                <>
                  {selectedPractice && (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setSelectedPractice(undefined)}
                    >
                      取消关联当前实践
                    </button>
                  )}
                  {growthEvidenceTarget && (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setGrowthEvidenceTarget(undefined)}
                    >
                      取消关联已选证据
                    </button>
                  )}
                </>
              )}
            </div>
          )}
          {habitFeedback && (
            <div className="assistant-feedback-context">
              <span>正在反馈：{habitFeedback}</span>
              <button type="button" className="text-button" disabled={busy || retry !== null}
                onClick={() => { setHabitFeedback(null); document.getElementById("assistant-message")?.focus(); }}>
                取消关联
              </button>
              {!recordEvidence && <small>成长证据记录未开启，可在「管理授权」中调整。</small>}
              {feedbackTooLong && <small role="status">文字和习惯名称合计超过 16000 字符，请缩短后发送。</small>}
            </div>
          )}
          <label htmlFor="assistant-message" className="visually-hidden">
            向 AI 描述行动或提问
          </label>
          <div className="assistant-compose">
            <textarea
              id="assistant-message"
              value={draft}
              disabled={busy || retry !== null}
              readOnly={dictating}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault();
                  if (!event.repeat) event.currentTarget.form?.requestSubmit();
                }
              }}
              maxLength={16000}
              rows={2}
              placeholder="输入目标、今天的行动或感受…"
            />
            <div className="assistant-compose-actions">
              {busy && <button type="button" className="assistant-dictation" onClick={() => {
                activeRequest.current?.abort(); activeRequest.current = null; setBusy(false); setRetry(null); setNotice("已停止生成。", "info");
              }}>停止生成</button>}
              <button
                type="button"
                className="assistant-dictation"
                aria-pressed={dictating}
                aria-describedby="assistant-dictation-help"
                disabled={busy || retry !== null || !consentUser || dictationPhase === "stopping"}
                onClick={() => (dictating ? stopDictation() : startDictation(draft))}
              >
                <WorkbenchIcon name={dictating ? "stop" : "mic"} />
                {dictating ? "停止" : "语音"}
              </button>
              <button type="submit" className="assistant-submit" disabled={!canSend} aria-busy={busy}>
                <WorkbenchIcon name="send" />
                {busy ? "处理中…" : retry ? "查看原请求" : "发送"}
              </button>
            </div>
          </div>
          <div className="assistant-composer-meta">
            {consent && personalGrowth && !draft.trim() && !busy && !retry && !dictating &&
              !selectedGoal && !selectedPractice && !habitFeedback && !growthEvidenceTarget && (
              <button type="button" className="text-button assistant-profile-question"
                disabled={!consentUser || draftOwner !== consentUser}
                onClick={() => {
                  if (permissionsRef.current) permissionsRef.current.open = false;
                  setDraft(current => current.trim() ? current : profileQuestion);
                  document.getElementById("assistant-message")?.focus();
                }}>看看我的成长画像</button>
            )}
            {(dictating || dictationNotice || ["starting", "stopping"].includes(dictationPhase)) && <p id="assistant-dictation-help" className="assistant-dictation-help" role="status">
              {dictationNotice ||
                (dictationPhase === "listening"
                  ? "正在听写，文字实时显示。"
                  : dictationPhase === "starting"
                    ? "等待浏览器打开麦克风…"
                    : dictationPhase === "stopping"
                      ? "正在整理最后一段…"
                      : "语音由浏览器处理，发送前可编辑。")}
            </p>}
            {consent && (
              <details
                ref={permissionsRef}
                className="assistant-permissions"
                onKeyDown={(event) => {
                  if (event.key === "Escape" && event.currentTarget.open) {
                    event.currentTarget.open = false;
                    event.currentTarget.querySelector("summary")?.focus();
                  }
                }}
              >
                <summary>管理授权</summary>
                <div className="assistant-permissions-panel">
                  <h2>对话授权</h2>
                  <p className="assistant-permission-summary">
              AI 已授权 · 成长证据：{recordEvidence ? "开" : "关"} · 长期摘要：
              {personalGrowth ? "开" : "关"} · 研究：{researchConsent ? "开" : "关"}
            </p>
                  {consentControl}
                  <label className="assistant-consent">
                    <input
                      type="checkbox"
                      checked={recordEvidence}
                      disabled={busy}
                      onChange={(event) =>
                        changePreferences({ ...preferences, recordEvidence: event.target.checked })
                      }
                    />
                    <span>
                      记录成长证据，允许保存习惯执行、感受和任务材料。保存结果以回执为准。
                    </span>
                  </label>
                  <label className="assistant-consent">
                    <input
                      type="checkbox"
                      checked={personalGrowth}
                      disabled={busy || !consentUser}
                      onChange={(event) =>
                        changePreferences({ ...preferences, personalGrowth: event.target.checked })
                      }
                    />
                    <span>允许 AI 按需使用长期成长摘要，从目标阶段、习惯执行与启动情况、能力表现和已核对反馈整理我的成长画像。</span>
                  </label>
                  {personalGrowth && <label className="assistant-coaching-style">
                    <span>指导方式</span>
                    <select value={preferences.coachingStyle ?? ""} disabled={busy || !consentUser}
                      onChange={event => changePreferences({ ...preferences,
                        coachingStyle: coachingStyles.find(value => value === event.target.value) })}>
                      <option value="">自然对话</option>
                      {coachingStyles.map(style => <option key={style} value={style}>{coachingLabels[style]}</option>)}
                    </select>
                  </label>}
                  <label className="assistant-consent">
                    <input type="checkbox" checked={preferences.encouragementEnabled}
                      onChange={event => changePreferences({ ...preferences, encouragementEnabled: event.target.checked })} />
                    <span>鼓励贴纸 · 完成习惯或达成目标后，随保存回执显示。仅影响本机显示。</span>
                  </label>
                  <label className="assistant-consent">
                    <input
                      type="checkbox"
                      checked={researchConsent}
                      disabled={busy || researchBusy || !consentUser}
                      onChange={(event) => void changeResearchConsent(event.target.checked)}
                    />
                    <span>
                      允许 AI
                      选择后台研究。记录成长证据时，也可从你主动提供的信息中提出待确认的情境。关闭会撤回授权并请求取消所属任务。
                    </span>
                  </label>
                </div>
              </details>
            )}
          </div>

        </form>
      </div>

      {evidenceHost &&
        createPortal(
          <WorkEvidencePanel
            key={consentUser}
            revision={evidenceRevision}
            researchConsent={researchConsent}
            userId={consentUser}
            onUse={
              consent && recordEvidence && !retry && !busy
                ? (reference) => {
                    setGrowthEvidenceTarget(reference);
                    onReturnToChat();
                  }
                : undefined
            }
          />,
          evidenceHost
        )}
      {historyHost && createPortal(<div className="conversation-history-list" aria-label="近期对话">
        <h2>近期对话</h2>
        {messages.filter(item => item.role === "user").slice(-18).reverse().map(item => <button key={item.id} type="button"
          onClick={() => { onReturnToChat(); requestAnimationFrame(() =>
            document.getElementById(`chat-${item.id}`)?.scrollIntoView({behavior:"smooth",block:"center"})); }}>
          {item.text.slice(0, 26)}{item.text.length > 26 ? "…" : ""}
        </button>)}
      </div>, historyHost)}
    </section>
  );
}
