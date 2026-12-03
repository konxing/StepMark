"use client";

import { useRef, useState, type FormEvent } from "react";
import type { GoalSummaryRow } from "./goal-view-types";

type EditableGoal = GoalSummaryRow & { completionCriterion: string | null };

export default function GoalEditor({
  goal,
  onSaved
}: {
  goal?: EditableGoal;
  onSaved: (goalId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [counted, setCounted] = useState(false);
  const retry = useRef<{ body: string; id: string } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>, progress = false) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (name: string) => String(fields.get(name) ?? "").trim();
    const amount = value("amount");
    const payload = progress
      ? {
          kind: "completed_content",
          quote: value("quote"),
          ...(amount ? { progressKind: value("progressKind"), progressValue: Number(amount) } : {})
        }
      : {
          title: value("title"),
          completionCriterion: value("criterion"),
          ...(goal
            ? { expectedRevision: goal.revision }
            : {
                goalType: "simple",
                progressMode: counted ? "quantity" : "open",
                ...(counted
                  ? { quantityTotal: Number(value("total")), quantityUnit: value("unit") }
                  : {})
              })
        };
    const body = JSON.stringify(payload);
    if (retry.current?.body !== body) retry.current = { body, id: crypto.randomUUID() };
    const url = goal ? `/api/v1/goals/${goal.id}${progress ? "/evidence" : ""}` : "/api/v1/goals";
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(url, {
        method: goal && !progress ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json", "x-request-id": retry.current.id },
        body
      });
      if (!response.ok) {
        setNotice(
          response.status === 409
            ? "目标已有更新或重名，请刷新后核对。"
            : "保存未确认，请核对内容后重试。"
        );
        return;
      }
      const id = goal?.id ?? (await response.json()).goal.id;
      retry.current = null;
      form.reset();
      setCounted(false);
      setNotice("已保存。");
      await onSaved(id).catch(() => setNotice("已保存，请刷新查看。"));
    } catch {
      setNotice("网络中断，保存未确认。请核对记录，重试时保留原内容。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="goal-editor">
      <summary>{goal ? "修改目标或记录进展" : "手动添加目标"}</summary>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          目标名称
          <input name="title" required minLength={2} maxLength={180} defaultValue={goal?.title} />
        </label>
        <label>
          完成标准
          <input name="criterion" maxLength={500} defaultValue={goal?.completionCriterion ?? ""} />
        </label>
        {!goal && (
          <label>
            <input
              type="checkbox"
              checked={counted}
              onChange={(e) => setCounted(e.target.checked)}
            />
            按数量跟踪
          </label>
        )}
        {counted && (
          <>
            <label>
              目标总量
              <input type="number" name="total" min="0.000001" max="10000000" step="any" required />
            </label>
            <label>
              单位
              <input name="unit" placeholder="如：页" required maxLength={40} />
            </label>
          </>
        )}
        <button disabled={busy}>保存目标</button>
      </form>
      {goal && (
        <form onSubmit={(event) => void submit(event, true)}>
          <label>
            实际进展
            <textarea name="quote" maxLength={600} required />
          </label>
          {goal.progressMode === "quantity" && (
            <>
              <label>
                记录方式
                <select name="progressKind">
                  <option value="absolute">累计到达</option>
                  <option value="delta">本次新增</option>
                </select>
              </label>
              <label>
                数量（{goal.quantityUnit}）
                <input type="number" name="amount" min="0" max="10000000" step="any" />
              </label>
            </>
          )}
          <button disabled={busy}>保存进展</button>
        </form>
      )}
      {notice && <p role="status">{notice}</p>}
    </details>
  );
}
