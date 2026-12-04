ALTER TABLE "GrowthPractice" ADD COLUMN "prediction" JSONB;

CREATE INDEX "WorkEvidence_user_observed_order_idx"
ON "WorkEvidence"("userId", "observedOn", "createdAt", "id");
