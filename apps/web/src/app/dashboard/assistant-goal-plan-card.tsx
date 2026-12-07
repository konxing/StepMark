"use client";

import { useEffect, useRef, useState } from "react";
import type { AssistantGoalPlanProposal } from "@stepmark/contracts";

export function AssistantGoalPlanCard({ proposal, onSaved, onDismiss }: {
  proposal: AssistantGoalPlanProposal;
  onSaved: () => void;
  onDismiss: () => void;
}) {
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => active.current?.abort(), []);

  async function applyPlan() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setNotice("");
    const { goalId, expectedRevision, reason, stages } = proposal;
    try {
      const response = await fetch(`/api/v1/goals/${encodeURIComponent(goalId)}/plan`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ expectedRevision, reason, stages })
      });
      if (controller.signal.aborted) return;
      if (response.ok) onSaved();
      else setNotice(response.status === 409 ? "计划版本已变化，或草稿缺少已有证据的阶段。请刷新目标后核对。"
        : "计划保存未确认，请查看目标后再试。");
    } catch {
      if (!controller.signal.aborted) setNotice("连接中断，保存状态待核对。请查看目标的当前计划版本。");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      active.current = null;
    }
  }

  return <section className="goal-card assistant-goal-draft" aria-label="待确认的目标计划">
    <h3>{proposal.title} · 调整草稿</h3>
    <p>{proposal.reason}</p>
    <ol className="goal-stage-list">
      {proposal.stages.map((stage) => <li key={stage.stageKey}>
        <strong>{stage.title}</strong>
        {stage.objective && <small>{stage.objective}</small>}
        {stage.content && <small>{stage.content}</small>}
        <small>完成标准 {stage.completionCriterion}</small>
        {stage.dependsOn?.length ? <small>前置阶段 {stage.dependsOn.map((key) =>
          proposal.stages.find((item) => item.stageKey === key)?.title ?? key).join("、")}</small> : null}
        {stage.estimatedMinutes != null && <small>预计 {stage.estimatedMinutes} 分钟</small>}
        {stage.weight != null && <small>阶段权重 {stage.weight}</small>}
      </li>)}
    </ol>
    <div className="goal-actions">
      <button type="button" className="assistant-submit" disabled={busy} onClick={() => void applyPlan()}>确认新计划</button>
      <button type="button" className="text-button" disabled={busy} onClick={onDismiss}>暂不调整</button>
    </div>
    {notice && <p className="assistant-notice" data-tone="warning" role="status">{notice}</p>}
  </section>;
}
