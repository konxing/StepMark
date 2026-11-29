-- Goal & plan system. New tables only; no changes to existing tables or data.
-- Written for later deployment review; NOT executed during this development phase.

CREATE TYPE "GoalStatus" AS ENUM ('PENDING', 'ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED', 'ARCHIVED');
CREATE TYPE "GoalStageStatus" AS ENUM ('PENDING', 'ACTIVE', 'COMPLETED', 'SKIPPED');

CREATE TABLE "Goal" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "title" VARCHAR(180) NOT NULL,
  "description" VARCHAR(1000),
  "goalType" VARCHAR(24) NOT NULL,
  "status" "GoalStatus" NOT NULL DEFAULT 'PENDING',
  "completionCriterion" VARCHAR(500),
  "progressMode" VARCHAR(24) NOT NULL,
  "quantityTotal" DOUBLE PRECISION,
  "quantityUnit" VARCHAR(40),
  "dueDate" DATE,
  "planVersion" INTEGER NOT NULL DEFAULT 1,
  "derivedProgress" JSONB,
  "currentStageId" UUID,
  "nextAction" VARCHAR(300),
  "revision" INTEGER NOT NULL DEFAULT 0,
  "archivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Goal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Goal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "Goal_userId_status_updatedAt_idx" ON "Goal"("userId", "status", "updatedAt");
CREATE UNIQUE INDEX "Goal_userId_active_title_key" ON "Goal"("userId", "title")
  WHERE "status" NOT IN ('CANCELLED', 'ARCHIVED');

CREATE TABLE "GoalStage" (
  "id" UUID NOT NULL,
  "goalId" UUID NOT NULL,
  "stageKey" VARCHAR(60) NOT NULL,
  "title" VARCHAR(180) NOT NULL,
  "objective" VARCHAR(500),
  "content" VARCHAR(800),
  "completionCriterion" VARCHAR(500),
  "dependsOn" JSONB NOT NULL,
  "estimatedMinutes" INTEGER,
  "weight" DOUBLE PRECISION,
  "status" "GoalStageStatus" NOT NULL DEFAULT 'PENDING',
  "orderIndex" INTEGER NOT NULL,
  "planVersion" INTEGER NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "GoalStage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalStage_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "GoalStage_goalId_planVersion_stageKey_key" ON "GoalStage"("goalId", "planVersion", "stageKey");
CREATE INDEX "GoalStage_goalId_orderIndex_idx" ON "GoalStage"("goalId", "orderIndex");

CREATE TABLE "GoalProgressEvidence" (
  "id" UUID NOT NULL,
  "goalId" UUID NOT NULL,
  "stageId" UUID,
  "userId" UUID NOT NULL,
  "requestId" UUID NOT NULL,
  "messageDigest" VARCHAR(64) NOT NULL,
  "kind" VARCHAR(40) NOT NULL,
  "quote" VARCHAR(600) NOT NULL,
  "content" VARCHAR(800),
  "progressValue" DOUBLE PRECISION,
  "progressKind" VARCHAR(16),
  "understandingLevel" INTEGER,
  "issueText" VARCHAR(500),
  "occurredAt" TIMESTAMP(3),
  "timePrecision" VARCHAR(16) NOT NULL DEFAULT 'unknown',
  "aiSummary" VARCHAR(500),
  "modelId" VARCHAR(100),
  "source" VARCHAR(30) NOT NULL,
  "reviewStatus" VARCHAR(24) NOT NULL DEFAULT 'active',
  "supersedesId" UUID,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoalProgressEvidence_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalProgressEvidence_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GoalProgressEvidence_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "GoalStage"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "GoalProgressEvidence_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GoalProgressEvidence_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "GoalProgressEvidence"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "GoalProgressEvidence_goalId_requestId_messageDigest_key" ON "GoalProgressEvidence"("goalId", "requestId", "messageDigest");
CREATE INDEX "GoalProgressEvidence_goalId_createdAt_id_idx" ON "GoalProgressEvidence"("goalId", "createdAt", "id");
CREATE INDEX "GoalProgressEvidence_goalId_reviewStatus_idx" ON "GoalProgressEvidence"("goalId", "reviewStatus");

CREATE TABLE "GoalPlanRevision" (
  "id" UUID NOT NULL,
  "goalId" UUID NOT NULL,
  "version" INTEGER NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "before" JSONB NOT NULL,
  "after" JSONB NOT NULL,
  "changedBy" VARCHAR(16) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoalPlanRevision_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalPlanRevision_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "GoalPlanRevision_goalId_version_key" ON "GoalPlanRevision"("goalId", "version");

CREATE TABLE "GoalLink" (
  "id" UUID NOT NULL,
  "goalId" UUID NOT NULL,
  "targetType" VARCHAR(24) NOT NULL,
  "targetId" VARCHAR(100) NOT NULL,
  "role" VARCHAR(24) NOT NULL DEFAULT 'supports',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GoalLink_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GoalLink_goalId_fkey" FOREIGN KEY ("goalId") REFERENCES "Goal"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "GoalLink_goalId_targetType_targetId_role_key" ON "GoalLink"("goalId", "targetType", "targetId", "role");
