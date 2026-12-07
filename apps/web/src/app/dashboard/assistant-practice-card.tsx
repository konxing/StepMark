import { useState } from "react";
import { growthPrompts } from "@/lib/growth-practice";
import type { AssistantPracticeConfirmation, AssistantPracticeProposal, PracticePlanDraft, PracticeReference } from "@/lib/assistant-practice";

export default function AssistantPracticeCard({ proposal, ownerId, onSaved, onDismiss }: {
  proposal: AssistantPracticeProposal; ownerId: string;
  onSaved: (reference: PracticeReference, reply: string, workEvidenceChanged: boolean) => void; onDismiss: () => void;
}) {
  const action = proposal.action;
  const [edited, setEdited] = useState<PracticePlanDraft | null>(null);
  const [pending, setPending] = useState<AssistantPracticeConfirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  async function confirm(complete = false) {
    if (busy) return;
    const body: AssistantPracticeConfirmation = pending ?? { confirmPractice: true, consentToAI: true, consentUserId: ownerId,
      requestId: proposal.id, proof: proposal.proof, ...(edited ? { editedPlan: edited } : {}), ...(complete ? { complete: true } : {}) };
    setPending(body);
    setBusy(true);
    setStatus("");
    try {
      let result;
      if (pending) {
        const lookup = await fetch(`/api/v1/assistant?requestId=${encodeURIComponent(proposal.id)}`, { cache: "no-store" });
        if (!lookup.ok) throw new Error("暂时无法读取原回执。");
        const recovered = await lookup.json();
        if (recovered.userId !== ownerId) throw new Error("登录账户已切换。");
        result = recovered.receipt;
      }
      if (!result) {
        const response = await fetch("/api/v1/assistant", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body) });
        if (!response.ok) throw new Error(response.status === 409 ? "实践或证据已经变化，请重新查看记录。" : "暂时无法确认保存结果。");
        result = await response.json();
      }
      if (!result.practice || typeof result.reply !== "string") throw new Error("暂时无法确认保存结果。");
      const { id, revision, workEvidenceChanged } = result.practice;
      onSaved({ id, revision }, result.reply, workEvidenceChanged === true);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "暂时无法确认保存结果。");
    } finally { setBusy(false); }
  }

  return <section className="assistant-proposal" aria-label="对话实践建议">
    {action.op === "suggest" ? <>
      <h3>{action.plan.title}</h3>
      <p>{growthPrompts[action.plan.dimension].label}</p>
      {edited ? <>
        <label>行动<textarea maxLength={500} disabled={!!pending} value={edited.nextAction}
          onChange={(e) => setEdited({ ...edited, nextAction: e.target.value })} /></label>
        <label>核对标准<textarea maxLength={500} disabled={!!pending} value={edited.successCriteria}
          onChange={(e) => setEdited({ ...edited, successCriteria: e.target.value })} /></label>
      </> : <><p>{action.plan.nextAction}</p><p>{action.plan.successCriteria}</p></>}
      {action.plan.prediction && <p>预测事件 {action.plan.prediction.event} · {Math.round(action.plan.prediction.probability * 100)}% · 到期 {new Date(action.plan.prediction.deadline).toLocaleString()} · 核对 {action.plan.prediction.check}</p>}
      <div className="assistant-inline-actions">
        <button type="button" className="assistant-submit" disabled={busy} onClick={() => void confirm()}>{pending ? "查看回执并重试" : action.plan.prediction ? "确认签发" : "接受实践"}</button>
        {!edited && !pending && <button type="button" className="text-button" onClick={() => setEdited(action.plan)}>先调整</button>}
        <button type="button" className="text-button" disabled={busy} onClick={onDismiss}>暂不处理</button>
      </div>
    </> : <>
      <h3>{action.predictionResolution ? `核对预测结果 · ${{
        occurred: "已发生", did_not_occur: "未发生", unknown: "无法确认"
      }[action.predictionResolution.outcome]}` : "已有实践的反馈"}</h3>
      <p>{action.predictionResolution?.evidence ?? action.quote}</p>
      {action.reflection && <p>AI 复盘建议 · {action.reflection}</p>}
      <div className="assistant-inline-actions">
        <button type="button" className="assistant-submit" disabled={busy} onClick={() => void confirm()}>{pending ? "查看回执并重试" : "确认保存"}</button>
        {!action.predictionResolution && !pending && <button type="button" className="text-button" onClick={() => void confirm(true)}>保存并完成</button>}
        <button type="button" className="text-button" disabled={busy} onClick={onDismiss}>暂不处理</button>
      </div>
    </>}
    {status && <p className="assistant-notice" data-tone="warning" role="status">{status}</p>}
  </section>;
}
