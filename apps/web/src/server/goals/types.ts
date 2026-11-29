/**
 * Transaction-scoped goal persistence types.
 *
 * Goal writes always run inside a Prisma transaction. The delegate surface is
 * intentionally structural so the same business logic can be exercised with
 * in-memory transaction fakes without opening a database connection.
 */
export type GoalDelegate = {
  findFirst(args: any): Promise<any>;
  findMany(args: any): Promise<any[]>;
  create(args: any): Promise<any>;
  update(args: any): Promise<any>;
  count?(args: any): Promise<number>;
};

export type GoalTx = {
  $queryRaw<T>(template: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  goal: GoalDelegate;
  goalStage: GoalDelegate;
  goalProgressEvidence: GoalDelegate;
  goalPlanRevision: Pick<GoalDelegate, "create" | "findMany">;
  goalLink: Pick<GoalDelegate, "findFirst" | "create"> & {
    delete?(args: { where: Record<string, unknown> }): Promise<any>;
  };
  auditLog: Pick<GoalDelegate, "create">;
  habit?: Pick<GoalDelegate, "findFirst">;
  workEvidence?: Pick<GoalDelegate, "findFirst">;
  abilityEstimate?: Pick<GoalDelegate, "findFirst">;
};

export type GoalStageDraft = {
  stageKey: string;
  title: string;
  objective?: string | undefined;
  content?: string | undefined;
  completionCriterion: string;
  dependsOn?: string[] | undefined;
  estimatedMinutes?: number | undefined;
  weight?: number | undefined;
};

export type GoalCreateRequest = {
  title: string;
  description?: string | null;
  goalType: string;
  progressMode: string;
  status?: "PENDING" | "ACTIVE";
  completionCriterion?: string | null;
  quantityTotal?: number | null;
  quantityUnit?: string | null;
  dueDate?: string | null;
  stages?: GoalStageDraft[] | null;
};

export type GoalProgressRequest = {
  goalId: string;
  stageId?: string | null;
  requestId: string;
  messageDigest: string;
  kind: string;
  quote: string;
  content?: string | null;
  progressValue?: number | null;
  progressKind?: "absolute" | "delta" | null;
  understandingLevel?: number | null;
  issueText?: string | null;
  occurredAt?: Date | null;
  timePrecision?: string | null;
  aiSummary?: string | null;
  modelId?: string | null;
  source: string;
};

export type GoalEvidencePatchRequest = {
  expectedRevision: number;
  progressValue?: number | null | undefined;
  progressKind?: "absolute" | "delta" | null | undefined;
  understandingLevel?: number | null | undefined;
  issueText?: string | null | undefined;
  content?: string | null | undefined;
  withdraw?: boolean | undefined;
};
