"use client";

import { useEffect, useState } from "react";

type TraceSummary = {
  requestHash: string;
  responseHash: string;
  engineVersion: string;
  engineSha256: string;
  protocolVersion: number;
  schemaVersion: number | null;
  startedAt: string;
  finishedAt: string;
};

type ReadyResearch = {
  status: "ready";
  modelVersion: string;
  resultStatus: "OK";
  baselineRmse: number;
  enhancedRmse: number;
  improvement: number;
  improvementInterval95: [number, number] | null;
  pairedTargets: number;
  pairedParticipants: number;
  lagDays: number;
  windowDays: number;
  interpretation: string;
  calibration: { status: "uncalibrated"; scale: "ordinal_0_4"; configHash: string | null };
  trace: {
    primary: "select" | "score";
    select: TraceSummary;
    score: TraceSummary | null;
  };
};

type ResearchResponse = ReadyResearch | {
  status: "insufficient";
  reason?: "no_result" | "no_matching_result";
  resultStatus?: string;
  reasonCodes?: string[];
} | { status: "pending" } | {
  status: "failed";
  jobStatus: "FAILED" | "CANCELLED" | "SKIPPED";
  lastError: string | null;
};

/** Read-only association feedback; it never mutates formal ability levels. */
export default function HabitAbilityResearchPanel() {
  const [data, setData] = useState<ResearchResponse | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void fetch("/api/v1/research/habit-ability", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("habit-ability-research");
        return response.json() as Promise<ResearchResponse>;
      })
      .then((value) => {
        if (active) {
          setData(value);
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) {
          setData(null);
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <section className="dashboard-panel" aria-label="习惯与后续能力表现的研究关联">
      <h2>习惯与后续能力表现的研究关联</h2>
      <p>这是习惯与后续能力表现的研究关联，不代表因果，也不改变正式能力等级。</p>
      {data?.status === "ready" ? (
        <>
          <p>
            基线 RMSE：<strong>{data.baselineRmse.toFixed(4)}</strong>；
            加入习惯信息后 RMSE：<strong>{data.enhancedRmse.toFixed(4)}</strong>。
          </p>
          <p>
            改善值（基线 RMSE² − 增强 RMSE²）：
            <strong>{data.improvement.toFixed(4)}</strong>；正值才表示误差较低。
          </p>
          <p>
            95% 区间：{data.improvementInterval95
              ? `[${data.improvementInterval95[0].toFixed(4)}, ${data.improvementInterval95[1].toFixed(4)}]`
              : "无法估计"}。
          </p>
          {data.improvementInterval95 &&
            data.improvementInterval95[0] <= 0 && data.improvementInterval95[1] >= 0 && (
            <p className="progress-caveat">95% 区间跨过 0，改善方向不明确。</p>
          )}
          {data.improvement < 0 && (
            <p className="progress-caveat">本次改善值为负：加入习惯信息后误差更高。</p>
          )}
          <p>
            有效配对：{data.pairedTargets} 个后续目标，{data.pairedParticipants} 名参与者；
            滞后 {data.lagDays} 天，习惯窗口 {data.windowDays} 天。
          </p>
          <small>
            校准状态：{data.calibration.status === "uncalibrated" ? "未校准" : data.calibration.status}；
            locked configHash：{data.calibration.configHash?.slice(0, 12) ?? "无"}。
          </small>
          <small>
            Rust {(data.trace.score ?? data.trace.select).engineVersion} · 引擎 SHA-256{" "}
            {(data.trace.score ?? data.trace.select).engineSha256.slice(0, 12)}… · 请求摘要{" "}
            {(data.trace.score ?? data.trace.select).requestHash.slice(0, 12)}…
          </small>
        </>
      ) : data?.status === "insufficient" ? (
        <p>
          证据不足：当前没有足够的有效配对或参与者。
          {data.reason === "no_matching_result" ? "没有与当前输入修订匹配的持久化结果。" : ""}
        </p>
      ) : data?.status === "pending" ? (
        <p>研究任务仍在等待或计算中，暂无匹配的持久化结果。</p>
      ) : data?.status === "failed" ? (
        <p>
          研究任务进程或计算失败，并非证据不足（任务状态：{data.jobStatus}）。
          {data.lastError ? `错误信息：${data.lastError}` : "未记录错误信息。"}
        </p>
      ) : failed ? (
        <p>研究关联结果暂时不可用。</p>
      ) : (
        <p>正在读取研究关联结果…</p>
      )}
    </section>
  );
}
