CREATE TYPE "OpportunityState" AS ENUM ('DONE', 'MISSED', 'NO_CUE', 'UNKNOWN');

ALTER TABLE "HabitEvent"
  ADD COLUMN "outcomeState" "OpportunityState",
  ADD COLUMN "contextTag" VARCHAR(80);

UPDATE "HabitEvent"
SET "outcomeState" = (CASE
  WHEN "eligible" AND "completed" THEN 'DONE'
  WHEN "eligible" AND NOT "completed" THEN 'MISSED'
  WHEN NOT "eligible" AND NOT "completed" THEN 'NO_CUE'
  ELSE 'UNKNOWN'
END)::"OpportunityState";

CREATE INDEX "HabitEvent_habitId_outcomeState_occurredAt_idx"
  ON "HabitEvent"("habitId", "outcomeState", "occurredAt");

ALTER TABLE "HabitReflection"
  ADD COLUMN "sourceQuote" VARCHAR(600),
  ADD COLUMN "contextQuote" VARCHAR(600),
  ADD COLUMN "executionLevel" INTEGER,
  ADD COLUMN "timePrecision" VARCHAR(16) NOT NULL DEFAULT 'unknown',
  ADD COLUMN "reviewStatus" VARCHAR(24) NOT NULL DEFAULT 'provisional',
  ADD COLUMN "confidence" DOUBLE PRECISION,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "WorkEvidence"
  ADD COLUMN "abilityCode" VARCHAR(40),
  ADD COLUMN "subdimension" VARCHAR(80),
  ADD COLUMN "behaviorLevel" INTEGER,
  ADD COLUMN "assistanceLevel" VARCHAR(24) NOT NULL DEFAULT 'unknown',
  ADD COLUMN "independentContribution" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "taskDifficulty" VARCHAR(16) NOT NULL DEFAULT 'unknown',
  ADD COLUMN "reviewStatus" VARCHAR(24) NOT NULL DEFAULT 'provisional',
  ADD COLUMN "confidence" DOUBLE PRECISION,
  ADD COLUMN "timePrecision" VARCHAR(16) NOT NULL DEFAULT 'unknown',
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "WorkEvidence_userId_abilityCode_createdAt_idx"
  ON "WorkEvidence"("userId", "abilityCode", "createdAt");
