"use client";

import { useId, useRef, useState } from "react";

type FitResult = {
  source: "ai" | "math";
  aiStatus: "proposed" | "no_change" | "unavailable" | "insufficient_evidence";
  decision: "ADOPT" | "REJECT" | "INCONCLUSIVE";
  reason: string;
  scoredDays: number;
  applied: boolean;
  changedKeys: string[];
};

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
  const [result, setResult] = useState<FitResult | null>(null);
  const [notice, setNotice] = useState("");

  async function fit() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setResult(null);
    setNotice("");
    try {
      const response = await fetch(`/api/v1/quant/habits/${encodeURIComponent(habitId)}/fit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentToAI: true })
      });
      if (response.status === 429) {
        setNotice("试算请求过于频繁，请稍后重试。");
        return;
      }
      if (response.status === 409) {
        setNotice("记录或参数刚有更新，请稍后重新试算。");
        return;
      }
      if (!response.ok) throw new Error("HABIT_FIT_FAILED");
      const data = (await response.json()) as FitResult;
      setResult(data);
      if (data.applied) {
        await onApplied().catch(() => setNotice("参数已应用，进度暂时无法刷新。"));
      }
    } catch {
      setNotice("暂时无法确认试算结果，请稍后重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const reason = result && validationReason(result.reason);
  return (
    <details className="habit-training">
      <summary>可选：试算个性化习惯参数</summary>
      <p id={descriptionId} className="progress-caveat">
        点击同意后，系统只会向配置的第三方 AI
        服务商发送汇总的训练次数和状态转变、当前参数率及训练指标。
        汇总不含原始引文、账号标识或习惯标识。
      </p>
      <p className="progress-caveat">
        试算在影子模型中单独进行，日常打卡、感受记录和聊天可以照常使用。候选参数通过验证后才可应用。
      </p>
      <button
        type="button"
        className="text-button"
        aria-describedby={descriptionId}
        disabled={busy}
        onClick={() => void fit()}
      >
        {busy ? "正在试算…" : "同意并开始拟合"}
      </button>
      <div role="status">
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
        {notice && <p>{notice}</p>}
      </div>
    </details>
  );
}
