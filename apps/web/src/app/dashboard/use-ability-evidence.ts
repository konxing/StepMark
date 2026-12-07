import { useCallback, useEffect, useState } from "react";

export type AbilityCode = "thinking" | "expression" | "observation" | "prediction" |
  "learning_memory" | "metacognition" | "goal_execution" | "creativity" | "emotion_regulation" | "collaboration";

type AbilityScope = {
  label: string;
  rubricVersion: string;
  difficulty: string;
  assistance: string;
  referenceScope: string;
};

type AbilityTrack = {
  subdimension: string;
  label: string;
  score: number;
  performanceBase: number;
  pendingPractice: number;
  comparisonKey: string;
};

export type AbilityScoreSummary = {
  abilityCode: AbilityCode;
  title: string;
  scale: "0_100";
  overallScore: number | null;
  displayedTrack: (AbilityTrack & { assistance: string }) | null;
  evidenceStatus: "insufficient" | "forming" | "established";
  stale: boolean;
  updating: boolean;
  coverage: { observed: number; required: number; labels: string[]; missingLabels: string[] };
  independentTaskCount: number;
  observedDayCount: number;
  lastPerformanceAt: string | null;
  delta: { value: number | null; window: "7d"; comparable: boolean };
  model: {
    code: "ability-growth-index-v1";
    version: string;
    validationLevel: "engineering_prior" | "personally_evaluated" | "externally_validated";
    calibrated: false;
  };
  note: string;
  scope: AbilityScope | null;
  tracks: (AbilityTrack & { scope: AbilityScope })[];
  pendingPractice?: number | null;
  lastChangeReason: "new_performance" | "practice_prediction" | "source_correction" | "model_revision" | "scope_change" | null;
  evidence: { id: string; label: string; observedOn: string; rubric: string; level: number; excerpt?: string;
    comparisonKey?: string; assistance?: string }[];
  relatedHabits: { id: string; title: string; reason: string; lastPracticeOn: string | null }[];
  validation?: {
    mode: "within_user";
    targetCount: number;
    practicePairs: number;
    decision: "insufficient" | "no_improvement" | "candidate";
    legacyMae: number | null;
    noPracticeMae: number | null;
    practiceMae: number | null;
  };
};

type ResearchAbility = {
  abilityCode: string;
  title: string;
  independentTaskCount: number;
  evidenceCount: number;
  scale: {
    scaleVersion: string;
    calibrationStatus: string;
    interval95: [number, number] | null;
  };
  researchEstimate: { theta: number | null; calibrationStatus: string };
};
type ResearchProjection = {
  status: "pending" | "insufficient" | "ready" | "failed";
  lastError?: string;
  output?: { abilities: ResearchAbility[] };
};
type VolatilityResearchProjection = {
  abilityCode: string;
  status: "pending" | "insufficient" | "ready" | "failed";
  reasonCodes?: string[];
  lastError?: string;
  output?: {
    lockedParameters?: { q?: number };
    distinctDays?: number;
    improvement?: [number, number] | null;
  };
};
type ContextResearch = {
  abilityCode: string;
  research: {
    jobId: string | null;
    status: string;
    reasonCodes: string[];
    longTerm: { theta: number; calibrationVersion: string; scaleVersion: string; modified: false } | null;
    context: { effectiveModel: "context" | "baseline"; causalClaim: false } | null;
    forecast: { targetFromMs: number } | null;
    score: { status: string; metrics: { targetsScored?: number } | null } | null;
  };
};
export type MeasurementEvidence = {
  evidenceGrade: "E0";
  evidenceGradeLabel: string;
  verifiedCompletedItems: number;
  observations: { status: string; itemsCorrect: number | null; totalItems: number }[];
  ability: { status: "not_estimated"; theta: null; populationPercentile: null };
  change: { status: "insufficient_evidence"; message: string };
  abilityModelVersion?: string;
  research?: ResearchProjection;
  volatilityResearch?: VolatilityResearchProjection[];
  contextResearch?: ContextResearch[];
};
type Mode = "summary" | "complete";
export type AbilityReadStatus = "loading" | "ready" | "failed";
type Snapshot = {
  userId: string;
  revision: number;
  abilities: AbilityScoreSummary[];
  detail: MeasurementEvidence | null;
};

export function useAbilityEvidence(userId: string, mode: Mode | null, comparisonKey: string | null = null) {
  const [revision, setRevision] = useState(0);
  const [home, setHome] = useState<Snapshot | null>(null);
  const [complete, setComplete] = useState<Snapshot | null>(null);
  const [request, setRequest] = useState<{
    userId: string;
    mode: Mode;
    revision: number;
    comparisonKey: string | null;
    status: AbilityReadStatus;
  } | null>(null);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);
  const snapshot = mode === "complete" ? complete : home;
  const current = snapshot?.userId === userId ? snapshot : null;
  const requestMode = mode === "summary" && current?.revision === revision ? null : mode;
  const comparison = requestMode === "complete" ? comparisonKey : null;

  useEffect(() => {
    const onVisible = () => { if (mode && document.visibilityState === "visible") refresh(); };
    window.addEventListener("stepmark-work-evidence-changed", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("stepmark-work-evidence-changed", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [mode, refresh]);

  useEffect(() => {
    if (!requestMode) return;
    const controller = new AbortController();
    const key = { userId, mode: requestMode, revision, comparisonKey: comparison };
    setRequest({ ...key, status: "loading" });

    const endpoint = requestMode === "summary"
      ? "/api/v1/measurement-evidence?view=summary"
      : `/api/v1/measurement-evidence${comparison ? `?comparisonKey=${encodeURIComponent(comparison)}` : ""}`;

    void fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401 && !controller.signal.aborted) {
          setHome(null);
          setComplete(null);
        }
        if (!response.ok) throw new Error("MEASUREMENT_EVIDENCE_UNAVAILABLE");
        if (requestMode === "complete") {
          const { abilities, ...detail } = await response.json() as MeasurementEvidence & {
            abilities: AbilityScoreSummary[];
          };
          if (!controller.signal.aborted) setComplete({ userId, revision, abilities, detail });
        } else {
          const { abilities } = await response.json() as { abilities: AbilityScoreSummary[] };
          if (!controller.signal.aborted) setHome({ userId, revision, abilities, detail: null });
        }
        if (!controller.signal.aborted) setRequest({ ...key, status: "ready" });
      })
      .catch(() => {
        if (!controller.signal.aborted) setRequest({ ...key, status: "failed" });
      });
    return () => controller.abort();
  }, [requestMode, revision, userId, comparison]);

  const status = !requestMode
    ? "ready"
    : request?.userId === userId && request.mode === requestMode && request.revision === revision && request.comparisonKey === comparison
      ? request.status
      : "loading";
  const updating = current?.abilities.some((ability) => ability.updating);
  useEffect(() => {
    if (!mode || !updating || status !== "ready") return;
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "visible") refresh();
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [mode, revision, status, updating, refresh]);

  return {
    abilities: current?.abilities ?? null,
    detail: current?.detail ?? null,
    status,
    refresh
  };
}
