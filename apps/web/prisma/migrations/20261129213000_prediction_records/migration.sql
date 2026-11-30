-- Forward prediction records: written before the target window's outcome exists.
CREATE TABLE "PredictionRecord" (
  "id" TEXT NOT NULL,
  "userId" UUID NOT NULL,
  "subjectType" VARCHAR(16) NOT NULL,
  "subjectId" VARCHAR(80) NOT NULL,
  "targetDefinition" VARCHAR(80) NOT NULL,
  "modelCode" VARCHAR(40) NOT NULL,
  "parameterVersion" VARCHAR(80) NOT NULL,
  "inputRevision" INTEGER NOT NULL DEFAULT 0,
  "predictedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "targetFrom" TIMESTAMP(3) NOT NULL,
  "targetThrough" TIMESTAMP(3) NOT NULL,
  "distribution" JSONB NOT NULL,
  "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  "realizedLevel" INTEGER,
  "ordinalLogLoss" DOUBLE PRECISION,
  "outcomeEvidenceId" VARCHAR(80),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PredictionRecord_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PredictionRecord_userId_subjectType_subjectId_targetThrough_idx"
  ON "PredictionRecord"("userId", "subjectType", "subjectId", "targetThrough");
CREATE INDEX "PredictionRecord_status_targetThrough_idx"
  ON "PredictionRecord"("status", "targetThrough");
ALTER TABLE "PredictionRecord" ADD CONSTRAINT "PredictionRecord_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
