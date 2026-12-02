DROP INDEX IF EXISTS "Task_constructCode_publishedAt_idx";

ALTER INDEX IF EXISTS "QuantStateSnapshot_userId_subjectType_subjectId_calculatedAt_id"
  RENAME TO "QuantStateSnapshot_userId_subjectType_subjectId_calculatedA_idx";
