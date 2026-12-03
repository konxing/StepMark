-- Voluntary context attached to an existing owner-scoped independent work observation.
-- Units, source, consent and report time remain inside the versioned application DTO.
ALTER TABLE "WorkEvidence" ADD COLUMN "context" JSONB;
