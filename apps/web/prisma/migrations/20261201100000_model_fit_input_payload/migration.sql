-- Versioned, non-sensitive research input captured before a Worker claim.
ALTER TABLE "ModelFitJob" ADD COLUMN "inputPayload" JSONB;
