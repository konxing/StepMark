-- Deferred personal model fitting: lightweight queue + append-only AI proposal audit.
-- New tables only; written for later deployment review and NOT executed in this phase.

CREATE TYPE "ModelFitJobStatus" AS ENUM ('PENDING', 'CLAIMED', 'DONE', 'FAILED', 'SKIPPED');

CREATE TABLE "ModelFitJob" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "subjectType" VARCHAR(16) NOT NULL,
  "subjectId" VARCHAR(80) NOT NULL,
  "modelCode" VARCHAR(40) NOT NULL,
  "requestSource" VARCHAR(24) NOT NULL,
  "dedupeKey" VARCHAR(200) NOT NULL,
  "status" "ModelFitJobStatus" NOT NULL DEFAULT 'PENDING',
  "priority" INTEGER NOT NULL DEFAULT 0,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "claimExpiresAt" TIMESTAMP(3),
  "lastError" VARCHAR(200),
  "result" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ModelFitJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ModelFitJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ModelFitJob_dedupeKey_key" ON "ModelFitJob"("dedupeKey");
CREATE INDEX "ModelFitJob_status_priority_createdAt_idx" ON "ModelFitJob"("status", "priority", "createdAt");
CREATE INDEX "ModelFitJob_userId_status_updatedAt_idx" ON "ModelFitJob"("userId", "status", "updatedAt");
CREATE INDEX "ModelFitJob_subjectType_subjectId_idx" ON "ModelFitJob"("subjectType", "subjectId");

CREATE TABLE "ModelFitProposal" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "jobId" UUID,
  "subjectType" VARCHAR(16) NOT NULL,
  "subjectId" VARCHAR(80) NOT NULL,
  "aiModelId" VARCHAR(100) NOT NULL,
  "promptVersion" VARCHAR(60) NOT NULL,
  "request" JSONB NOT NULL,
  "outcome" JSONB NOT NULL,
  "accepted" BOOLEAN NOT NULL,
  "durationMs" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ModelFitProposal_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ModelFitProposal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ModelFitProposal_userId_createdAt_idx" ON "ModelFitProposal"("userId", "createdAt");
CREATE INDEX "ModelFitProposal_jobId_idx" ON "ModelFitProposal"("jobId");
