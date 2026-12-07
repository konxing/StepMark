"use client";
import { useEffect, useState } from "react";
type AbilityEvidence = {
  abilityCode: string;
  title: string;
  level: number | null;
  trend: string;
  status: string;
  evidenceCount: number;
  provisionalCount: number;
  assistedCount: number;
  independentTaskCount: number;
  dominantRubricVersion: string | null;
  comparison: { subdimension: string; difficulty: string; assistance: string } | null;
  stale: boolean;
  calibrated: false;
  note: string;
};
type ResearchAbility = {
  abilityCode: string;
  title: string;
  independentTaskCount: number;
  evidenceCount: number;
  scale: {
    scaleVersion: string;
    calibrationStatus: string;
    interval95: [number, number] | null;
  };
  researchEstimate: { theta: number | null; calibrationStatus: string };
};
type ResearchProjection = {
  status: "pending" | "insufficient" | "ready" | "failed";
  lastError?: string;
  output?: { abilities: ResearchAbility[] };
};
type VolatilityResearchProjection = {
  abilityCode: string;
  status: "pending" | "insufficient" | "ready" | "failed";
  reasonCodes?: string[];
  lastError?: string;
  output?: {
    lockedParameters?: { q?: number };
    distinctDays?: number;
    improvement?: [number, number] | null;
  };
};
type ContextResearch = {
  abilityCode: string;
  research: {
    jobId: string | null;
    status: string;
    reasonCodes: string[];
    longTerm: { theta: number; calibrationVersion: string; scaleVersion: string; modified: false } | null;
    context: { effectiveModel: "context" | "baseline"; causalClaim: false } | null;
    forecast: { targetFromMs: number } | null;
    score: { status: string; metrics: { targetsScored?: number } | null } | null;
  };
};
type Evidence = {
  evidenceGrade: "E0";
  evidenceGradeLabel: string;
  verifiedCompletedItems: number;
  observations: { status: string; itemsCorrect: number | null; totalItems: number }[];
  ability: { status: "not_estimated"; theta: null; populationPercentile: null };
  change: { status: "insufficient_evidence"; message: string };
  abilities?: AbilityEvidence[];
  abilityModelVersion?: string;
  research?: ResearchProjection;
  volatilityResearch?: VolatilityResearchProjection[];
  contextResearch?: ContextResearch[];
};
const trendLabels: Record<string, string> = {
  improving: "改善",
  stable: "维持",
  declining: "下降",
  unknown: "待观察"
};
const statusLabels: Record<string, string> = {
  insufficient_evidence: "证据不足",
  limited_evidence: "有限证据",
  behavior_evidence: "行为证据",
  observed_decline: "已观察到下降"
};
const abilityLabels: Record<string, string> = {
  thinking: "思考",
  expression: "表达",
  observation: "观察",
  prediction: "预测"
};
/** A compact, user-scoped evidence summary. No answer keys or item content. */
export default function MeasurementEvidencePanel() {
  const [data, setData] = useState<Evidence | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener("stepmark-work-evidence-changed", refresh);
    return () => window.removeEventListener("stepmark-work-evidence-changed", refresh);
  }, []);
  useEffect(() => {
    let active = true;
    void fetch("/api/v1/measurement-evidence", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("measurement-evidence");
        return response.json() as Promise<Evidence>;
      })
      .then((value) => {
        if (active) {
          setData(value);
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) {
          setData(null);
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [revision]);
  return (
    <section className="dashboard-panel" aria-label="个人能力测量证据">
      <h2>能力测量与证据</h2>
      {data ? (
        <>
          <p>
            <strong>
              {data.evidenceGrade} · {data.evidenceGradeLabel}
            </strong>
          </p>
          <p>
            可核验的已完成客观题：{data.verifiedCompletedItems} 道。
            目前没有经过独立校准的能力分数或人口百分位。
          </p>
          <p>
            真实能力变化：<strong>证据不足，暂不能判断</strong>。
          </p>
          <p className="progress-caveat">{data.change.message}</p>
          {data.abilities && (
            <div className="ability-evidence-grid">
              {data.abilities.map((item) => (
                <article key={item.abilityCode} className="ability-evidence-card">
                  <h3>{item.title}</h3>
                  <p>
                    <strong>
                      {item.level === null ? "未形成有日期的行为等级" : `最近可比表现中位数 ${item.level}`}
                    </strong>
                  </p>
                  <p>
                    {statusLabels[item.status] ?? item.status} ·{" "}
                    {item.stale ? "历史表现" : (trendLabels[item.trend] ?? item.trend)}
                  </p>
                  <small>
                    {item.independentTaskCount} 个独立任务 · {item.evidenceCount} 条可比证据
                  </small>
                  {item.comparison && (
                    <small>
                      {item.comparison.subdimension} ·
                      {{ easy: "较易", moderate: "中等", hard: "较难" }[
                        item.comparison.difficulty
                      ] ?? item.comparison.difficulty}
                      难度 ·
                      {item.comparison.assistance === "independent"
                        ? "独立完成"
                        : "本人贡献已确认的工具辅助任务"}
                    </small>
                  )}
                  {(item.provisionalCount > 0 || item.assistedCount > 0) && (
                    <small>
                      另有 {item.provisionalCount} 条暂定证据、{item.assistedCount} 条
                      AI/委托贡献，未混入独立等级。
                    </small>
                  )}
                  {item.stale && <small>历史证据已过时，不等于当前能力下降。</small>}
                </article>
              ))}
            </div>
          )}
          {data.research && (
            <details className="ability-research-detail">
              <summary>研究估计</summary>
              {data.research.status === "ready" && data.research.output ? (
                <div className="ability-evidence-grid">
                  {data.research.output.abilities.map((item) => (
                    <article key={item.abilityCode} className="ability-evidence-card">
                      <h4>{item.title}</h4>
                      <p>
                        尺度 {item.scale.scaleVersion} · {item.scale.calibrationStatus === "uncalibrated"
                          ? "未校准，仅作行为顺序尺度研究描述"
                          : `校准状态 ${item.scale.calibrationStatus}`}
                      </p>
                      <p>
                        95% 区间：{item.scale.interval95
                          ? `[${item.scale.interval95[0]}, ${item.scale.interval95[1]}]`
                          : "证据不足，无法形成区间"}
                      </p>
                      <small>
                        {item.independentTaskCount} 个有效独立任务 · {item.evidenceCount} 条有效证据
                      </small>
                      {item.researchEstimate.theta === null && (
                        <small>不提供潜在能力 theta 或人口百分位。</small>
                      )}
                    </article>
                  ))}
                </div>
              ) : data.research.status === "failed" ? (
                <p>研究计算失败；保留正式行为证据，不显示研究估计。</p>
              ) : data.research.status === "insufficient" ? (
                <p>研究证据不足；缺失能力保持缺失，不按 0 级处理。</p>
              ) : (
                <p>研究估计等待后台计算，正式行为等级不受影响。</p>
              )}
            </details>
          )}
          {data.volatilityResearch && (
            <details className="ability-research-detail">
              <summary>能力波动研究</summary>
              <p className="progress-caveat">波动参数只描述既有证据序列，不是能力分数，也不改变正式评分。</p>
              <div className="ability-evidence-grid">
                {data.volatilityResearch.map((item) => (
                  <article key={item.abilityCode} className="ability-evidence-card">
                    <h4>{abilityLabels[item.abilityCode] ?? item.abilityCode}</h4>
                    {item.status === "ready" && item.output ? (
                      <>
                        <p>有效证据日：{item.output.distinctDays ?? 0}；研究波动率 q：{item.output.lockedParameters?.q ?? "未形成"}</p>
                        <small>
                          相对基线损失改善区间：{item.output.improvement
                            ? `[${item.output.improvement[0]}, ${item.output.improvement[1]}]`
                            : "证据不足"}
                        </small>
                      </>
                    ) : item.status === "failed" ? (
                      <p>研究过程失败：{item.lastError ?? "RESEARCH_FAILED"}</p>
                    ) : item.status === "insufficient" ? (
                      <p>研究证据不足：{item.reasonCodes?.join("、") ?? "NO_EVIDENCE"}</p>
                    ) : (
                      <p>等待后台研究计算。</p>
                    )}
                  </article>
                ))}
              </div>
            </details>
          )}
          {data.contextResearch && (
            <details className="ability-research-detail">
              <summary>长期能力与短期情境研究</summary>
              <p className="progress-caveat">长期校准保持固定，短期情境只描述关联；不修改正式能力分，也不作因果或诊断结论。</p>
              {data.contextResearch.every((item) => item.research.status === "UNAVAILABLE") ? (
                <p>这四项能力都没有能力校准或有效任务版本，因此不提供长期 theta 或短期情境预测。</p>
              ) : (
                <div className="ability-evidence-grid">
                  {data.contextResearch.map(({ abilityCode, research }) => (
                    <article key={abilityCode} className="ability-evidence-card">
                      <h4>{abilityLabels[abilityCode] ?? abilityCode}</h4>
                      {research.longTerm ? (
                        <p>长期校准：研究 theta {research.longTerm.theta.toFixed(3)} · {research.longTerm.scaleVersion} · 未被情境修改</p>
                      ) : (
                        <p>长期校准不可用：{research.reasonCodes.join("、") || "缺少已批准校准"}</p>
                      )}
                      {research.context ? (
                        <p>短期情境：{research.context.effectiveModel === "context" ? "有情境关联结果" : "仅使用长期基线"}</p>
                      ) : (
                        <p>短期情境：{research.jobId ? "等待或未能形成冻结预测" : "尚无短期预测"}</p>
                      )}
                      {research.score && <small>独立结算：{research.score.status} · {research.score.metrics?.targetsScored ?? 0} 个目标</small>}
                      {["STALE", "FAILED", "CANCELLED"].includes(research.status) && (
                        <small>结果当前不可用：{research.reasonCodes.join("、") || research.status}</small>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </details>
          )}
          <p>
            <a href="/assess">查看历史答题证据与解释</a>
          </p>
        </>
      ) : failed ? (
        <p>测量证据暂时不可用，请稍后重新查看。</p>
      ) : (
        <p>正在获取可核验的测量证据…</p>
      )}
    </section>
  );
}
