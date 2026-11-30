-- Revocable continuous authorization for background AI parameter adaptation.
ALTER TABLE "User"
  ADD COLUMN "personalModelAiConsentAt" TIMESTAMP(3),
  ADD COLUMN "personalModelAiConsentRevokedAt" TIMESTAMP(3),
  ADD COLUMN "personalModelAiConsentVersion" VARCHAR(20);
