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
  currentStageTitle?: string | null;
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
