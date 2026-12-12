export type AbilityCode = "thinking" | "expression" | "observation" | "prediction" |
  "learning_memory" | "metacognition" | "goal_execution" | "creativity" | "emotion_regulation" | "collaboration";

type AbilityScope = {
  label: string;
  rubricVersion: string;
  difficulty: string;
  assistance: string;
  referenceScope: string;
  assessmentProtocolId?: string;
  assessmentLabel?: string;
};

type AbilityTrack = {
  subdimension: string;
  label: string;
  score: number;
  performanceBase: number;
  pendingPractice: number;
  comparisonKey: string;
};

/** Next observation in this series only. This never contributes to a score. */
export type ForecastCheck = {
  version: "fixed-share-v1";
  count: number;
  supported: boolean;
  currentMae: number;
  lastMae: number;
  medianMae: number;
  bestSmoothingMae: number;
  combinedMae: number;
  next: number | null;
};

export type AbilityScoreSummary = {
  abilityCode: AbilityCode;
  title: string;
  scale: "0_100";
  overallScore: number | null;
  displayedTrack: (AbilityTrack & { assistance: string }) | null;
  scoreBasis?: { conditions: string; breakdown: string | null } | null;
  evidenceStatus: "insufficient" | "forming" | "established";
  stale: boolean;
  updating: boolean;
  coverage: { observed: number; required: number; labels: string[]; missingLabels: string[] };
  independentTaskCount: number;
  observedDayCount: number;
  lastPerformanceAt: string | null;
  weeklyTaskForms?: string[];
  weeklyDimensions?: string[];
  /** Only in details, for recent attempts contributing to a comparable weekly change. */
  weeklyMaterialNote?: string;
  /** Coverage of independent written tasks. Never a claim of transfer. */
  taskCoverageNote?: string;
  delta: { value: number | null; window: "7d"; comparable: boolean };
  trend?: { date: string; score: number }[];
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
    online?: ForecastCheck | null;
    matchedLabel?: string;
    targetCount: number;
    practicePairs: number;
    decision: "insufficient" | "no_improvement" | "candidate";
    legacyMae: number | null;
    noPracticeMae: number | null;
    practiceMae: number | null;
    lastComparableMae?: number | null;
    recentThreeMedianMae?: number | null;
    currentModelMae?: number | null;
    selectedMae?: number | null;
    admissionRuleVersion?: string | null;
  };
};
