CREATE TYPE "ModelStatus" AS ENUM ('RESEARCH', 'SHADOW', 'ACTIVE', 'RETIRED');
CREATE TYPE "ParameterStatus" AS ENUM ('CANDIDATE', 'ACTIVE', 'REJECTED', 'SUPERSEDED', 'PENDING_REFIT');
CREATE TYPE "ValidationDecision" AS ENUM ('ADOPT', 'REJECT', 'INCONCLUSIVE', 'ROLLBACK');

CREATE TABLE "ModelVersion" (
  "id" UUID NOT NULL,
  "code" VARCHAR(80) NOT NULL,
  "version" VARCHAR(40) NOT NULL,
  "kind" VARCHAR(24) NOT NULL,
  "status" "ModelStatus" NOT NULL DEFAULT 'RESEARCH',
  "config" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ModelVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ModelVersion_code_version_key" ON "ModelVersion"("code", "version");

CREATE TABLE "PersonalModelParameter" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "scopeType" VARCHAR(16) NOT NULL,
  "scopeId" VARCHAR(80) NOT NULL DEFAULT '',
  "modelVersionId" UUID NOT NULL,
  "parameterKey" VARCHAR(40) NOT NULL,
  "value" DOUBLE PRECISION NOT NULL,
  "priorMean" DOUBLE PRECISION,
  "priorSd" DOUBLE PRECISION,
  "posteriorSd" DOUBLE PRECISION,
  "evidenceCount" INTEGER NOT NULL DEFAULT 0,
  "fittedThrough" TIMESTAMP(3),
  "status" "ParameterStatus" NOT NULL DEFAULT 'CANDIDATE',
  "reason" VARCHAR(500) NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PersonalModelParameter_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PersonalModelParameter_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PersonalModelParameter_modelVersionId_fkey" FOREIGN KEY ("modelVersionId") REFERENCES "ModelVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "PersonalModelParameter_userId_scopeType_scopeId_modelVersionId_parameterKey_status_key"
  ON "PersonalModelParameter"("userId", "scopeType", "scopeId", "modelVersionId", "parameterKey", "status");
CREATE INDEX "PersonalModelParameter_userId_scopeType_scopeId_status_idx"
  ON "PersonalModelParameter"("userId", "scopeType", "scopeId", "status");

CREATE TABLE "QuantStateSnapshot" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "subjectType" VARCHAR(16) NOT NULL,
  "subjectId" VARCHAR(80) NOT NULL,
  "modelVersionId" UUID NOT NULL,
  "state" JSONB NOT NULL,
  "evidenceThrough" TIMESTAMP(3),
  "calculatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "staleAt" TIMESTAMP(3),
  CONSTRAINT "QuantStateSnapshot_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "QuantStateSnapshot_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "QuantStateSnapshot_modelVersionId_fkey" FOREIGN KEY ("modelVersionId") REFERENCES "ModelVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "QuantStateSnapshot_userId_subjectType_subjectId_calculatedAt_idx"
  ON "QuantStateSnapshot"("userId", "subjectType", "subjectId", "calculatedAt");

CREATE TABLE "ModelValidationRun" (
  "id" UUID NOT NULL,
  "userId" UUID,
  "subjectType" VARCHAR(16) NOT NULL,
  "subjectId" VARCHAR(80) NOT NULL DEFAULT '',
  "candidateModelVersionId" UUID NOT NULL,
  "baselineModelVersionId" UUID NOT NULL,
  "trainFrom" TIMESTAMP(3),
  "trainThrough" TIMESTAMP(3),
  "testFrom" TIMESTAMP(3),
  "testThrough" TIMESTAMP(3),
  "metrics" JSONB NOT NULL,
  "decision" "ValidationDecision" NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "rollbackModelVersionId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ModelValidationRun_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ModelValidationRun_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ModelValidationRun_candidateModelVersionId_fkey" FOREIGN KEY ("candidateModelVersionId") REFERENCES "ModelVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ModelValidationRun_baselineModelVersionId_fkey" FOREIGN KEY ("baselineModelVersionId") REFERENCES "ModelVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ModelValidationRun_rollbackModelVersionId_fkey" FOREIGN KEY ("rollbackModelVersionId") REFERENCES "ModelVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "ModelValidationRun_userId_subjectType_subjectId_createdAt_idx"
  ON "ModelValidationRun"("userId", "subjectType", "subjectId", "createdAt");
