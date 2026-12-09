import type { AbilityCode, AbilityScoreSummary } from "@stepmark/contracts";
import type { AbilityReadStatus } from "./use-ability-evidence";
import { abilityDisplayNames } from "./ability-labels";
import { useState } from "react";

export const defaultHomeAbilities = [
  ["thinking", "思维能力"],
  ["expression", "表达能力"],
  ["observation", "观察能力"],
  ["prediction", "预测能力"]
] as const;

export function formatAbilityScore(score: number | null, digits = 1) {
  return score === null ? "未评估" : `${score.toFixed(digits)} / 100`;
}

export function abilityStatusLabel(ability: AbilityScoreSummary) {
  const state = ability.stale ? "需要近期材料" : {
    insufficient: "证据不足",
    forming: "初步估计",
    established: "已有多次表现支持"
  }[ability.evidenceStatus] ?? "证据不足";
  return ability.updating ? `正在更新证据 · ${state}` : state;
}

export default function AbilitySummary({
  abilities, selectedCodes, status, onHide, onRetry
}: {
  abilities: AbilityScoreSummary[] | null;
  selectedCodes: AbilityCode[];
  status: AbilityReadStatus;
  onHide: () => void;
  onRetry: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasScores = abilities?.some((item) => item.scale === "0_100" &&
    item.overallScore != null);
  return (
    <section className="home-abilities" data-expanded={expanded} aria-labelledby="home-abilities-heading">
      <header className="home-abilities-header">
        <div>
          <h2 id="home-abilities-heading">能力概览</h2>
          <p>从日常表现中，了解自己</p>
        </div>
        <div className="home-abilities-actions">
          <button type="button" className="text-button home-abilities-expand" aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}>{expanded ? "收起" : `${selectedCodes.length} 项 · 展开`}</button>
          <a href="/dashboard#assessment-records" onClick={(event) => {
            if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey &&
                !event.altKey && location.pathname === "/dashboard") {
              event.preventDefault();
              location.hash = "#assessment-records";
            }
          }}>查看详情</a>
          <button type="button" className="text-button" aria-label="隐藏能力概览" onClick={onHide}>
            隐藏
          </button>
        </div>
      </header>
      <p className="home-abilities-compact">{status === "loading" ? "正在读取能力状态"
        : status === "failed" ? abilities ? "更新未成功，保留上次能力状态" : "暂时无法读取能力状态"
        : hasScores ? "能力状态已更新" : "正在积累真实表现，整体能力暂未评估"}</p>
      {abilities && !hasScores && (
        <p className="home-abilities-status">正在了解你的能力。可比的日常作品、任务结果和复盘会逐步形成估计。</p>
      )}
      <dl className="home-abilities-grid" style={{ gridTemplateColumns: `repeat(${selectedCodes.length}, minmax(0, 1fr))` }} aria-busy={status === "loading"}>
        {selectedCodes.map((code) => {
          const item = abilities?.find((entry) => entry.abilityCode === code);
          const scaled = item?.scale === "0_100" ? item : null;
          const track = scaled?.overallScore == null ? scaled?.displayedTrack : null;
          const score = scaled?.overallScore ?? null;
          const trend = scaled?.trend ?? [];
          const minimum = Math.min(...trend.map(({ score }) => score));
          const maximum = Math.max(...trend.map(({ score }) => score));
          const points = trend.map((point, index) => `${4 + index / Math.max(1, trend.length - 1) * 92},${27 - (point.score - minimum) / Math.max(2, maximum - minimum) * 22}`).join(" ");
          return (
            <div key={code}>
              <dt>{abilityDisplayNames[code]}</dt>
              <dd>
                {track && <small className="home-ability-track">已有专项表现 · 查看详情</small>}
                <strong className={score === null ? "ability-unrated" : undefined}>
                  {score === null ? "—" : score.toFixed(1)}
                </strong>
                {score !== null && <span className="home-ability-unit">/ 100</span>}
                {scaled?.delta.comparable && scaled.delta.value !== null && (
                  <span className="home-ability-delta" aria-label={`近七天可比表现估计变化 ${scaled.delta.value.toFixed(2)} 分`}>
                    {scaled.delta.value > 0 ? "+" : ""}{scaled.delta.value.toFixed(2)}
                    <span>近 7 天表现</span>
                  </span>
                )}
                {scaled && <small>{abilityStatusLabel(scaled)}{track && ` · 已覆盖 ${scaled.coverage.observed}/${scaled.coverage.required} 项`}</small>}
                {score !== null && trend.length > 1 && <svg className="home-ability-trend" viewBox="0 0 100 32" role="img" aria-label="近期可比表现估计趋势，未计入待验证练习贡献">
                  <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>}
              </dd>
            </div>
          );
        })}
      </dl>
      {status === "loading" && <p className="home-abilities-status" role="status">正在读取能力概览…</p>}
      {status === "failed" && (
        <p className="home-abilities-status home-abilities-status-failed" role="status">
          {abilities ? "更新未成功，显示上次读取的结果。" : "暂时无法读取能力概览。"}
          <button className="text-button" type="button" onClick={onRetry}>重试</button>
        </p>
      )}
    </section>
  );
}
