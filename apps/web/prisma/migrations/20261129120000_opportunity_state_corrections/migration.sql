ALTER TABLE "HabitEventCorrection"
  ADD COLUMN "previousOutcomeState" "OpportunityState",
  ADD COLUMN "updatedOutcomeState" "OpportunityState",
  ADD COLUMN "contextTag" VARCHAR(80);

UPDATE "HabitEventCorrection"
SET "previousOutcomeState" = (CASE
  WHEN "previousEligible" AND "previousCompleted" THEN 'DONE'
  WHEN "previousEligible" AND NOT "previousCompleted" THEN 'MISSED'
  WHEN NOT "previousEligible" AND NOT "previousCompleted" THEN 'NO_CUE'
  ELSE 'UNKNOWN'
END)::"OpportunityState",
"updatedOutcomeState" = (CASE
  WHEN "updatedEligible" AND "updatedCompleted" THEN 'DONE'
  WHEN "updatedEligible" AND NOT "updatedCompleted" THEN 'MISSED'
  WHEN NOT "updatedEligible" AND NOT "updatedCompleted" THEN 'NO_CUE'
  ELSE 'UNKNOWN'
END)::"OpportunityState";
