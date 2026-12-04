"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { aiErrorMessage } from "@/lib/ai-errors";
import WorkEvidencePanel from "./work-evidence-panel";
import { useDictation } from "./use-dictation";
import { WorkbenchIcon } from "./workbench-icon";
import { freezeChatRequest, permitsOriginalRequest, type PendingChatRequest } from "./assistant-send-state";
import AssistantPracticeCard from "./assistant-practice-card";
import type { AssistantPracticeProposal, PracticeReference } from "@/lib/assistant-practice";
import type { AssistantGoalPlanProposal } from "@stepmark/contracts";
import { AssistantGoalPlanCard } from "./assistant-goal-plan-card";

const assistantEndpoint = "/api/v1/assistant";
const availabilityLabels = {
  checking: "正在检查 AI 配置",
  ready: "AI 服务已配置",
  unconfigured: "AI 服务未配置",
  unavailable: "暂时无法读取 AI 配置"
};
type Availability = keyof typeof availabilityLabels;

type Reply = {
  reply: string;
  followUp?: string | null;
  change: { kind: string; habitId: string; habitTitle: string } | null;
  progress: {
    habitId: string;
    percent: number;
    repetitions: number;
    evidenceStale: boolean;
  } | null;
  workEvidenceAdded?: number;
  growthEvidence?: { status: string };
  goal?: unknown;
  decision?: ResearchDecision;
  practiceProposal?: AssistantPracticeProposal;
  goalPlanProposal?: AssistantGoalPlanProposal;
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
type Bubble = { id: string; role: "assistant" | "user"; text: string };
type ChatPreferences = { consent: boolean; recordEvidence: boolean; researchConsent: boolean; personalGrowth: boolean };
const defaultPreferences: ChatPreferences = {
  consent: false,
  recordEvidence: false,
  personalGrowth: false,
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
      personalGrowth: stored?.personalGrowth === true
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

const welcome: Bubble = {
  id: "welcome",
  role: "assistant",
  text: "说说你做了什么、怎么做的、最后怎么样了。你也可以聊习惯或问我下一步怎么验证。"
};

const researchRequestKey = (owner: string) => `stepmark-assistant-research-request:${owner}`;

export default function AssistantChatPanel({
  onChanged
}: {
  onChanged: (habitId: string | null) => Promise<void>;
}) {
  const [messages, setMessages] = useState<Bubble[]>([welcome]);
  const [draft, setDraft] = useState("");
  const { start: startDictation, stop: stopDictation, cancel: cancelDictation, phase: dictationPhase,
    notice: dictationNotice, active: dictating } = useDictation(setDraft, 600);
  const [selectedGoalId, setSelectedGoalId] = useState<string>();
  const [selectedPractice, setSelectedPractice] = useState<PracticeReference>();
  const [growthEvidenceTarget, setGrowthEvidenceTarget] = useState<PracticeReference>();
  const [practiceProposal, setPracticeProposal] = useState<AssistantPracticeProposal>();
  const [goalPlanProposal, setGoalPlanProposal] = useState<AssistantGoalPlanProposal>();
  const [preferences, setPreferences] = useState(defaultPreferences);
  const [researchBusy, setResearchBusy] = useState(false);
  const [researchDecision, setResearchDecision] = useState<ResearchDecision | null>(null);
  const researchPoll = useRef<{ requestId: string; controller: AbortController } | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const researchAllowed = useRef(false);
  const researchGrantAt = useRef<string | undefined>(undefined);
  const owner = useRef<string | null>(null);
  const [consentUser, setConsentUser] = useState<string | null>(null);
  const [availability, setAvailability] = useState<Availability>("checking");
  const [statusCheck, setStatusCheck] = useState(0);
  const [evidenceRevision, setEvidenceRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState<PendingChatRequest | null>(null);
  const { consent, recordEvidence, researchConsent, personalGrowth } = preferences;
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const id = query.get("practice");
    const revision = query.get("practiceRevision");
    if (id && /^[a-f0-9-]{36}$/iu.test(id) && revision !== null && /^\d{1,9}$/u.test(revision)) {
      setSelectedPractice({ id, revision: Number(revision) });
    }
  }, []);
  useEffect(() => {
    researchAllowed.current = researchConsent;
  }, [researchConsent]);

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
        const preferences = readPreferences(data.userId);
        const researchResponse = await fetch("/api/v1/quant/model-ai-consent", {
          cache: "no-store",
          signal: controller.signal
        }).catch(() => null);
        const research = researchResponse?.ok
          ? await researchResponse.json().catch(() => null) as { granted?: unknown; grantedAt?: unknown } | null
          : null;
        if (controller.signal.aborted) return;
        if (owner.current && owner.current !== data.userId) {
          setSelectedPractice(undefined); setGrowthEvidenceTarget(undefined); setPracticeProposal(undefined);
        }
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
  }, [statusCheck]);

  useEffect(() => {
    const userId = consentUser;
    if (!userId) return;
    const key = preferencesStorageKey(userId);
    const syncPreferences = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return;
      const next = readPreferences(userId);
      researchAllowed.current = next.researchConsent;
      setPreferences(next);
      if (!next.consent || !next.personalGrowth) setPracticeProposal(undefined);
      setRetry((pending) => pending && !permitsOriginalRequest(pending, { ...next, userId, researchGrantAt: researchGrantAt.current })
        ? { ...pending, receiptOnly: true } : pending);
    };
    window.addEventListener("storage", syncPreferences);
    return () => window.removeEventListener("storage", syncPreferences);
  }, [consentUser]);

  function checkAvailability() {
    setAvailability("checking");
    setNotice("");
    setStatusCheck((value) => value + 1);
  }

  function changePreferences(next: ChatPreferences) {
    if (!consentUser) return;
    setPreferences(next);
    if (!next.recordEvidence) setGrowthEvidenceTarget(undefined);
    if (!next.consent || (!next.personalGrowth && preferences.personalGrowth)) setPracticeProposal(undefined);
    if (!next.consent || (!next.personalGrowth && preferences.personalGrowth) ||
        (!next.researchConsent && preferences.researchConsent)) setGoalPlanProposal(undefined);
    setRetry((pending) => pending && !permitsOriginalRequest(pending, { ...next, userId: consentUser, researchGrantAt: researchGrantAt.current })
      ? { ...pending, receiptOnly: true } : pending);
    setNotice("");
    try {
      localStorage.setItem(
        preferencesStorageKey(consentUser),
        JSON.stringify({ ...next, scope: "goals-v1", growthEvidenceScope: "history-v1" })
      );
    } catch {
      setNotice("浏览器未能保存授权更改。当前页面已更新，重新进入时请确认开关状态。");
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

  async function watchResearchDecision(requestId: string, value: unknown) {
    const decision = validResearchDecision(value);
    if (!decision) return;
    stopResearchPolling();
    setResearchDecision(decision);
    if (!hasActiveResearch(decision)) return;
    const controller = new AbortController();
    researchPoll.current = { requestId, controller };
    const current = () =>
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
        const body = await response.json() as { decision?: unknown };
        const latest = validResearchDecision(body.decision);
        if (!latest || latest.decisionId !== decision.decisionId || !current()) continue;
        setResearchDecision(latest);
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
      setNotice("研究仍在后台进行，稍后重新进入页面可查看真实状态。");
    }
  }

  useEffect(() => () => {
    stopResearchPolling();
    activeRequest.current?.abort();
    activeRequest.current = null;
  }, []);
  useEffect(() => {
    cancelDictation();
    stopResearchPolling();
    setResearchDecision(null);
    activeRequest.current?.abort();
    activeRequest.current = null;
    setMessages([welcome]);
    setGoalPlanProposal(undefined);
    setRetry(null);
    setDraft("");
    setSelectedGoalId(undefined);
    setBusy(false);
    setResearchBusy(false);
  }, [consentUser, cancelDictation]);
  useEffect(() => {
    if (!researchConsent) {
      stopResearchPolling();
      setResearchDecision(null);
    }
  }, [researchConsent]);

  useEffect(() => {
    if (!consentUser || !researchConsent) return;
    let requestId: string | null;
    try { requestId = sessionStorage.getItem(researchRequestKey(consentUser)); } catch { return; }
    if (!requestId) return;
    const controller = new AbortController();
    void fetch(`${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`, {
      cache: "no-store", signal: controller.signal
    }).then(async (response) => {
      if (!response.ok) return;
      const body = await response.json() as { decision?: unknown };
      if (!controller.signal.aborted && researchAllowed.current && !activeRequest.current && !researchPoll.current) {
        void watchResearchDecision(requestId, body.decision);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [consentUser, researchConsent]);

  useEffect(() => {
    function prefill(event: Event) {
      const detail = (event as CustomEvent<{ id: string; text: string }>).detail;
      if (!retry && !activeRequest.current && typeof detail?.text === "string" && typeof detail.id === "string") {
        cancelDictation();
        setDraft(detail.text.trim().slice(0, 600));
        setSelectedGoalId(detail.id);
      }
    }
    window.addEventListener("stepmark:discuss-goal", prefill);
    return () => window.removeEventListener("stepmark:discuss-goal", prefill);
  }, [retry, cancelDictation]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = retry?.body.message ?? draft.trim();
    if (busy || dictating || activeRequest.current || !consentUser || owner.current !== consentUser ||
        (!retry && (message.length < 2 || availability !== "ready" || !consent))) return;

    const permissions = { userId: consentUser, ...preferences, researchGrantAt: researchGrantAt.current };
    const pending = retry ?? { body: freezeChatRequest({
      ...permissions, message, selectedGoalId, selectedPractice, growthEvidenceTarget,
      history: messages.filter((item) => item.id !== "welcome").slice(-6)
        .map(({ role, text }) => ({ role, text: text.trim().slice(0, 300).trimEnd() }))
        .filter((item) => item.text)
    }), receiptOnly: false };
    const requestId = pending.body.requestId;
    setRetry(pending);
    setBusy(true);
    setNotice("");
    setDraft(message);
    if (!retry) {
      setMessages((previous) =>
        [...previous, { id: crypto.randomUUID(), role: "user" as const, text: message }].slice(-16)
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
          setNotice("原请求的保存状态未确认。可以继续查询原回执，或明确发起新请求。");
          return;
        }
      }
      if (!data) {
        const response = await fetch(assistantEndpoint, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(pending.body)
        });
        data = (await response.json().catch(() => null)) as AssistantReply | null;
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
      if (data.decision && researchAllowed.current) {
        try { sessionStorage.setItem(researchRequestKey(consentUser), requestId); } catch {}
        void watchResearchDecision(requestId, data.decision);
      }
      setRetry(null);
      setDraft("");
      setSelectedGoalId(undefined);
      setGrowthEvidenceTarget(undefined);
      const researchVisible = !pending.body.consentToResearch || researchAllowed.current;
      if (researchVisible && data.practiceProposal) setPracticeProposal(data.practiceProposal);
      if (researchVisible && data.goalPlanProposal) setGoalPlanProposal(data.goalPlanProposal);
      const followUp = researchVisible && typeof data.followUp === "string" ? data.followUp.trim() : "";
      const lines = [researchVisible ? data.reply : "这条请求已处理。研究授权已变化。"];
      if (typeof data.workEvidenceAdded === "number") {
        lines.push(data.growthEvidence?.status === "duplicate" && !data.workEvidenceAdded
          ? "已关联原行为，本次没有重复记录。" : `本次保存或更新了 ${data.workEvidenceAdded} 条成长证据。`);
      }
      if (data.growthEvidence?.status === "needs_confirmation") lines.push("部分信息待确认，可补充发生日期或对应的行为。");
      const reply = lines.join("\n");
      const assistantText = followUp && !reply.includes(followUp) ? `${reply}\n${followUp}` : reply;
      setMessages((previous) =>
        [
          ...previous,
          { id: crypto.randomUUID(), role: "assistant" as const, text: assistantText }
        ].slice(-16)
      );
      if (data.workEvidenceAdded) setEvidenceRevision((value) => value + 1);
      if (data.change || data.progress || data.goal) {
        try {
          await onChanged(data.change?.habitId ?? data.progress?.habitId ?? null);
        } catch {
          if (current()) setNotice("记录已成功处理，但页面统计暂时刷新失败；请重新进入成长进度查看。");
        }
      }
    } catch (error) {
      if (!current()) return;
      setDraft(message);
      setNotice(error instanceof Error ? error.message : "网络错误，请检查连接。");
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  }

  const canSend = Boolean(consentUser) && !busy && !dictating &&
    (retry !== null || (availability === "ready" && consent && draft.trim().length >= 2));
  return (
    <section className="dashboard-panel assistant-chat" aria-label="StepMark AI 对话">
      <div className="assistant-chat-heading">
        <div>
          <h2><span className="assistant-icon"><WorkbenchIcon name="spark" /></span>AI 工作台</h2>
          <p>提问、复盘，或记录一次真实的行动。</p>
        </div>
        <span className="assistant-chat-tag" role="status">
          {availabilityLabels[availability]}
        </span>
      </div>
      <div className="assistant-messages" data-empty={messages.length === 1 && messages[0]?.id === "welcome"}
        role="log" aria-live="polite" aria-label="对话消息">
        {messages.map((item) => (
          <p
            className={"assistant-bubble " + (item.role === "user" ? "assistant-bubble-user" : "")}
            key={item.id}
          >
            {item.text}
          </p>
        ))}
      </div>
      {consent && consentUser && goalPlanProposal &&
        <AssistantGoalPlanCard key={`${goalPlanProposal.goalId}:${goalPlanProposal.expectedRevision}`}
          proposal={goalPlanProposal} onDismiss={() => setGoalPlanProposal(undefined)} onSaved={() => {
            if (owner.current !== consentUser) return;
            setGoalPlanProposal(undefined);
            setNotice("新计划已保存。");
            void onChanged(null).catch(() => setNotice("新计划已保存，请刷新工作台。"));
          }} />}
      {consent && consentUser && practiceProposal && <AssistantPracticeCard key={practiceProposal.id} proposal={practiceProposal}
        ownerId={consentUser} onDismiss={() => setPracticeProposal(undefined)} onSaved={(reference, reply) => {
          if (owner.current !== consentUser) return;
          setPracticeProposal(undefined);
          setSelectedPractice(reference);
          setEvidenceRevision((value) => value + 1);
          setMessages((items) => [...items, { id: crypto.randomUUID(), role: "assistant" as const, text: reply }].slice(-16));
        }} />}
      <form onSubmit={send} className="assistant-send-form">
        <label htmlFor="assistant-message">向 AI 描述你的行动或提问</label>
        <div className="assistant-compose">
          <textarea
            id="assistant-message"
            value={draft}
            disabled={busy || retry !== null}
            readOnly={dictating}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={600}
            rows={2}
            placeholder="输入你的问题，或用语音说一说…"
          />
          <div className="assistant-compose-actions">
            <button type="button" className="assistant-dictation" aria-pressed={dictating}
              aria-describedby="assistant-dictation-help" disabled={busy || retry !== null || !consentUser || dictationPhase === "stopping"}
              onClick={() => dictating ? stopDictation() : startDictation(draft)}>
              <WorkbenchIcon name={dictating ? "stop" : "mic"} />{dictating ? "停止" : "语音"}
            </button>
            <button type="submit" className="assistant-submit" disabled={!canSend}>
              <WorkbenchIcon name="send" />{busy ? "处理中…" : retry ? "查看原请求" : "发送"}
            </button>
          </div>
        </div>
        <p id="assistant-dictation-help" className="assistant-dictation-help" role="status">
          {dictationNotice || (dictationPhase === "listening" ? "正在听写，文字会实时显示。" :
            dictationPhase === "starting" ? "等待浏览器打开麦克风…" : dictationPhase === "stopping" ? "正在整理最后一段…" :
              "语音由浏览器识别服务处理，转写后可修改再发送。")}
        </p>
        {retry && !busy && <button type="button" className="text-button" onClick={() => {
          setRetry(null);
          setNotice("下一次发送会创建新请求。");
        }}>发起新请求</button>}
        {selectedPractice && !retry && <button type="button" className="text-button" disabled={busy}
          onClick={() => setSelectedPractice(undefined)}>取消关联当前实践</button>}
        {growthEvidenceTarget && !retry && <button type="button" className="text-button" disabled={busy}
          onClick={() => setGrowthEvidenceTarget(undefined)}>取消关联已选证据</button>}
        <label className="assistant-consent">
          <input
            type="checkbox"
            checked={consent}
            disabled={busy || !consentUser}
            onChange={(event) =>
              changePreferences({ ...preferences, consent: event.target.checked })
            }
          />
          <span>
            允许向服务器配置的第三方 AI
            服务商发送我提交的消息、最近对话、习惯名称，以及目标、阶段、困难和进展摘要。本浏览器记住此账户的授权，可随时关闭。
          </span>
        </label>
        {consent && (
          <label className="assistant-consent">
            <input
              type="checkbox"
              checked={recordEvidence}
              disabled={busy}
              onChange={(event) =>
                changePreferences({ ...preferences, recordEvidence: event.target.checked })
              }
            />
            <span>记录成长证据时，AI 会结合当前原话和少量已有记录区分新行为与历史补充。</span>
          </label>
        )}
        {consent && <label className="assistant-consent">
          <input type="checkbox" checked={personalGrowth} disabled={busy || !consentUser}
            onChange={(event) => changePreferences({ ...preferences, personalGrowth: event.target.checked })} />
          <span>允许 AI 使用本人相关的长期成长摘要和已核对反馈。</span>
        </label>}
        {consent && (
          <label className="assistant-consent">
            <input
              type="checkbox"
              checked={researchConsent}
              disabled={busy || researchBusy || !consentUser}
              onChange={(event) => void changeResearchConsent(event.target.checked)}
            />
            <span>
              允许 AI 选择后台研究。记录成长证据时，也可从你主动提供的信息中提出待确认的情境。关闭会撤回授权并请求取消所属任务。
            </span>
          </label>
        )}
        {researchDecision && (
          <div className="assistant-chat-help" aria-live="polite" aria-label="本次研究任务">
            <p>本次研究 · 研究结论不会自动采用</p>
            {researchDecision.outcomes.map((outcome, index) => (
              <div key={outcome.jobId ?? `${outcome.capabilityRef}:${outcome.targetRef}:${index}`}>
                <p>
                  {outcome.capabilityRef} · {outcome.status === "queued"
                    ? researchStatusLabels[outcome.jobStatus ?? "PENDING"] ?? "状态未知"
                    : outcome.status === "rejected"
                      ? "未排队"
                      : outcome.status === "no_action"
                        ? "无需后台研究"
                        : outcome.status}
                </p>
                {outcome.modelVersion && <p>研究模型版本：{outcome.modelVersion}</p>}
                {(outcome.errorCode || outcome.reason) && (
                  <p>原因：{outcome.errorCode ?? outcome.reason}</p>
                )}
                {researchResultText(outcome.resultSummary) && (
                  <p>{researchResultText(outcome.resultSummary)}</p>
                )}
              </div>
            ))}
          </div>
        )}
        {(availability === "unconfigured" || availability === "unavailable") && (
          <p className="assistant-chat-help">
            可以继续使用手动管理。{" "}
            <button type="button" className="text-button" onClick={checkAvailability}>
              重新检查 AI 配置
            </button>
          </p>
        )}
        {notice && (
          <p className="assistant-error" role="status">
            {notice}
          </p>
        )}
      </form>
      <WorkEvidencePanel key={consentUser} revision={evidenceRevision} researchConsent={researchConsent} userId={consentUser}
        onUse={consent && recordEvidence && !retry && !busy ? (reference) => {
          setGrowthEvidenceTarget(reference);
          document.getElementById("assistant-message")?.focus();
        } : undefined} />
    </section>
  );
}
