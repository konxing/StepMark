-- Frequency flag for the single optional clarifying question.
ALTER TABLE "AssistantAction" ADD COLUMN "followUpAsked" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "AssistantAction_userId_followUpAsked_createdAt_idx"
  ON "AssistantAction"("userId", "followUpAsked", "createdAt");
