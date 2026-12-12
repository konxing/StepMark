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
  const selected = abilities?.filter(item => selectedCodes.includes(item.abilityCode) && item.scale === "0_100") ?? [];
  const rated = selected.filter(item => item.overallScore != null).length;
  const partial = selected.filter(item => item.overallScore == null && item.displayedTrack).length;
  const brief = [rated ? `${rated} 项有整体估计` : "整体未评估", partial ? `${partial} 项仅有专项表现` : "",
    selected.some(item => item.stale) ? "有历史证据待更新" : ""].filter(Boolean).join(" · ");
  return (
    <section className="home-abilities" data-expanded={expanded} aria-labelledby="home-abilities-heading">
      <header className="home-abilities-header">
        <div>
          <h2 id="home-abilities-heading">能力概览</h2>
          {status !== "failed" && <p className="home-abilities-compact" role="status">
            {status === "loading" ? "正在读取能力状态…" : brief}
          </p>}
        </div>
        <div className="home-abilities-actions">
          <button type="button" className="text-button home-abilities-expand" aria-expanded={expanded} aria-controls="home-ability-basis"
            onClick={() => setExpanded(value => !value)}>{expanded ? "收起依据" : "展开依据"}</button>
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
      <div id="home-ability-basis" hidden={!expanded}>
      <p className="home-abilities-status">专项分只反映该项表现。练习预测还需新任务验证。</p>
      <dl className="home-abilities-grid" style={{ gridTemplateColumns: `repeat(${selectedCodes.length}, minmax(0, 1fr))` }} aria-busy={status === "loading"}>
        {selectedCodes.map((code) => {
          const item = abilities?.find((entry) => entry.abilityCode === code);
          const scaled = item?.scale === "0_100" ? item : null;
          const track = scaled?.overallScore == null ? scaled?.displayedTrack : null;
          const score = scaled?.overallScore ?? track?.score ?? null;
          return (
            <div key={code}>
              <dt>{abilityDisplayNames[code]}{track && <span className="home-ability-track">专项 · {track.label}</span>}</dt>
              <dd>
                <strong className={score === null ? "ability-unrated" : undefined}>
                  {score === null ? "未评估" : score.toFixed(1)}
                </strong>
                {score !== null && <span className="home-ability-unit">/ 100</span>}
                {scaled && <small>{abilityStatusLabel(scaled)} · 已覆盖 {scaled.coverage.observed}/{scaled.coverage.required} 项</small>}
                {score !== null && scaled?.scoreBasis && <small>{scaled.scoreBasis.conditions}</small>}
                {score !== null && scaled?.scoreBasis?.breakdown && <small>{scaled.scoreBasis.breakdown}</small>}
              </dd>
            </div>
          );
        })}
      </dl>
      {status !== "failed" && status !== "loading" && selected.map(item => item.taskCoverageNote &&
        (item.overallScore ?? item.displayedTrack?.score) != null && (
          <p className="home-abilities-status" key={item.abilityCode}>
            {abilityDisplayNames[item.abilityCode]} · {item.taskCoverageNote}
          </p>
        ))}
      </div>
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
