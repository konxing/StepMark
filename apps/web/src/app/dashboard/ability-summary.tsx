import type { AbilityCode, AbilityScoreSummary } from "@stepmark/contracts";
import type { AbilityReadStatus } from "./use-ability-evidence";

export const defaultHomeAbilities = [
  ["thinking", "思维与问题解决"],
  ["expression", "语言表达"],
  ["observation", "观察与信息辨别"],
  ["prediction", "判断与预测"]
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
  const hasScores = abilities?.some((item) => item.scale === "0_100" &&
    (item.overallScore != null || item.displayedTrack != null));
  return (
    <section className="home-abilities" aria-labelledby="home-abilities-heading">
      <header className="home-abilities-header">
        <div>
          <h2 id="home-abilities-heading">能力概览</h2>
          <p>日常表现估计 · 0–100</p>
        </div>
        <div className="home-abilities-actions">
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
      {abilities && !hasScores && (
        <p className="home-abilities-status">正在了解你的能力。可比的日常作品、任务结果和复盘会逐步形成估计。</p>
      )}
      <dl className="home-abilities-grid" aria-busy={status === "loading"}>
        {selectedCodes.map((code) => {
          const item = abilities?.find((entry) => entry.abilityCode === code);
          const scaled = item?.scale === "0_100" ? item : null;
          const track = scaled?.overallScore == null ? scaled?.displayedTrack : null;
          const score = scaled?.overallScore ?? track?.score ?? null;
          return (
            <div key={code}>
              <dt>{item?.title ?? defaultHomeAbilities.find(([key]) => key === code)?.[1] ?? "能力"}</dt>
              <dd>
                {track && <small className="home-ability-track">{track.label}</small>}
                <strong className={score === null ? "ability-unrated" : undefined}>
                  {abilities ? formatAbilityScore(score) : "—"}
                </strong>
                {scaled && <small>{abilityStatusLabel(scaled)}{track && ` · 已覆盖 ${scaled.coverage.observed}/${scaled.coverage.required} 项`}</small>}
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
