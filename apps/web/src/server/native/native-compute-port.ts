export type NativeExecutionControl = Readonly<{
  timeoutMs: number;
  maxThreads: number;
  memoryBudgetMb: number;
  signal?: AbortSignal;
}>;

export type NativeResourceUsage = Readonly<{
  peakRssBytes: number | null;
  /** Windows Job aggregate private commit high-water mark for the process lifetime. */
  peakJobCommitBytes?: number | null;
  cpuTimeSeconds: number | null;
  source: "windows-job-object" | "linux-procfs" | "unavailable";
}>;

export type NativeExecutionTrace = Readonly<{
  requestText: string;
  requestHash: string;
  responseText: string;
  responseHash: string;
  engineVersion: string;
  engineSha256: string;
  protocolVersion: number;
  schemaVersion: number | null;
  startedAt: string;
  finishedAt: string;
  resourceUsage: NativeResourceUsage;
}>;

export interface NativeComputePort<Request, Result> {
  describe(): Promise<unknown>;
  run(
    request: Request,
    control: NativeExecutionControl
  ): Promise<Readonly<{ result: Result; trace: NativeExecutionTrace }>>;
}
