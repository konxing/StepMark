import { abilityAnchors, coreAbilityCodes, type AbilityEvidenceState } from "@stepmark/core";
import type { AbilityReadStatus } from "./use-ability-evidence";

const trendLabels: Record<AbilityEvidenceState["trend"], string> = {
  improving: "改善",
  stable: "维持",
  declining: "下降",
  unknown: "待观察"
};

export function formatAbilityLevel(level: number | null) {
  return level === null ? "—" : String(level);
}

export function abilityTrendLabel(ability: AbilityEvidenceState) {
  if (ability.level === null) return "待积累";
  return ability.stale ? "历史表现" : trendLabels[ability.trend];
}

export default function AbilitySummary({
  abilities, status, onHide, onRetry
}: {
  abilities: AbilityEvidenceState[] | null;
  status: AbilityReadStatus;
  onHide: () => void;
  onRetry: () => void;
}) {
  return (
    <section className="home-abilities" aria-labelledby="home-abilities-heading">
      <header className="home-abilities-header">
        <div>
          <h2 id="home-abilities-heading">能力概览</h2>
          <p>近期可比表现 · 0–4 级</p>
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
      <dl className="home-abilities-grid" aria-busy={status === "loading"}>
        {coreAbilityCodes.map((code) => {
          const item = abilities?.find((entry) => entry.abilityCode === code);
          return (
            <div key={code}>
              <dt>{abilityAnchors[code].title}</dt>
              <dd>
                <strong>{formatAbilityLevel(item?.level ?? null)}</strong>
                {item && <small>{abilityTrendLabel(item)}</small>}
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
