-- Preserve the explicitly reported occurrence day. Legacy dates cannot be
-- reconstructed reliably from UTC timestamps, so no records are backfilled.
ALTER TABLE "HabitReflection" ADD COLUMN "observedLocalDate" VARCHAR(10);
