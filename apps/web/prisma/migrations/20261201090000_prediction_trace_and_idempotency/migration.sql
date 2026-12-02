ALTER TABLE "ModelFitJob"
  ADD COLUMN "requestText" TEXT,
  ADD COLUMN "responseText" TEXT,
  ADD COLUMN "requestHash" VARCHAR(64),
  ADD COLUMN "responseHash" VARCHAR(64),
  ADD COLUMN "evidenceRevisionHash" VARCHAR(64),
  ADD COLUMN "inputRevisionText" TEXT,
  ADD COLUMN "modelVersion" VARCHAR(80),
  ADD COLUMN "parameterVersion" VARCHAR(80),
  ADD COLUMN "engineVersion" VARCHAR(80),
  ADD COLUMN "engineSha256" VARCHAR(64),
  ADD COLUMN "protocolVersion" INTEGER,
  ADD COLUMN "schemaVersion" INTEGER;

ALTER TABLE "PredictionRecord"
  ADD COLUMN "modelVersion" VARCHAR(80),
  ADD COLUMN "engineVersion" VARCHAR(80),
  ADD COLUMN "predictionRole" VARCHAR(16),
  ADD COLUMN "issuanceKey" VARCHAR(64),
  ADD COLUMN "jobId" UUID,
  ADD COLUMN "inputHash" VARCHAR(64),
  ADD COLUMN "configHash" VARCHAR(64),
  ADD COLUMN "inputRevisionText" TEXT,
  ADD COLUMN "statusReason" VARCHAR(80),
  ADD COLUMN "resolvedAt" TIMESTAMP(3),
  ADD COLUMN "outcomeEvidenceRevision" INTEGER;

CREATE UNIQUE INDEX "PredictionRecord_issuanceKey_key"
  ON "PredictionRecord"("issuanceKey");
CREATE INDEX "PredictionRecord_outcomeEvidenceId_idx"
  ON "PredictionRecord"("outcomeEvidenceId");
