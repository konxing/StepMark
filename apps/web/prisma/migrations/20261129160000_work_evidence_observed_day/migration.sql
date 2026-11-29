-- Unknown action dates in earlier chat reports must remain unknown.
ALTER TABLE "WorkEvidence" ADD COLUMN "observedOn" DATE;
