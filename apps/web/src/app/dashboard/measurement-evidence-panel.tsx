"use client";
import { abilityStatusLabel, formatAbilityScore } from "./ability-summary";
import type { AbilityScoreSummary } from "@stepmark/contracts";
import type { AbilityReadStatus, MeasurementEvidence } from "./use-ability-evidence";
import { abilityDisplayNames } from "./ability-labels";
import { ForecastReview } from "./forecast-check";

const changeLabels: Record<NonNullable<AbilityScoreSummary["lastChangeReason"]>, string> = {
  new_performance: "补充了新的表现依据",
  practice_prediction: "记录了与能力范围相关的练习",
  source_correction: "源材料更正后重新估计",
  model_revision: "模型版本更新后重新估计",
  scope_change: "切换了可比范围"
};
const assistanceLabels: Record<string, string> = {
  independent: "独立完成",
  tool_assisted: "工具辅助，本人贡献有明确依据",
  ai_assisted: "AI 辅助，本人贡献有明确依据"
};
const abilityLabels: Record<string, string> = {
  thinking: "思考",
  expression: "表达",
  observation: "观察",
  prediction: "预测"
};

function AbilityDetails({ item, onViewHabit, comparisonKey, onCompare }: {
  item: AbilityScoreSummary;
  onViewHabit: (id: string) => void;
  comparisonKey: string | null;
  onCompare: (key: string | null) => void;
}) {
  const track = item.overallScore === null ? item.displayedTrack : null;
  const pendingPractice = item.overallScore === null ? track?.pendingPractice : item.pendingPractice;
  const unavailableForecast: string[] = item.abilityCode === "prediction"
    ? item.coverage.missingLabels.filter((label) => label === "预测准确性" || label === "校准程度") : [];
  const awaitingEvidence = item.coverage.missingLabels.filter((label) => !unavailableForecast.includes(label));

  return (
    <article className="ability-evidence-card">
      <h3>{abilityDisplayNames[item.abilityCode]}</h3>
      <p><strong>{track && `专项 · ${track.label} `}<span className="ability-score-value">{formatAbilityScore(item.overallScore ?? track?.score ?? null, 2)}</span></strong></p>
      <small className="ability-current-state">{abilityStatusLabel(item)}</small>
      {item.scoreBasis && <small>{item.scoreBasis.conditions}</small>}
      {item.scoreBasis?.breakdown && <small>{item.scoreBasis.breakdown}</small>}
      {item.delta.comparable && item.delta.value !== null && (
        <div className="ability-weekly-change">
          <strong>{item.weeklyDimensions?.length ? `${item.weeklyDimensions.join("、")} · ` : ""}同类表现 {item.delta.value > 0 ? "+" : ""}{item.delta.value.toFixed(2)} 分</strong>
          <small>近 7 天对比此前 7 天{item.weeklyTaskForms?.length ? `（仅${item.weeklyTaskForms.join("、")}）` : ""}，未计入待验证练习贡献</small>
          {item.weeklyMaterialNote && <p>{item.weeklyMaterialNote}</p>}
        </div>
      )}
      <p className="ability-state-reason">{item.note}</p>
      <p className="ability-next-step"><span>下一步</span>{item.taskCoverageNote ?? (awaitingEvidence.length
        ? `补充${awaitingEvidence.slice(0, 2).join("、")}相关的真实任务和结果。`
        : item.stale ? "补充近期同类任务的实际表现。" : "保留下一次行动、反馈与调整的具体材料。")}</p>
      <details className="ability-card-detail"><summary>范围与证据数量</summary>
      <small>已覆盖 {item.coverage.observed}/{item.coverage.required} 项</small>
      {track && <small>综合分尚在形成</small>}
      {item.scope && <small>范围 {item.scope.label}</small>}
      {item.scope?.assessmentLabel && <small>{item.scope.assessmentLabel}</small>}
      {item.coverage.labels.length > 0 && <small>已覆盖 {item.coverage.labels.join("、")}</small>}
      {awaitingEvidence.length > 0 && <small>待覆盖 {awaitingEvidence.join("、")}</small>}
      {unavailableForecast.length > 0 && <small>{unavailableForecast.join("、")}暂未评分，尚无可核验的事前预测和独立结算来源。</small>}
      {!item.scoreBasis && <small>{item.independentTaskCount} 次任务作答 · {item.observedDayCount} 个表现日</small>}
      {item.lastPerformanceAt && <small>最近表现 {item.lastPerformanceAt.slice(0, 10)}</small>}
      {!item.scoreBasis && pendingPractice != null && pendingPractice > 0 && <small>待表现验证的习惯贡献 {pendingPractice.toFixed(2)} 分</small>}
      {item.lastChangeReason && <small>最近变化 {changeLabels[item.lastChangeReason]}</small>}
      </details>
      {item.tracks.length > 0 && (
        <details className="ability-card-detail">
          <summary>查看各项表现和范围</summary>
          <label className="ability-comparison-select">
            查看范围
            <select value={item.tracks.some((track) => track.comparisonKey === comparisonKey) ? comparisonKey ?? "" : ""}
              onChange={(event) => onCompare(event.target.value || null)}>
              <option value="">主要范围</option>
              {item.tracks.map((entry) => (
                <option key={entry.comparisonKey} value={entry.comparisonKey}>{entry.label} · {entry.scope.label} · {entry.scope.assessmentLabel ?? entry.scope.rubricVersion}</option>
              ))}
            </select>
          </label>
          <ul>
            {item.tracks.map((entry) => (
              <li key={entry.comparisonKey}>
                {entry.label} · {formatAbilityScore(entry.score, 2)}
                <small>{entry.scope.label} · {entry.scope.assessmentLabel ?? entry.scope.rubricVersion}</small>
                <small>表现基线 {entry.performanceBase.toFixed(2)} · 待验证练习贡献 {entry.pendingPractice.toFixed(2)}</small>
              </li>
            ))}
          </ul>
        </details>
      )}
      {item.evidence.length > 0 && (
        <details className="ability-card-detail">
          <summary>表现依据与原始量规</summary>
          <ul>
            {item.evidence.map((entry) => (
              <li key={entry.id}>
                {entry.label} · {entry.observedOn.slice(0, 10)}
                <small>{entry.rubric} · 原始量规 {entry.level} / 4{entry.assistance && assistanceLabels[entry.assistance] ? ` · ${assistanceLabels[entry.assistance]}` : ""}</small>
                {entry.comparisonKey && <small>{item.tracks.find((track) => track.comparisonKey === entry.comparisonKey)?.scope.label}</small>}
                {entry.excerpt && <p>{entry.excerpt}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {item.relatedHabits.length > 0 && (
        <details className="ability-card-detail">
          <summary>相关习惯</summary>
          <ul>
            {item.relatedHabits.map((habit) => (
              <li key={habit.id}>
                <button type="button" className="text-button" onClick={() => onViewHabit(habit.id)}>{habit.title}</button>
                <small>{habit.reason}{habit.lastPracticeOn && ` · 最近实践 ${habit.lastPracticeOn.slice(0, 10)}`}</small>
              </li>
            ))}
          </ul>
        </details>
      )}
      <details className="ability-card-detail"><summary>方法与版本</summary>
        <small>模型版本 {item.model.version}{item.scope && ` · 量规 ${item.scope.rubricVersion}`}</small>
      </details>
      {item.validation && (
        <details className="ability-card-detail">
          <summary>本人后续表现核验</summary>
          {item.validation.matchedLabel && <small>{item.validation.matchedLabel}</small>}
          <p>{item.validation.targetCount} 个表现日 · {item.validation.practicePairs} 组可比较的练习和后续表现</p>
          {item.validation.online && <ForecastReview check={item.validation.online} />}
          <p>练习对表现的影响 · {item.validation.decision === "insufficient" ? "配对材料仍在积累。"
            : item.validation.decision === "candidate" ? "候选通过了与简单方法的留后比较，仍需独立复核，尚未替换正式公式。"
            : "候选未稳定胜过简单方法与现有模型，保留现有公式。"}</p>
          {item.validation.lastComparableMae != null && item.validation.recentThreeMedianMae != null && item.validation.currentModelMae != null && (
            <small>同批后续表现平均绝对误差（分） · 现有模型 {item.validation.currentModelMae.toFixed(2)}{item.validation.selectedMae != null && ` · 候选练习权重 ${item.validation.selectedMae.toFixed(2)}`}。预测误差不作为能力进步的分数门槛。</small>
          )}
        </details>
      )}
    </article>
  );
}

/** A compact, user-scoped evidence summary. No answer keys or item content. */
export default function MeasurementEvidencePanel({ data, abilities, status, onRetry, onViewHabit, comparisonKey, onCompare }: {
  data: MeasurementEvidence | null;
  abilities: AbilityScoreSummary[] | null;
  status: AbilityReadStatus;
  onRetry: () => void;
  onViewHabit: (id: string) => void;
  comparisonKey: string | null;
  onCompare: (key: string | null) => void;
}) {
  const available = abilities?.filter((item) => item.scale === "0_100") ?? [];
  return (
    <section className="dashboard-panel" aria-label="个人能力测量证据">
      <h2>能力表现</h2>
      <p>从真实任务与日常实践中逐步了解你的能力。证据不足时保留空白。</p>
      <details className="ability-card-detail">
        <summary>评分说明</summary>
        <p>分数是当前任务、量规与辅助条件下的 0–100 表现估计。它尚未经产品准确性校准，不是人口排名；小数用于保留微小变化。</p>
      </details>
      {status === "loading" && (
        <p role="status">{data ? "正在更新测量证据…" : "正在获取可核验的测量证据…"}</p>
      )}
      {status === "failed" && (
        <p role="status">
          {data ? "更新未成功，显示上次读取的测量证据。" : "暂时无法读取测量证据。"}
          <button type="button" className="text-button" onClick={onRetry}>重试</button>
        </p>
      )}
      {available.length > 0 && (
        <div className="ability-evidence-grid">
          {available.map((item) => <AbilityDetails key={item.abilityCode} item={item} onViewHabit={onViewHabit}
            comparisonKey={comparisonKey} onCompare={onCompare} />)}
        </div>
      )}
      {data ? (
        <>
          <details className="ability-research-detail">
            <summary>历史答题证据</summary>
            <p>{data.evidenceGrade} · {data.evidenceGradeLabel} · {data.verifiedCompletedItems} 道可核验的客观题</p>
            <p className="progress-caveat">{data.change.message}</p>
            <p><a href="/assess">查看历史答题证据与解释</a></p>
          </details>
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
        </>
      ) : null}
    </section>
  );
}
