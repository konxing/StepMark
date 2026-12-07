"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { abilityAnchors, coreAbilityCodes, type CoreAbilityCode } from "@stepmark/core";

type EvidenceItem = {
  id: string;
  domain: string;
  actionQuote: string;
  outcomeQuote: string | null;
  reportDay: string;
  outcomeNeedsReview: boolean;
  abilityCode: string | null;
  taskId: string | null;
  taskDifficulty: string;
  subdimension: string | null;
  observedOn: string | null;
  behaviorLevel: number | null;
  assistanceLevel: string;
  independentContribution: boolean;
  reviewStatus: string;
  revision: number;
  assessment?: { rubricVersion: string; active: boolean; contribution: string; assistanceEvidence: string;
    sourceRefs: { evidenceId: string; revision: number }[]; support: { excerpt: string; criterion: string }[] };
  proposedTiming?: { day: string; state: "inferred" | "grounded"; precision: string };
  contextCandidate?: { status: "pending" | "confirmed"; values: Record<string, number | null> };
};
type EvidencePage = {
  summary: { domain: string; label: string; recordedEvents: number; reportedDays: number; outcomeDays: number }[];
  items: EvidenceItem[];
  labels: Record<string, string>;
  nextOffset: number | null;
};
const endpoint = "/api/v1/assistant/evidence";
const contextLabels: Record<string, string> = {
  sleepHours: "睡眠（小时）", fatigue: "疲劳", stress: "压力", energy: "精力",
  exerciseMinutes: "运动（分钟）", localTimeMinutes: "本地时间（分钟）", timezoneOffsetMinutes: "时区偏移（分钟）"
};

function EvidenceReviewForm({
  item,
  busy,
  onSaved
}: {
  item: EvidenceItem;
  busy: boolean;
  onSaved: () => Promise<void>;
}) {
  const [level, setLevel] = useState(item.behaviorLevel === null ? "" : String(item.behaviorLevel));
  const [assistance, setAssistance] = useState(item.assistanceLevel);
  const [independent, setIndependent] = useState(item.independentContribution);
  const initialAbility = coreAbilityCodes.find(
    (code) => code === (item.abilityCode ?? item.domain)
  );
  const [ability, setAbility] = useState<CoreAbilityCode | "">(initialAbility ?? "");
  const [task, setTask] = useState(item.taskId ?? "");
  const [subdimension, setSubdimension] = useState(item.subdimension ?? "");
  const [difficulty, setDifficulty] = useState(item.taskDifficulty);
  const [observedOn, setObservedOn] = useState(item.observedOn?.slice(0, 10) ?? "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  async function save() {
    if (busy || saving) return;
    setSaving(true);
    setMessage("");
    try {
      const response = await fetch(`${endpoint}?id=${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: item.revision,
          abilityCode: ability || null,
          taskId: task.trim() || null,
          taskDifficulty: difficulty,
          observedOn: observedOn || null,
          subdimension: subdimension || null,
          behaviorLevel: level === "" ? null : Number(level),
          assistanceLevel: assistance,
          independentContribution: independent,
          reviewStatus: "user_confirmed"
        })
      });
      if (!response.ok) throw new Error();
      await onSaved();
      setMessage("已保存核对结果。");
      window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
    } catch {
      setMessage("保存失败，请刷新后重试。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <details>
      <summary>核对这条能力证据（选填）</summary>
      <label>
        实际任务（同一任务请沿用同一个名称）
        <input value={task} maxLength={100} onChange={(event) => setTask(event.target.value)} />
      </label>
      <label>
        行动发生日期（不确定可留空）
        <input
          type="date"
          value={observedOn}
          max={item.reportDay}
          onChange={(event) => setObservedOn(event.target.value)}
        />
      </label>
      <label>
        能力方向
        <select
          value={ability}
          onChange={(event) => {
            setAbility(event.target.value as CoreAbilityCode | "");
            setSubdimension("");
            setLevel("");
          }}
        >
          <option value="">不评价</option>
          {coreAbilityCodes.map((code) => (
            <option key={code} value={code}>
              {abilityAnchors[code].title}
            </option>
          ))}
        </select>
      </label>
      <label>
        具体表现
        <select
          value={subdimension}
          disabled={!ability}
          onChange={(event) => setSubdimension(event.target.value)}
        >
          <option value="">待核对</option>
          {ability &&
            abilityAnchors[ability].subdimensions.map((dimension) => (
              <option key={dimension}>{dimension}</option>
            ))}
        </select>
      </label>
      <label>
        任务难度
        <select value={difficulty} onChange={(event) => setDifficulty(event.target.value)}>
          <option value="unknown">待核对</option>
          <option value="easy">较易</option>
          <option value="moderate">中等</option>
          <option value="hard">较难</option>
        </select>
      </label>
      <label>
        行为等级
        <select
          value={level}
          disabled={!ability}
          onChange={(event) => setLevel(event.target.value)}
        >
          <option value="">不评价</option>
          {ability &&
            abilityAnchors[ability].anchors.map((anchor) => (
              <option key={anchor.level} value={anchor.level}>
                {anchor.level} · {anchor.behavior}
              </option>
            ))}
        </select>
      </label>
      <label>
        完成方式
        <select value={assistance} onChange={(event) => setAssistance(event.target.value)}>
          <option value="unknown">未知</option>
          <option value="independent">独立完成</option>
          <option value="tool_assisted">工具辅助，本人有明确贡献</option>
          <option value="ai_assisted">AI 辅助</option>
          <option value="delegated">委托 AI/他人完成</option>
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={independent}
          onChange={(event) => setIndependent(event.target.checked)}
        />
        这条证据包含我本人的实际贡献
      </label>
      <button
        type="button"
        className="text-button"
        disabled={busy || saving}
        onClick={() => void save()}
      >
        保存核对
      </button>
      {message && <p role="status">{message}</p>}
    </details>
  );
}

export default function WorkEvidencePanel({ revision, researchConsent, userId, onUse }: {
  revision: number; researchConsent: boolean; userId: string | null;
  onUse?: ((item: { id: string; revision: number }) => void) | undefined;
}) {
  const [opened, setOpened] = useState(true);
  const [data, setData] = useState<EvidencePage | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const loadId = useRef(0);
  const load = useCallback(async (offset = 0) => {
    const id = ++loadId.current;
    setBusy(true);
    setNotice("");
    try {
      const now = new Date();
      const localDate = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0")
      ].join("-");
      const response = await fetch(`${endpoint}?offset=${offset}&localDate=${localDate}`, {
        cache: "no-store"
      });
      if (!response.ok) throw new Error();
      const page = (await response.json()) as EvidencePage;
      if (loadId.current !== id) return;
      setData((previous) =>
        offset && previous
          ? {
              ...page,
              items: [
                ...previous.items,
                ...page.items.filter(
                  (item) => !previous.items.some((existing) => existing.id === item.id)
                )
              ]
            }
          : page
      );
    } catch {
      if (loadId.current === id) setNotice("暂时无法读取成长证据。");
    } finally {
      if (loadId.current === id) setBusy(false);
    }
  }, []);
  useEffect(() => {
    if (opened) void load();
    return () => { loadId.current += 1; };
  }, [opened, revision, researchConsent, load]);
  useEffect(() => {
    function followEvidenceLink() {
      if (location.hash === "#work-evidence") setOpened(true);
    }
    followEvidenceLink();
    window.addEventListener("hashchange", followEvidenceLink);
    return () => window.removeEventListener("hashchange", followEvidenceLink);
  }, []);

  async function confirmContext(item: EvidenceItem) {
    if (busy || !userId || !researchConsent) return;
    setBusy(true);
    try {
      const response = await fetch(`${endpoint}?id=${encodeURIComponent(item.id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: item.revision, confirmContext: true, consentUserId: userId })
      });
      if (!response.ok) throw new Error();
      await load();
    } catch {
      setNotice("情境确认未生效，请重新读取证据及授权状态。");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (busy || !window.confirm("删除这条成长证据？对应的统计也会更新。")) return;
    setBusy(true);
    try {
      const response = await fetch(`${endpoint}?id=${encodeURIComponent(id)}`, {
        method: "DELETE"
      });
      if (!response.ok && response.status !== 404) throw new Error();
      setData((previous) =>
        previous
          ? { ...previous, items: previous.items.filter((item) => item.id !== id) }
          : previous
      );
      await load();
      window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
    } catch {
      setNotice("删除结果未确认，请稍后刷新。");
    } finally {
      setBusy(false);
    }
  }

  async function rejectAssessment(item: EvidenceItem) {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch(`${endpoint}?id=${encodeURIComponent(item.id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: item.revision, reviewStatus: "rejected" })
      });
      if (!response.ok) throw new Error("ASSESSMENT_REJECT_FAILED");
      window.dispatchEvent(new Event("stepmark-work-evidence-changed"));
      await load();
      setNotice("这条评价已撤回，能力估计将根据现有证据更新。");
    } catch {
      setNotice("撤回结果未确认，请刷新后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details id="work-evidence" open={opened} onToggle={(event) => setOpened(event.currentTarget.open)}>
      <summary>能力成长证据 · 来自日常对话</summary>
      <p>统计覆盖近 30 个本地报告日。同一天可记录多次实际行为。</p>
      {data && (
        <>
          <ul>
            {data.summary.map((row) => (
              <li key={row.domain}>
                {row.label}：
                {row.reportedDays
                  ? `${row.recordedEvents} 次行为，${row.reportedDays} 天报告，${row.outcomeDays} 天有对应结果原话`
                  : "等待行动证据"}
              </li>
            ))}
          </ul>
          {data.items.map((item) => (
            <article key={item.id} className="habit-row">
              <small>
                {data.labels[item.domain] ?? item.domain} · 报告于 {item.reportDay}
              </small>
              <p>{item.actionQuote}</p>
              {item.outcomeQuote && <p>{item.outcomeQuote}</p>}
              {item.observedOn ? <p>发生于 {item.observedOn.slice(0, 10)}</p> : item.proposedTiming
                ? <p>可能发生于 {item.proposedTiming.day}，日期待确认。</p> : <p>发生日期未知。</p>}
              {researchConsent && item.contextCandidate && (
                <div>
                  <p>{Object.entries(item.contextCandidate.values)
                    .filter(([key, value]) => Object.hasOwn(contextLabels, key) && typeof value === "number")
                    .map(([key, value]) => `${contextLabels[key]} ${value}`).join("，")}</p>
                  <p>{item.contextCandidate.status === "confirmed" ? "情境已确认" : "情境待确认"}。暂不满足研究条件，正式评分未变化。</p>
                  {item.contextCandidate.status === "pending" && (
                    <button type="button" className="text-button" disabled={busy} onClick={() => void confirmContext(item)}>
                      确认情境事实
                    </button>
                  )}
                </div>
              )}
              {item.outcomeNeedsReview && (
                <p>这条旧记录的结果关联待核对。沿用这句行动原话，接着描述实际结果，可更新统计。</p>
              )}
              {item.assessment ? (
                <details>
                  <summary>AI 表现评价 · {item.assessment.active ? "来源有效" : "已失效"}</summary>
                  <p>{item.subdimension} · 原始量规 {item.behaviorLevel ?? "未评估"} / 4 · {item.assessment.rubricVersion}</p>
                  <p>本人贡献依据 {item.assessment.contribution}</p>
                  <p>辅助条件依据 {item.assessment.assistanceEvidence}</p>
                  <ul>
                    {item.assessment.support.map(({ excerpt, criterion }, index) => <li key={index}>{excerpt} · {criterion}</li>)}
                  </ul>
                  <small>关联 {item.assessment.sourceRefs.length} 条原始材料。可在对应的行动记录中补充或更正。</small>
                  {item.assessment.active && (
                    <button type="button" className="text-button" disabled={busy} onClick={() => void rejectAssessment(item)}>撤回这条评价</button>
                  )}
                </details>
              ) : (
                <>
                  {onUse && <button type="button" className="text-button" disabled={busy}
                    onClick={() => onUse({ id: item.id, revision: item.revision })}>在对话中补充</button>}
                  <EvidenceReviewForm key={item.revision} item={item} busy={busy} onSaved={load} />
                  <button type="button" className="text-button" disabled={busy} onClick={() => void remove(item.id)}>删除这条证据</button>
                </>
              )}
            </article>
          ))}
          {data.nextOffset !== null && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void load(data.nextOffset!)}
            >
              加载更早的证据
            </button>
          )}
        </>
      )}
      {data && (
        <p>
          以上为对话中的行动与结果证据，不是能力百分位。无需答卷；可以继续谈真实任务的思路、验证及结果。
        </p>
      )}
      {busy && <p role="status">正在处理…</p>}
      {notice && (
        <p role="status">
          {notice}{" "}
          <button type="button" className="text-button" disabled={busy} onClick={() => void load()}>
            重试
          </button>
        </p>
      )}
    </details>
  );
}
