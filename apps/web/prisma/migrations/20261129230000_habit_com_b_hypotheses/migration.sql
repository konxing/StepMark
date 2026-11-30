-- Sourced COM-B hypotheses (coexisting rows; unknown is stored, never a zero).
CREATE TABLE "HabitComBHypothesis" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "habitId" UUID NOT NULL,
  "dimension" VARCHAR(16) NOT NULL,
  "state" VARCHAR(16) NOT NULL,
  "source" VARCHAR(16) NOT NULL,
  "evidenceRef" VARCHAR(120),
  "quote" VARCHAR(200),
  "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "HabitComBHypothesis_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "HabitComBHypothesis_userId_habitId_observedAt_idx"
  ON "HabitComBHypothesis"("userId", "habitId", "observedAt");
ALTER TABLE "HabitComBHypothesis" ADD CONSTRAINT "HabitComBHypothesis_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "HabitComBHypothesis" ADD CONSTRAINT "HabitComBHypothesis_habitId_fkey"
  FOREIGN KEY ("habitId") REFERENCES "Habit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
