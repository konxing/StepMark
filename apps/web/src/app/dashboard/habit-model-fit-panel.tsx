"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

type FitResult = {
  source: "ai" | "math";
  aiStatus: "proposed" | "no_change" | "unavailable" | "insufficient_evidence";
  decision: "ADOPT" | "REJECT" | "INCONCLUSIVE";
  reason: string;
  scoredDays: number;
  applied: boolean;
  changedKeys: string[];
};
type FusionResearchProjection = {
  modelCode: "stacking-time-v1";
  status: string;
  adoptionAllowed: false;
  futureTargets: number | null;
  improvementOverIncumbent: number | null;
  improvementInterval95: [number, number] | null;
  reasonCodes: string[];
};
type FitJob = {
  id: string;
  status: "PENDING" | "CLAIMED" | "DONE" | "FAILED" | "SKIPPED" | "CANCELLED";
  attempts: number;
  notBefore: string | null;
  lastError: string | null;
  result: unknown;
};
type Consent = { granted: boolean; grantedAt: string | null; revokedAt: string | null };

const aiLabels: Record<FitResult["aiStatus"], string> = {
  proposed: "AI 已提出候选参数。",
  no_change: "AI 未建议调整参数。",
  unavailable: "AI 暂不可用，已交由数学模型拟合。",
  insufficient_evidence: "训练证据不足，暂时无法验证参数调整。"
};
const decisionLabels: Record<FitResult["decision"], string> = {
  ADOPT: "候选参数通过了验证。",
  REJECT: "验证未支持更换参数。",
  INCONCLUSIVE: "目前还无法判断候选参数是否更合适。"
};
const jobLabels: Partial<Record<FitJob["status"], string>> = {
  PENDING: "已加入后台队列，等待可用计算时段。",
  CLAIMED: "后台正在拟合，可离开此页面。",
  FAILED: "本次拟合失败，可稍后重试。",
  SKIPPED: "本次拟合因队列限制未执行。",
  CANCELLED: "拟合已取消。"
};
const reasonLabels: Record<string, string> = {
  no_unused_holdout: "还需要新的记录作为独立验证数据。",
  no_material_parameter_change: "候选参数与在用参数接近，暂时无需调整。",
  missing_later_holdout_for_fitted_transition: "后续记录还缺少能验证这类变化的数据。",
  insufficient_or_unidentifiable_evidence: "现有记录还无法区分候选参数的影响。",
  insufficient_evidence_or_unstable_parameters: "目前的数据量或参数稳定性不足以支持调整。",
  improvement_interval_not_supported: "预测误差的改善还不够稳定。",
  missing_baseline: "暂缺用于比较的基线。",
  invalid_validation_metrics: "暂未得到可比较的验证指标。"
};
const rateLabels: Record<string, string> = {
  alpha: "强化率（α）",
  beta: "衰退率（β）",
  rho: "恢复率（ρ）"
};
const TERMINAL = new Set<FitJob["status"]>(["DONE", "FAILED", "SKIPPED", "CANCELLED"]);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isFitResult(value: unknown): value is FitResult {
  const result = record(value);
  return result !== null &&
    (result.source === "ai" || result.source === "math") &&
    typeof result.aiStatus === "string" &&
    typeof result.decision === "string" &&
    typeof result.reason === "string" &&
    typeof result.scoredDays === "number" &&
    typeof result.applied === "boolean" &&
    Array.isArray(result.changedKeys);
}

export function fusionResearchFromJobResult(value: unknown): FusionResearchProjection | null {
  const batch = record(value);
  if (
    batch?.kind !== "native_research_batch" ||
    batch.modelCode !== "stacking-time-v1" ||
    batch.adoptionAllowed !== false ||
    !Array.isArray(batch.executions)
  ) return null;
  const executions = batch.executions.map(record);
  const selected = executions.find((entry) => entry?.purpose === "select");
  const scored = executions.find((entry) => entry?.purpose === "score");
  const nativeResult = record(scored?.result ?? selected?.result);
  const reasonCodes = nativeResult?.reasonCodes;
  if (
    !selected ||
    typeof nativeResult?.status !== "string" ||
    !Array.isArray(reasonCodes) ||
    reasonCodes.some((code) => typeof code !== "string")
  ) return null;
  if (!scored) {
    if (nativeResult.status === "OK") return null;
    return {
      modelCode: "stacking-time-v1",
      status: nativeResult.status,
      adoptionAllowed: false,
      futureTargets: null,
      improvementOverIncumbent: null,
      improvementInterval95: null,
      reasonCodes
    };
  }
  const output = record(nativeResult.output);
  const improvement = output?.improvementOverIncumbent;
  const interval = output?.improvementInterval95;
  if (
    typeof output?.futureTargets !== "number" ||
    (improvement !== null && typeof improvement !== "number") ||
    !Array.isArray(interval) && interval !== null
  ) return null;
  const validInterval = Array.isArray(interval) && interval.length === 2 &&
    interval.every((entry) => typeof entry === "number" && Number.isFinite(entry));
  return {
    modelCode: "stacking-time-v1",
    status: nativeResult.status,
    adoptionAllowed: false,
    futureTargets: output.futureTargets,
    improvementOverIncumbent: improvement,
    improvementInterval95: validInterval ? interval as [number, number] : null,
    reasonCodes
  };
}

function validationReason(reason: string): string | undefined {
  if (reason.startsWith("not_better_than_")) return "在后续记录上的预测没有优于对照模型。";
  if (reason.startsWith("beats_") && reason.endsWith("_with_supported_holdout_improvement")) {
    return "在用于验证的后续记录上，候选参数的预测更准确。";
  }
  return Object.hasOwn(reasonLabels, reason) ? reasonLabels[reason] : undefined;
}

export default function HabitModelFitPanel({
  habitId,
  onApplied
}: {
  habitId: string;
  onApplied: () => Promise<void>;
}) {
  const descriptionId = useId();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState<Consent | null>(null);
  const [job, setJob] = useState<FitJob | null>(null);
  const [researchJobs, setResearchJobs] = useState<{ fusion?: FitJob | null } | null>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      fetch("/api/v1/quant/model-ai-consent", { cache: "no-store" }),
      fetch(`/api/v1/quant/habits/${encodeURIComponent(habitId)}/fit`, { cache: "no-store" })
    ])
      .then(async ([consentResponse, jobResponse]) => {
        if (cancelled) return;
        if (consentResponse.ok) setConsent((await consentResponse.json()) as Consent);
        if (jobResponse.ok) {
          const body = (await jobResponse.json()) as {
            job: FitJob | null;
            researchJobs?: { fusion?: FitJob | null };
          };
          setJob(body.job);
          setResearchJobs(body.researchJobs ?? null);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [habitId]);

  const refreshJob = useCallback(async () => {
    const response = await fetch(`/api/v1/quant/habits/${encodeURIComponent(habitId)}/fit`, {
      cache: "no-store"
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      job: FitJob | null;
      researchJobs?: { fusion?: FitJob | null };
    };
    setJob(body.job);
    setResearchJobs(body.researchJobs ?? null);
    return body.job;
  }, [habitId]);

  async function fit() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(`/api/v1/quant/habits/${encodeURIComponent(habitId)}/fit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      if (response.status === 429) {
        setNotice("试算请求过于频繁，请稍后重试。");
        return;
      }
      if (!response.ok) throw new Error("HABIT_FIT_FAILED");
      setNotice("已加入后台队列。");
      // Bounded polling; status reads never call the AI or run the fit.
      for (let attempt = 0; attempt < 40; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const current = await refreshJob();
        if (current && TERMINAL.has(current.status)) {
          if (current.status === "DONE" && isFitResult(current.result) && current.result.applied) {
            await onApplied().catch(() => setNotice("参数已应用，进度暂时无法刷新。"));
          }
          return;
        }
      }
      setNotice("仍在后台计算，稍后回到此页可查看结果。");
    } catch {
      setNotice("暂时无法加入拟合队列，请稍后重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function toggleConsent() {
    if (!consent) return;
    setBusy(true);
    try {
      const response = await fetch("/api/v1/quant/model-ai-consent", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ granted: !consent.granted })
      });
      if (!response.ok) throw new Error("CONSENT_FAILED");
      setConsent((await response.json()) as Consent);
    } catch {
      setNotice("暂时无法更新授权，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  const storedResult = job?.status === "DONE" ? job.result : null;
  const result = isFitResult(storedResult) ? storedResult : null;
  const fusionJob = researchJobs?.fusion;
  const fusion = fusionResearchFromJobResult(fusionJob?.status === "DONE" ? fusionJob.result : null);
  const reason = result && validationReason(result.reason) ? validationReason(result.reason) : null;
  return (
    <details className="habit-training">
      <summary>可选：在后台试算个性化习惯参数</summary>
      <p id={descriptionId} className="progress-caveat">
        试算会加入后台队列，由独立的限量任务完成，期间可以继续聊天、打卡和记录感受。
        候选参数通过独立验证后才会应用。
      </p>
      <label className="progress-caveat">
        <input
          type="checkbox"
          checked={consent?.granted ?? false}
          disabled={busy || consent === null}
          onChange={() => void toggleConsent()}
        />
        允许后台在拟合时向配置的第三方 AI 服务商发送汇总训练指标（不含原始引文、账号或习惯标识），
        并持续提出参数候选。关闭即撤回授权，尚未提交的结果不会再应用。
      </label>
      <button
        type="button"
        className="text-button"
        aria-describedby={descriptionId}
        disabled={busy}
        onClick={() => void fit()}
      >
        {busy ? "正在加入队列…" : "在后台试算"}
      </button>
      <div role="status">
        {job && (
          <p>
            {job.status === "DONE"
              ? "后台拟合已完成。"
              : (jobLabels[job.status] ?? "等待后台处理。")}
            {job.lastError && job.status !== "DONE" ? `（${job.lastError}）` : ""}
          </p>
        )}
        {result && (
          <>
            <p>
              {aiLabels[result.aiStatus]}
              {result.source === "math" ? " 本次使用数学拟合结果。" : ""}
            </p>
            <p>
              {decisionLabels[result.decision]}
              {reason && ` ${reason}`}
            </p>
            <p>用于验证的记录：{result.scoredDays} 天。</p>
            <p>{result.applied ? "已更新影子模型参数。" : "当前模型参数保持原样。"}</p>
            {result.applied && result.changedKeys.length > 0 && (
              <p>
                更新的参数：
                {result.changedKeys
                  .map((key) => (Object.hasOwn(rateLabels, key) ? rateLabels[key] : key))
                  .join("、")}
                。
              </p>
            )}
          </>
        )}
        {fusionJob?.status === "FAILED" && (
          <div className="progress-caveat" aria-label="模型融合研究">
            <p>
              融合研究处理失败，可稍后重试。
              {fusionJob.lastError ? `（${fusionJob.lastError}）` : ""}
            </p>
          </div>
        )}
        {fusion && (
          <div className="progress-caveat" aria-label="模型融合研究">
            <p>融合结果仅作研究对照，不会自动晋级或替换正式模型。</p>
            {fusion.status === "INSUFFICIENT" && <p>融合研究证据不足，暂无法比较。</p>}
            {fusion.status !== "OK" && fusion.status !== "INSUFFICIENT" && (
              <p>融合研究未完成（{fusion.status}）。</p>
            )}
            {fusion.futureTargets !== null && (
              <>
                <p>样本外目标：{fusion.futureTargets} 个。</p>
                <p>
                  相对在用模型的对数损失改善：
                  {fusion.improvementOverIncumbent === null
                    ? "暂不可比较"
                    : fusion.improvementOverIncumbent.toFixed(4)}
                  {fusion.improvementInterval95
                    ? `（95% 区间 ${fusion.improvementInterval95[0].toFixed(4)} 至 ${fusion.improvementInterval95[1].toFixed(4)}）`
                    : ""}
                </p>
              </>
            )}
            {fusion.reasonCodes.length > 0 && <p>原因代码：{fusion.reasonCodes.join("、")}</p>}
          </div>
        )}
        {notice && <p>{notice}</p>}
      </div>
    </details>
  );
}
