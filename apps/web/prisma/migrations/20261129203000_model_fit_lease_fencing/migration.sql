-- ModelFitJob lease fencing, backoff, quota deferral and cancellation support.
ALTER TYPE "ModelFitJobStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

ALTER TABLE "ModelFitJob"
  ADD COLUMN "jobType" VARCHAR(24) NOT NULL DEFAULT 'fit',
  ADD COLUMN "leaseToken" VARCHAR(64),
  ADD COLUMN "notBefore" TIMESTAMP(3),
  ADD COLUMN "cancelRequestedAt" TIMESTAMP(3),
  ADD COLUMN "requestedRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "consentScope" VARCHAR(24);

DROP INDEX IF EXISTS "ModelFitJob_status_priority_createdAt_idx";
CREATE INDEX "ModelFitJob_status_notBefore_priority_createdAt_idx"
  ON "ModelFitJob"("status", "notBefore", "priority", "createdAt");
CREATE INDEX "ModelFitJob_claimExpiresAt_idx" ON "ModelFitJob"("claimExpiresAt");
