import { formatHabitTimestamp, habitOccurrenceTime } from "./habit-record-time";

export type OpportunityCorrection = {
  id: string;
  revision: number;
  previousEligible: boolean;
  previousCompleted: boolean;
  previousOutcomeState?: string | null;
  updatedEligible: boolean;
  updatedCompleted: boolean;
  updatedOutcomeState?: string | null;
  contextTag?: string | null;
  source: string;
  correctedAt: string;
};
export type OpportunityEvent = {
  id: string;
  opportunityKey: string;
  eligible: boolean;
  completed: boolean;
  outcomeState?: string | null;
  occurredAt: string;
  createdAt?: string | null;
  revision: number;
};
export const opportunityFlags = {
  done: { eligible: true, completed: true },
  missed: { eligible: true, completed: false },
  no_cue: { eligible: false, completed: false },
} as const;
export type OpportunityKind = keyof typeof opportunityFlags;
export type CorrectionHistory = {
  eventId: string;
  rows: OpportunityCorrection[];
  nextOffset: number | null;
};

const correctionChoices = [
  ["done", "改为已执行"],
  ["missed", "改为未执行"],
  ["no_cue", "改为无机会"],
] as const;

type OpportunityHistoryProps = {
  events: OpportunityEvent[];
  expanded: boolean;
  correcting: string | null;
  history: CorrectionHistory | null;
  historyBusy: boolean;
  onToggle: () => void;
  onCorrect: (event: OpportunityEvent, kind: OpportunityKind) => void;
  onReadHistory: (eventId: string, offset?: number) => void;
  onCloseHistory: () => void;
};

export function sameOpportunityState(event: OpportunityEvent, kind: OpportunityKind) {
  const { eligible, completed } = opportunityFlags[kind];
  return event.outcomeState !== "UNKNOWN" && event.eligible === eligible && event.completed === completed;
}

function stateLabel(eligible: boolean, completed: boolean, outcome?: string | null) {
  if (outcome === "UNKNOWN") return "状态未明确";
  return !eligible ? "没有触发机会" : completed ? "已执行" : "有机会但未执行";
}

export default function HabitOpportunityHistory({
  events,
  expanded,
  correcting,
  history,
  historyBusy,
  onToggle,
  onCorrect,
  onReadHistory,
  onCloseHistory,
}: OpportunityHistoryProps) {
  const nextOffset = history?.nextOffset ?? null;
  return (
    <>
      <button
        type="button"
        className="assistant-advanced-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        {expanded ? "收起历史更正工具" : "查看或更正最近执行记录"}
      </button>
      {expanded && (
        <section className="dashboard-panel">
          <h2>最近记录 · 更正状态</h2>
          <p>
            误选“已执行 / 没执行 /
            没机会”时，可在这里更正。每次更正会保留审计历史，不会重复增加次数。
          </p>
          <p>记录与更正时间按当前设备时区显示；发生时间保留已明确的日期或时段。</p>
          {events.length === 0 ? (
            <p>暂无记录。</p>
          ) : (
            events.slice(0, 14).map((event) => (
              <div className="habit-row" key={event.id}>
                <p>
                  当前：
                  {stateLabel(event.eligible, event.completed, event.outcomeState)} · 版本 {event.revision}
                </p>
                <p>发生时间：{habitOccurrenceTime(event.opportunityKey) ?? "未明确"}</p>
                <p>
                  记录时间：<time dateTime={event.createdAt ?? undefined}>{formatHabitTimestamp(event.createdAt) ?? "未知"}</time>
                </p>
                <div className="habit-actions">
                  {correctionChoices.map(([kind, label]) => {
                    return (
                      <button
                        key={kind}
                        type="button"
                        disabled={
                          correcting !== null ||
                          sameOpportunityState(event, kind)
                        }
                        className="text-button"
                        onClick={() => onCorrect(event, kind)}
                      >
                        {label}
                      </button>
                    );
                  })}
                  {event.revision > 0 && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={historyBusy}
                      onClick={() => {
                        if (history?.eventId === event.id) onCloseHistory();
                        else onReadHistory(event.id);
                      }}
                    >
                      {history?.eventId === event.id ? "收起更正历史" : "查看更正历史"}
                    </button>
                  )}
                </div>
                {history?.eventId === event.id && (
                  <div className="growth-history" aria-live="polite">
                    <h3>这条记录的修改过程</h3>
                    {history.rows.map((entry) => (
                      <p key={entry.id}>
                        版本 {entry.revision} ·{" "}
                        更正时间：<time dateTime={entry.correctedAt}>{formatHabitTimestamp(entry.correctedAt) ?? "未知"}</time> ·
                        {entry.contextTag === "timing_refined" && "发生时间已更正 · "}
                        {stateLabel(entry.previousEligible, entry.previousCompleted, entry.previousOutcomeState)} →{" "}
                        {stateLabel(entry.updatedEligible, entry.updatedCompleted, entry.updatedOutcomeState)}
                      </p>
                    ))}
                    {nextOffset !== null && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={historyBusy}
                        onClick={() => onReadHistory(event.id, nextOffset)}
                      >
                        {historyBusy ? "读取中…" : "加载更多历史"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
        </section>
      )}
    </>
  );
}
