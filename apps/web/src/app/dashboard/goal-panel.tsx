"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import GoalEditor from "./goal-editor";

export type GoalSummaryRow = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  progressMode: string;
  quantityUnit: string | null;
  planVersion: number;
  revision: number;
  nextAction: string | null;
  derivedProgress: {
    percent: number | null;
    completed: number | null;
    currentStageKey: string | null;
    completedStages: number;
    totalStages: number;
    openIssues: string[];
    latestProgressAtMs: number | null;
  } | null;
};
type GoalStageRow = {
  id: string;
  stageKey: string;
  title: string;
  objective: string | null;
  content: string | null;
  completionCriterion: string | null;
  status: string;
  orderIndex: number;
  planVersion: number;
};
type GoalEvidenceRow = {
  id: string;
  kind: string;
  quote: string;
  content: string | null;
  issueText: string | null;
  reviewStatus: string;
  createdAt: string;
};
type GoalDetail = {
  goal: GoalSummaryRow & { completionCriterion: string | null };
  stages: GoalStageRow[];
  evidence: GoalEvidenceRow[];
  planRevisions: { id: string; version: number; reason: string; createdAt: string }[];
};

const STATUS_LABELS: Record<string, string> = {
  PENDING: "待开始",
  ACTIVE: "进行中",
  PAUSED: "暂缓",
  COMPLETED: "已完成",
  CANCELLED: "已取消",
  ARCHIVED: "已归档"
};
const STAGE_STATUS_LABELS: Record<string, string> = {
  PENDING: "未开始",
  ACTIVE: "当前",
  COMPLETED: "已完成",
  SKIPPED: "跳过"
};

function progressText(goal: GoalSummaryRow): string {
  const derived = goal.derivedProgress;
  if (!derived) return "尚无进展记录";
  if (derived.percent !== null) {
    const detail =
      goal.progressMode === "quantity" && derived.completed !== null
        ? `已完成 ${derived.completed}`
        : `已完成 ${derived.completedStages}/${derived.totalStages} 阶段`;
    return `${derived.percent}% · ${detail}`;
  }
  if (derived.totalStages > 0)
    return `当前阶段 ${derived.currentStageKey ?? "待定"} · ${derived.completedStages}/${derived.totalStages} 阶段`;
  return derived.latestProgressAtMs != null ? "已有进展反馈，详见记录" : "尚无进展记录";
}

function latestText(goal: GoalSummaryRow): string {
  const at = goal.derivedProgress?.latestProgressAtMs;
  if (!at) return "还没有进展反馈";
  return `最近进展：${new Date(at).toLocaleDateString("zh-CN")}`;
}

export default function GoalPanel({ revision }: { revision: number }) {
  const [goals, setGoals] = useState<GoalSummaryRow[]>([]);
  const [detail, setDetail] = useState<GoalDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [showInactive, setShowInactive] = useState(false);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const detailGoalId = useRef<string | null>(null);

  const load = useCallback(async (offset = 0) => {
    const request = ++listRequest.current;
    const response = await fetch(`/api/v1/goals?offset=${offset}`, { cache: "no-store" });
    if (!response.ok) throw new Error("GOALS_LOAD_FAILED");
    const data = (await response.json()) as { items: GoalSummaryRow[]; nextOffset: number | null };
    if (request !== listRequest.current) return;
    setGoals((previous) =>
      offset
        ? [...new Map([...previous, ...data.items].map((g) => [g.id, g])).values()]
        : data.items
    );
    setNextOffset(data.nextOffset);
  }, []);

  const openDetail = useCallback(async (goalId: string, discussAfterLoad = false) => {
    detailGoalId.current = goalId;
    const request = ++detailRequest.current;
    try {
      const response = await fetch(`/api/v1/goals/${encodeURIComponent(goalId)}`, {
        cache: "no-store"
      });
      if (!response.ok) throw new Error("GOAL_DETAIL_FAILED");
      const data = (await response.json()) as GoalDetail;
      if (request !== detailRequest.current) return;
      setDetail(data);
      if (discussAfterLoad) discuss(data.goal);
    } catch {
      if (request === detailRequest.current) setMessage("目标详情读取失败。");
    }
  }, []);

  useEffect(() => {
    void load().catch(() => setMessage("目标列表读取失败。"));
    const goalId = detailGoalId.current;
    if (goalId) void openDetail(goalId);
  }, [load, openDetail, revision]);

  useEffect(() => {
    function followGoalLink() {
      const id = location.hash.match(/^#goal-([0-9a-f-]{36})$/i)?.[1];
      if (id) void openDetail(id, true);
    }
    followGoalLink();
    window.addEventListener("hashchange", followGoalLink);
    return () => window.removeEventListener("hashchange", followGoalLink);
  }, [openDetail]);

  async function changeStatus(goal: GoalSummaryRow, status: string, confirmation?: string) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/v1/goals/${encodeURIComponent(goal.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: goal.revision,
          status,
          ...(confirmation === "CANCEL" ? { cancelConfirmation: "CANCEL" } : {})
        })
      });
      if (!response.ok) throw new Error("GOAL_STATUS_FAILED");
      await load();
      if (detail?.goal.id === goal.id) await openDetail(goal.id);
      setMessage("状态已更新。");
    } catch {
      setMessage("状态更新失败，请刷新后重试。");
    } finally {
      setBusy(false);
    }
  }

  function discuss(goal: GoalSummaryRow) {
    window.dispatchEvent(
      new CustomEvent("stepmark:discuss-goal", {
        detail: { id: goal.id, text: `聊聊我的目标「${goal.title}」：现在的进展和下一步。` }
      })
    );
    document.getElementById("assistant-message")?.focus();
  }

  const active = goals.filter(
    (goal) => goal.status === "ACTIVE" || goal.status === "PENDING" || goal.status === "PAUSED"
  );
  const inactive = goals.filter(
    (goal) =>
      goal.status === "COMPLETED" || goal.status === "CANCELLED" || goal.status === "ARCHIVED"
  );

  return (
    <section id="goals" className="dashboard-panel goal-panel" aria-label="目标与计划">
      <div className="goal-panel-heading">
        <div>
          <h2>目标与计划</h2>
          <p>告诉 AI 你想做什么，它会记录、规划并跟进。百分比只来自你报告的进展。</p>
        </div>
        <button
          type="button"
          className="text-button"
          onClick={() => void load().catch(() => setMessage("目标列表读取失败。"))}
        >
          刷新
        </button>
      </div>
      <GoalEditor
        onSaved={async (id) => {
          await load();
          await openDetail(id);
        }}
      />
      {message && (
        <p className="goal-panel-message" role="status">
          {message}
        </p>
      )}
      <div className="goal-list">
        {active.length === 0 && (
          <p className="goal-empty">还没有目标。对 AI 说“我想……，帮我记下来”即可开始。</p>
        )}
        {active.map((goal) => (
          <article className="goal-card" key={goal.id}>
            <header>
              <h3>{goal.title}</h3>
              <span className={`goal-status goal-status-${goal.status.toLowerCase()}`}>
                {STATUS_LABELS[goal.status] ?? goal.status}
              </span>
            </header>
            <p>{progressText(goal)}</p>
            <small>{latestText(goal)}</small>
            {goal.nextAction && <small>下一步：{goal.nextAction}</small>}
            <div className="goal-actions">
              <button type="button" onClick={() => discuss(goal)}>
                与 AI 讨论
              </button>
              <button type="button" onClick={() => void openDetail(goal.id)}>
                详情
              </button>
              {goal.status === "ACTIVE" && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void changeStatus(goal, "PAUSED")}
                >
                  暂停
                </button>
              )}
              {(goal.status === "PENDING" || goal.status === "PAUSED") && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void changeStatus(goal, "ACTIVE")}
                >
                  {goal.status === "PENDING" ? "开始" : "恢复"}
                </button>
              )}
              {(goal.status === "ACTIVE" || goal.status === "PENDING") && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void changeStatus(goal, "COMPLETED")}
                >
                  完成
                </button>
              )}
              {goal.status !== "ARCHIVED" && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void changeStatus(goal, "ARCHIVED")}
                >
                  归档
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
      {nextOffset !== null && (
        <button
          type="button"
          onClick={() => void load(nextOffset).catch(() => setMessage("下一页读取失败。"))}
        >
          加载更多目标
        </button>
      )}
      {inactive.length > 0 && (
        <details
          className="goal-inactive"
          open={showInactive}
          onToggle={(event) => setShowInactive(event.currentTarget.open)}
        >
          <summary>已完成、取消与归档（{inactive.length}）</summary>
          <div className="goal-list">
            {inactive.map((goal) => (
              <article className="goal-card goal-card-inactive" key={goal.id}>
                <header>
                  <h3>{goal.title}</h3>
                  <span className="goal-status">{STATUS_LABELS[goal.status] ?? goal.status}</span>
                </header>
                <p>{progressText(goal)}</p>
                <div className="goal-actions">
                  <button type="button" onClick={() => void openDetail(goal.id)}>
                    详情
                  </button>
                </div>
              </article>
            ))}
          </div>
        </details>
      )}
      {detail && (
        <section className="goal-detail" aria-label="目标详情">
          <header>
            <h3>{detail.goal.title}</h3>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                detailRequest.current++;
                detailGoalId.current = null;
                setDetail(null);
              }}
            >
              收起
            </button>
          </header>
          {detail.goal.description && <p>{detail.goal.description}</p>}
          {detail.goal.completionCriterion && <p>完成标准：{detail.goal.completionCriterion}</p>}
          <GoalEditor
            key={detail.goal.id + ":" + detail.goal.revision}
            goal={detail.goal}
            onSaved={async (id) => {
              await load();
              await openDetail(id);
            }}
          />
          {detail.goal.derivedProgress?.openIssues.length ? (
            <p>尚未解决：{detail.goal.derivedProgress.openIssues.join("；")}</p>
          ) : null}
          <ol className="goal-stage-list">
            {detail.stages
              .filter((stage) => stage.planVersion === detail.goal.planVersion)
              .sort((a, b) => a.orderIndex - b.orderIndex)
              .map((stage) => (
                <li key={stage.id} data-status={stage.status}>
                  <strong>{stage.title}</strong>
                  <span>{STAGE_STATUS_LABELS[stage.status] ?? stage.status}</span>
                  {stage.objective && <small>{stage.objective}</small>}
                  {stage.content && <small>{stage.content}</small>}
                  {stage.completionCriterion && <small>验收：{stage.completionCriterion}</small>}
                </li>
              ))}
          </ol>
          <h4>最近进展记录</h4>
          <ul className="goal-evidence-list">
            {detail.evidence.slice(0, 10).map((row) => (
              <li key={row.id} data-review={row.reviewStatus}>
                <span>{row.quote}</span>
                {row.issueText && <small>问题：{row.issueText}</small>}
                <small>
                  {new Date(row.createdAt).toLocaleDateString("zh-CN")}
                  {row.reviewStatus !== "active"
                    ? ` · ${row.reviewStatus === "withdrawn" ? "已撤回" : "已更正"}`
                    : ""}
                </small>
              </li>
            ))}
            {detail.evidence.length === 0 && <li>还没有进展记录。</li>}
          </ul>
        </section>
      )}
    </section>
  );
}
