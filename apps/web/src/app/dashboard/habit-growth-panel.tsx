"use client";
import { withHabitCalendar } from "./habit-calendar-query";
import { useCallback, useEffect, useRef, useState } from "react";
import HabitModelFitPanel from "./habit-model-fit-panel";
import HabitTrainingPanel from "./habit-training-panel";
import type { ForecastCheck } from "@stepmark/contracts";
import { ForecastReview } from "./forecast-check";
import { formatHabitTimestamp, reflectionOccurrenceTime } from "./habit-record-time";
const reflectionAiLabels: Record<string, string> = {
  PENDING: "AI 分析中", COMPLETED: "AI 分析已完成", FAILED: "AI 分析未完成", DISABLED: "未授权 AI"
};
type Dynamics = {
  display?: { lifecycle: string; initiation: string; execution: string };
  modelVersion: string;
  initiation: {
    level: number | null;
    median: number | null;
    ewma: number | null;
    trend: string;
    evidenceDays: number;
    stale: boolean;
  };
  execution: {
    level: number | null;
    median: number | null;
    ewma: number | null;
    evidenceDays: number;
  };
  stability: {
    eligible: number;
    completed: number;
    rate: number | null;
    wilsonLow: number | null;
    wilsonHigh: number | null;
    recentEligible: number;
    recentCompleted: number;
  };
  context: { stability: string; taggedOpportunities: number; dominantTag: string | null };
  history: { completed: number; eligible: number };
  lifecycle: string;
  evidenceLevel: string;
  uncertainty: number;
  note: string;
};
type DualResearchProjection = {
  modelCode: "habit-dual-v1";
  status: string;
  adoptionAllowed: false;
  dimensions: {
    initiation: { status: string; evidenceDays: number } | null;
    execution: { status: string; evidenceDays: number } | null;
  };
};
type Progress = {
  initiationCheck?: ForecastCheck | null;
  execution?: { completed: number; eligible: number; lastOccurredAt: string | null; lastLocalDate: string | null;
    lastRecordedAt: string | null };
  naturalInitiation?: { directRatingDays: number; inferredDays: number; evidenceDays: number };
  freshness?: { status: "unknown" | "historical" | "recent"; lastObservedAt: string | null; lastRecordedAt: string | null };
  progress: number;
  repetitionSignal: number;
  automaticitySignal: number | null;
  chatAutomaticity?: { days: number; medianLow: number; medianHigh: number; stale: boolean } | null;
  eligibleOpportunities?: number;
  observedCompletionRate?: number | null;
  recentExecution?: { completed: number; eligible: number; inconsistent: boolean } | null;
  completedRepetitions: number;
  evidenceCount: number;
  directRatingDays?: number;
  inferredDays?: number;
  evidenceBasis?: "none" | "self_report" | "conversation" | "mixed";
  stageLabel?: string;
  aiAnnotationCount: number;
  reviewDue: boolean;
  nextReviewAt: string | null;
  stage: string;
  policyVersion: string;
  reviewEnabled: boolean;
  reviewReason: string;
  evidenceStale: boolean;
  lastRatingAt: string | null;
  dynamics?: Dynamics;
  research?: { dual?: DualResearchProjection | null };
  legacyProgress?: Progress;
};
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function dualResearchFromJobResult(value: unknown): DualResearchProjection | null {
  const batch = record(value);
  if (
    batch?.kind !== "native_research_batch" ||
    batch.modelCode !== "habit-dual-v1" ||
    batch.adoptionAllowed !== false ||
    !Array.isArray(batch.executions)
  ) return null;
  const selected = batch.executions
    .map(record)
    .find((entry) => entry?.purpose === "select");
  const nativeResult = record(selected?.result);
  const dimensions = record(record(nativeResult?.output)?.dimensions);
  if (!nativeResult || !dimensions) return null;
  function dimension(name: "initiation" | "execution") {
    const valueAtDimension = record(dimensions?.[name]);
    return {
      status: typeof valueAtDimension?.status === "string" ? valueAtDimension.status : "INSUFFICIENT",
      evidenceDays: typeof valueAtDimension?.evidenceDays === "number"
        ? valueAtDimension.evidenceDays
        : 0
    };
  }
  return {
    modelCode: "habit-dual-v1",
    status: typeof nativeResult.status === "string" ? nativeResult.status : "INSUFFICIENT",
    adoptionAllowed: false,
    dimensions: { initiation: dimension("initiation"), execution: dimension("execution") }
  };
}

type Reflection = {
  id: string;
  eventId: string | null;
  note: string | null;
  initiationLevel: number | null;
  aiConsent: boolean;
  aiStatus: string;
  aiLevel: number | null;
  aiQuote: string | null;
  createdAt: string;
  timePrecision?: string | null;
  observedAt?: string | null;
  observedLocalDate?: string | null;
  event?: { opportunityKey: string; occurredAt: string } | null;
};
const options = [
  ["0", "非常抗拒"],
  ["1", "需要逼自己"],
  ["2", "有一点纠结"],
  ["3", "比较自然"],
  ["4", "几乎不用思考"]
] as const;
const stages: Record<string, string> = {
  collecting_evidence: "收集证据",
  developing: "形成中",
  maintaining: "维护观察",
  review_due: "建议复查",
  needs_fresh_evidence: "等待近期反馈"
};
const lifecycleLabels: Record<string, string> = {
  insufficient_evidence: "证据不足",
  forming: "形成中",
  maintaining: "稳定维持",
  suspected_decline: "疑似衰退",
  declining: "已观察到衰退",
  recovering: "恢复中",
  unknown: "当前未知"
};
const trendLabels: Record<string, string> = {
  growing: "增长",
  stable: "维持",
  declining: "下降",
  recovering: "恢复",
  unknown: "待观察"
};
const evidenceLabels: Record<string, string> = {
  insufficient: "不足",
  limited: "有限",
  moderate: "中等",
  strong: "较充分"
};
const levelLabels = ["非常抗拒", "需要逼自己", "有一点纠结", "比较自然", "几乎不用思考"];

async function readGrowth(habitId: string) {
  const [progressResponse, historyResponse, fitResponse] = await Promise.all([
    fetch(withHabitCalendar("/api/v1/habits/" + habitId + "/progress"), { cache: "no-store" }),
    fetch("/api/v1/habits/" + habitId + "/reflections", { cache: "no-store" }),
    fetch(`/api/v1/quant/habits/${encodeURIComponent(habitId)}/fit`, { cache: "no-store" })
      .catch(() => null)
  ]);
  if (!progressResponse.ok || !historyResponse.ok) throw new Error("NO_PROGRESS");
  const [progressData, historyData] = await Promise.all([
    progressResponse.json() as Promise<Progress>,
    historyResponse.json() as Promise<{ reflections: Reflection[] }>
  ]);
  const fitData = fitResponse?.ok
    ? await fitResponse.json().catch(() => null) as {
        job: { result: unknown } | null;
        researchJobs?: { dual?: { status: string; result: unknown } | null };
      } | null
    : null;
  const dual = dualResearchFromJobResult(
    fitData?.researchJobs?.dual?.status === "DONE" ? fitData?.researchJobs?.dual?.result : null
  );
  return {
    progress: dual ? { ...progressData, research: { ...progressData.research, dual } } : progressData,
    history: historyData.reflections.slice(0, 6)
  };
}

export default function HabitGrowthPanel({
  habitId,
  habitTitle,
  eventId,
  revision,
  onEvidenceChanged
}: {
  habitId: string;
  habitTitle: string;
  eventId?: string | null;
  revision: number;
  onEvidenceChanged: () => void;
}) {
  const [result, setResult] = useState<Progress | null>(null);
  const [history, setHistory] = useState<Reflection[]>([]);
  const [level, setLevel] = useState<string>("");
  const [executionLevel, setExecutionLevel] = useState<string>("");
  const [observedNow, setObservedNow] = useState(false);
  const [note, setNote] = useState("");
  const [linkedEventId, setLinkedEventId] = useState(eventId ?? null);
  const [consent, setConsent] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const readVersion = useRef(0);
  const [readState, setReadState] = useState<"loading" | "ready" | "failed">("loading");
  const load = useCallback(async () => {
    const version = ++readVersion.current;
    setReadState("loading");
    try {
      const next = await readGrowth(habitId);
      if (version !== readVersion.current) return;
      setResult(next.progress);
      setHistory(next.history);
      setReadState("ready");
    } catch {
      if (version === readVersion.current) setReadState("failed");
    }
  }, [habitId]);
  useEffect(() => {
    setLinkedEventId(eventId ?? null);
    void load();
    return () => { readVersion.current++; };
  }, [load, eventId, revision]);

  // A failed read must never turn an acknowledged write into a retryable write.
  function saved(notice: string) {
    setMessage(notice);
    onEvidenceChanged();
    void load();
  }
  async function toggleReview() {
    if (!result || busy) return;
    setBusy(true);
    setMessage("");
    const enabled = !result.reviewEnabled;
    try {
      const response = await fetch("/api/v1/habits/" + habitId + "/reviews", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled })
      });
      if (!response.ok) throw new Error();
      setResult(current => current && { ...current, reviewEnabled: enabled,
        ...(!enabled ? { reviewDue: false, nextReviewAt: null } : {}) });
      saved(enabled ? "应用内复查提示已开启。" : "应用内复查提示已关闭。");
    } catch {
      setMessage("复查设置修改失败。");
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (busy || (!note.trim() && !level && !executionLevel)) return;
    setBusy(true);
    setMessage("");
    try {
      const payload: Record<string, unknown> = { aiConsent: consent && Boolean(note.trim()) };
      if (note.trim()) payload.note = note.trim();
      if (level) payload.initiationLevel = Number(level);
      if (executionLevel) payload.executionLevel = Number(executionLevel);
      if (linkedEventId) payload.eventId = linkedEventId;
      if (!linkedEventId && observedNow) {
        const observed = new Date();
        payload.timePrecision = "exact";
        payload.observedAt = observed.toISOString();
        payload.observedLocalDate = [observed.getFullYear(), String(observed.getMonth() + 1).padStart(2, "0"),
          String(observed.getDate()).padStart(2, "0")].join("-");
      }
      const res = await fetch("/api/v1/habits/" + habitId + "/reflections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        setMessage(res.status === 409 ? "这次行动已有感受记录，未重复保存。"
          : res.status === 429 ? "本次未保存，已达到记录频率上限。"
          : "无法确认是否保存，请先核对最近的感受记录。");
        return;
      }
      const response = await res.json().catch(() => null) as { reflection?: { aiStatus: string } } | null;
      setLevel("");
      setNote("");
      setExecutionLevel("");
      setObservedNow(false);
      setConsent(false);
      setLinkedEventId(null);
      saved(response?.reflection?.aiStatus === "PENDING" ? "感受已保存，AI 分析已排队。"
        : response?.reflection?.aiStatus === "DISABLED" ? "感受已保存，未向外部 AI 发送文字。"
        : "感受已保存。");
    } catch {
      setMessage("无法确认是否保存，请先核对最近的感受记录。");
    } finally {
      setBusy(false);
    }
  }
  async function modifyReflection(reflection: Reflection, action: "revoke" | "delete") {
    if (busy) return;
    if (
      action === "delete" &&
      !confirm("彻底删除这条感受和 StepMark 中保存的 AI 结果？此操作不可撤销。")
    )
      return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/v1/habits/" + habitId + "/reflections/" + reflection.id, {
        method: action === "delete" ? "DELETE" : "PATCH"
      });
      if (!response.ok) {
        setMessage(
          response.status === 409
            ? "AI 正在处理该记录，可能已向供应商发送文字；此刻无法保证取消，请稍后重试。"
            : "操作失败，请稍后重试。"
        );
        return;
      }
      const data = await response.json().catch(() => null) as { mayHaveBeenSentToProvider: boolean } | null;
      setHistory(rows => action === "delete" ? rows.filter(row => row.id !== reflection.id)
        : rows.map(row => row.id === reflection.id
          ? { ...row, aiConsent: false, aiStatus: "DISABLED", aiLevel: null, aiQuote: null } : row));
      const notice = action === "delete" ? "已删除这条感受及相关的本地分析。" : "已撤回 AI 授权，保留原始记录。";
      saved(notice + (data?.mayHaveBeenSentToProvider === false ? "" : "如已发送给服务商，先前的文字无法撤回。"));
    } catch {
      setMessage("网络错误，未能完成操作。");
    } finally {
      setBusy(false);
    }
  }
  async function addSelfRating(reflectionId: string, initiationLevel: number) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/v1/habits/${habitId}/reflections/${reflectionId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initiationLevel })
      });
      if (response.status === 409) {
        setMessage("这条记录已有自评，或关联的行动已更改。");
        void load();
        return;
      }
      if (!response.ok) throw new Error();
      setHistory((rows) =>
        rows.map((row) => (row.id === reflectionId ? { ...row, initiationLevel } : row))
      );
      saved("本人启动感受已保存。");
    } catch {
      setMessage("无法确认是否保存，稍后可重试同一选项。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section id="habit-progress" className="dashboard-panel" aria-label="习惯养成进度">
      <h2>{habitTitle} · 成长记录</h2>
      {readState === "failed" && <p role="status" className="review-prompt">
        {result ? "进度和历史暂时无法刷新，以下数据可能已过期。" : "进度和历史暂时无法读取。"}
        <button type="button" className="text-button" disabled={busy} onClick={load}>重新读取进度</button>
      </p>}
      {result ? (
        <>
          <div className="progress-head">
            <strong>{result.stageLabel ?? stages[result.stage] ?? "等待证据"}</strong>
            <span>{result.progress.toFixed(1)} / 100 · 探索性进度</span>
          </div>
          {result.execution && result.naturalInitiation && result.freshness && (
            <div className="habit-measures">
              <p><small>实际完成</small><strong>{result.execution.completed} 次 / {result.execution.eligible} 次已记录机会</strong>
                {result.execution.lastLocalDate && <small>最近发生日：{result.execution.lastLocalDate}</small>}</p>
              <p><small>自然启动证据</small><strong>本人自评 {result.naturalInitiation.directRatingDays} 天 · 对话估计 {result.naturalInitiation.inferredDays} 天</strong></p>
              <p><small>启动证据新鲜度</small><strong>{{ unknown: "尚无足够日期证据", historical: "历史证据 · 待近期反馈", recent: "近期有证据" }[result.freshness.status]}</strong>
                {result.freshness.lastObservedAt && <small>依据发生时间，保存或补录不表示今天进步</small>}</p>
            </div>
          )}
          {result.initiationCheck && readState === "ready" && <details className="ability-card-detail">
            <summary>核对自然启动预测</summary>
            <ForecastReview check={result.initiationCheck} habit />
          </details>}
          {(result.inferredDays ?? 0) > 0 && (
            <>
              <p className="progress-caveat">
                本人自评 {result.directRatingDays ?? 0} 天 · 对话估计 {result.inferredDays} 天。
                估计依据实际反馈，保留推断的不确定性，不代表已经证实养成。
              </p>
            </>
          )}
          {result.dynamics ? (
            <>
              {(result.inferredDays ?? 0) === 0 && <p className="progress-caveat">
                本人评分的多维观察：{lifecycleLabels[result.dynamics.lifecycle] ?? "等待证据"} ·
                  {trendLabels[result.dynamics.initiation.trend] ?? "待观察"} · 证据
                  {evidenceLabels[result.dynamics.evidenceLevel] ?? "不足"}
              </p>}
              <div className="habit-measures">
                <p>
                  <small>本人启动感受</small>
                  <strong>
                    {result.dynamics.display?.initiation ??
                      (result.dynamics.initiation.level === null
                        ? "待记录"
                        : (levelLabels[result.dynamics.initiation.level] ?? "已记录"))}
                  </strong>
                </p>
                <p>
                  <small>本人执行感受</small>
                  <strong>
                    {result.dynamics.display?.execution ??
                      (result.dynamics.execution.level === null
                        ? "待记录"
                        : (levelLabels[result.dynamics.execution.level] ?? "已记录"))}
                  </strong>
                </p>
                <p>
                  <small>执行稳定性</small>
                  <strong>
                    {result.dynamics.stability.rate === null
                      ? "待记录"
                      : `${Math.round(result.dynamics.stability.rate * 100)}% · ${result.dynamics.stability.completed}/${result.dynamics.stability.eligible}`}
                  </strong>
                </p>
                <p>
                  <small>情境稳定性</small>
                  <strong>
                    {result.dynamics.context.stability === "unknown"
                      ? "证据不足"
                      : (result.dynamics.context.dominantTag?.split(":").map((part, index) =>
                          index === 0 ? ({ morning: "上午", afternoon: "下午", evening: "晚上", noon: "中午", day: "当天" }[part] ?? part)
                            : `第${part}次`).join(" · ") ?? "已记录")}
                  </strong>
                </p>
              </div>
              <p className="progress-caveat">{result.dynamics.note}</p>
              {result.dynamics.initiation.stale && (
                <p className="review-prompt">启动感受证据已过时；缺少新记录不会自动扣分。</p>
              )}
              {(result.inferredDays ?? 0) === 0 && <details>
                <summary>综合进度估计</summary>
                <p>
                  {result.progress.toFixed(1)} / 100 · {stages[result.stage] ?? result.stage}
                </p>
                <div
                  className="growth-track"
                  role="progressbar"
                  aria-label="习惯综合进度估计"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={result.progress}
                >
                  <div className="growth-fill" style={{ width: result.progress + "%" }} />
                </div>
              </details>}
            </>
          ) : (
            <>
              <div
                className="growth-track"
                role="progressbar"
                aria-label="习惯养成进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={result.progress}
              >
                <div className="growth-fill" style={{ width: result.progress + "%" }} />
              </div>
            </>
          )}
          {result.research?.dual?.adoptionAllowed === false && (
            <details className="progress-caveat">
              <summary>启动与执行研究</summary>
              <p>启动与执行分别估计；缺少证据的一维保持空缺。研究结果不会直接替换当前参数。</p>
              <p>
                启动：{result.research.dual.dimensions.initiation?.status === "OK" ? "已估计" : "证据不足"}
                · {result.research.dual.dimensions.initiation?.evidenceDays ?? 0} 个证据日
              </p>
              <p>
                执行：{result.research.dual.dimensions.execution?.status === "OK" ? "已估计" : "证据不足"}
                · {result.research.dual.dimensions.execution?.evidenceDays ?? 0} 个证据日
              </p>
            </details>
          )}
          {result.recentExecution?.inconsistent && (
            <p className="review-prompt">
              近期多次有机会但未执行，当前分数低于稳定区间。可以先调整触发情境或把行动缩小。
            </p>
          )}
          {result.chatAutomaticity && (
            <p className="progress-caveat">
              聊天启动感受{" "}
              {result.chatAutomaticity.medianLow === result.chatAutomaticity.medianHigh
                ? result.chatAutomaticity.medianLow
                : `${result.chatAutomaticity.medianLow}–${result.chatAutomaticity.medianHigh}`}{" "}
              / 4。 来自 {result.chatAutomaticity.days} 个实际执行日的
              {result.chatAutomaticity.stale ? "历史证据" : " AI 暂定观察"}。
            </p>
          )}
          {result.aiAnnotationCount > 0 && (
            <p className="progress-caveat">
              历史记录有 {result.aiAnnotationCount} 条 AI 解读；只有来源和实际执行可核对的对话反馈参与估计。
            </p>
          )}
          {result.evidenceStale && (
            <p className="review-prompt">
              过去的感受证据已超过 45
              天。这是上次有证据支持的进度，并非当前状态的可靠判断；缺少记录不会自动扣分。
            </p>
          )}
          {result.reviewDue && (
            <p className="review-prompt">
              {result.reviewReason === "recent_difficulty"
                ? "最近开始行动似乎更费力了，做一次简短复查吧。"
                : result.reviewReason === "recent_misses"
                  ? "请复查这段时间的触发情境和行动难度。"
                  : "复查一下，现在开始行动时有多自然？"}
            </p>
          )}
          {result.nextReviewAt && (
            <small>
              预计下次应用内复查：{new Date(result.nextReviewAt).toLocaleDateString("zh-CN")}
            </small>
          )}
          <button type="button" className="text-button" disabled={busy} onClick={toggleReview}>
            {result.reviewEnabled ? "关闭应用内复查" : "开启应用内复查"}
          </button>
        </>
      ) : (
        readState === "loading" && <p role="status">正在计算进度…</p>
      )}
      {result && <HabitModelFitPanel habitId={habitId} onApplied={load} />}
      <HabitTrainingPanel habitId={habitId} revision={revision} onChanged={onEvidenceChanged} />
      <div className="growth-form">
        <strong>这一次开始行动时的感受（选填）</strong>
        {!linkedEventId && (
          <label>
            <input
              type="checkbox"
              checked={observedNow}
              onChange={(event) => setObservedNow(event.target.checked)}
            />
            这是我此刻的感受（勾选后记入今天的变化）
          </label>
        )}
        <div className="feeling-options" role="group" aria-label="开始行动的自然程度">
          {options.map(([value, label]) => (
            <button
              type="button"
              key={value}
              className={value === level ? "selected" : ""}
              aria-pressed={level === value}
              onClick={() => setLevel(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <strong>这次执行过程中需要多少刻意思考（选填）</strong>
        <div className="feeling-options" role="group" aria-label="执行过程的自然程度">
          {options.map(([value, label]) => (
            <button
              type="button"
              key={value}
              className={value === executionLevel ? "selected" : ""}
              aria-pressed={value === executionLevel}
              onClick={() => setExecutionLevel(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <label htmlFor="growth-note">补充一句你的真实感受</label>
        <textarea
          id="growth-note"
          maxLength={600}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="例如：看到电脑就自然打开笔记了，不需要纠结。"
        />
        <label className="ai-opt-in">
          <input
            type="checkbox"
            checked={consent}
            disabled={!note.trim()}
            onChange={(e) => setConsent(e.target.checked)}
          />
          <span>同意将本条文字发送给配置的 AI 服务商做分析。默认不发送。</span>
        </label>
        <button
          type="button"
          className="save-feeling"
          disabled={busy || (!note.trim() && !level && !executionLevel)}
          onClick={save}
        >
          {busy ? "保存中…" : "保存本次感受"}
        </button>
        <p role="status" aria-live="polite">
          {message}
        </p>
      </div>
      <div className="growth-history">
        <h3>最近的感受记录</h3>
        <p>记录时间按当前设备时区显示；发生时间保留已明确的精度。</p>
        {history.length === 0 ? (
          <p>{readState === "failed" ? "感受记录暂时无法核对。" : readState === "loading" ? "正在读取感受记录…" : "暂无记录，不填写也可以继续打卡。"}</p>
        ) : (
          history.map((entry) => (
            <div key={entry.id} className="growth-history-row">
              <small>
                记录时间：<time dateTime={entry.createdAt}>{formatHabitTimestamp(entry.createdAt) ?? "未知"}</time>
              </small>
              <p className="muted">发生时间：{reflectionOccurrenceTime(entry) ?? "未明确"}</p>
              <small>
                {entry.initiationLevel !== null
                  ? "自评 " + (options[entry.initiationLevel]?.[1] ?? "已记录") + " · "
                  : ""}
                {entry.aiConsent ? (reflectionAiLabels[entry.aiStatus] ?? "AI 分析待确认") : "未授权 AI"}
              </small>
              {entry.note && <p>{entry.note}</p>}
              {entry.eventId && entry.initiationLevel === null && (
                <details>
                  <summary>补记当时的启动感受</summary>
                  {entry.aiLevel !== null && entry.aiQuote && (
                    <p>
                      AI 建议「{options[entry.aiLevel]?.[1]}」，依据「{entry.aiQuote}
                      」。请选择你自己的真实感受。
                    </p>
                  )}
                  <div className="feeling-options" role="group" aria-label="选择并保存本人启动感受">
                    {options.map(([value, label]) => (
                      <button
                        type="button"
                        key={value}
                        disabled={busy}
                        onClick={() => addSelfRating(entry.id, Number(value))}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </details>
              )}
              {entry.aiQuote && (!entry.eventId || entry.initiationLevel !== null) && (
                <details>
                  <summary>查看 AI 暂定解读</summary>
                  <small>{entry.aiQuote}</small>
                </details>
              )}
              <div className="habit-actions">
                {entry.aiConsent && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => modifyReflection(entry, "revoke")}
                  >
                    撤回 AI 授权
                  </button>
                )}
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => modifyReflection(entry, "delete")}
                >
                  删除这条感受
                </button>
              </div>
            </div>
          ))
        )}
        <p className="progress-caveat">
          撤回未来处理不代表已经传送给第三方的文字可以被收回。正在处理中的请求无法保证取消。
        </p>
      </div>
    </section>
  );
}
