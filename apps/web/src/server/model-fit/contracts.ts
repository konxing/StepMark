import type { ModelFitJob, Prisma, PrismaClient } from "@/generated/prisma/client";

export type FitRequestSource =
  | "new_evidence" | "correction" | "ai_request" | "error_drift" | "assistant_decision"
  | "hierarchical_request" | "ability_context_request" | "learning_dual_request"
  | "intervention_request";

export type FitJobFence = {
  jobId: string;
  leaseToken: string;
  attempt: number;
  /** Present for a claimed queue attempt. Legacy direct callers may omit it. */
  requestedRevision?: number;
  computeThreads?: number;
  consentScope?: "persistent" | "one_shot" | null;
  signal?: AbortSignal;
};

export type ResearchJobInput = {
  userId: string;
  subjectType: string;
  subjectId: string;
  /** Transitional alias consumed by the existing B06 service. */
  abilityCode: string;
  jobType: string;
  modelCode: string;
  jobId: string;
  asOfMs: number;
  requestedRevision: number;
  inputPayload: unknown;
  requestSource?: string;
};
export type AbilityResearchJobInput = ResearchJobInput;
export type ResearchRunner = (db: PrismaClient, input: ResearchJobInput, fence: FitJobFence) => Promise<unknown>;

export type ResearchJobReceipt = Readonly<{
  jobId: string;
  status: string;
  merged: boolean;
  jobRevision: number;
  deduplicated?: true;
}>;

export type ProcessJobsSummary = {
  recovered: number;
  claimed: number;
  completed: number;
  failed: number;
  skipped: number;
};

export type SchedulerOptions = {
  now?: Date;
  batchSize?: number;
  jobConcurrency?: number;
  computeThreads?: number;
  fitTimeoutMs?: number;
  leaseRenewIntervalMs?: number;
  cancelPollIntervalMs?: number;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
};

export type QueueJob = Pick<
  ModelFitJob,
  "id" | "userId" | "subjectType" | "subjectId" | "jobType" | "modelCode" | "attempts" |
  "requestedRevision" | "cancelRequestedAt" | "consentScope" | "inputPayload" | "requestSource"
>;
export type JobLease = { id: string; status: "CLAIMED"; attempts: number; leaseToken: string };
export type ClaimedJob = Readonly<{ job: QueueJob; lease: JobLease }>;
export type QueueAttempt = Readonly<{
  db: PrismaClient;
  job: QueueJob;
  fence: FitJobFence & { requestedRevision: number; signal: AbortSignal };
}>;

type JobResultData = Pick<
  Prisma.ModelFitJobUpdateManyMutationInput,
  "result" | "requestText" | "responseText" | "requestHash" | "responseHash" | "evidenceRevisionHash" |
  "inputRevisionText" | "modelVersion" | "parameterVersion" | "engineVersion" | "engineSha256" |
  "protocolVersion" | "schemaVersion"
>;

export type JobCompletion = {
  data: JobResultData;
  requireJobIdentity?: true;
  authorizedOwner?: Prisma.UserWhereInput;
  commit?: () => Promise<{ count: number }>;
};
export type PreparedJob = {
  run: (asOf: Date) => Promise<unknown>;
  completion: (value: unknown, now: Date) => JobCompletion;
  verifyAfterConflict?: () => Promise<void>;
};

export type JobHandler = Readonly<{
  matches: (job: QueueJob) => boolean;
  available: boolean;
  dailyLimit?: { jobTypes: readonly string[]; max: number };
  commitsDuringRun?: boolean;
  keepResultOnRequeue?: boolean;
  prepare: (attempt: QueueAttempt) => PreparedJob | Promise<PreparedJob>;
  terminalStatus?: (error: unknown) => "CANCELLED" | "SKIPPED" | undefined;
  deferUntil?: (error: unknown, now: Date) => Date | undefined;
}>;

export type JobRegistry = ReadonlyMap<string, JobHandler>;

export function findJobHandler(registry: JobRegistry, job: QueueJob): JobHandler | undefined {
  const handler = registry.get(job.jobType);
  return handler?.matches(job) ? handler : undefined;
}
