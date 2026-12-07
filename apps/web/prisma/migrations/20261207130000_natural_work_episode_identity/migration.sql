-- Restore separate episodes for saved reports that had the same wording.
-- Keep the original revisions and re-admit affected state calculations through the queue budget.
WITH changed_assessments AS (
  UPDATE "WorkEvidence" AS assessment
  SET "taskId" = COALESCE(source."taskId", 'work:' || source."id"::text),
      "context" = jsonb_set(assessment."context", '{episodeKey}',
        to_jsonb(COALESCE(source."taskId", 'work:' || source."id"::text)))
  FROM "WorkEvidence" AS source
  WHERE assessment."userId" = source."userId"
    AND source."rubric" IN ('reported-action-v1', 'reported-action-v2')
    AND assessment."reviewStatus" = 'ai_reviewed'
    AND assessment."context" ->> 'kind' = 'ability_assessment'
    AND assessment."context" #>> '{sourceRefs,0,evidenceId}' = source."id"::text
    AND assessment."context" #> '{sourceRefs,1}' IS NULL
    AND (assessment."taskId" IS DISTINCT FROM COALESCE(source."taskId", 'work:' || source."id"::text)
      OR assessment."context" ->> 'episodeKey' IS DISTINCT FROM COALESCE(source."taskId", 'work:' || source."id"::text))
  RETURNING assessment."userId"
), changed_practices AS (
  UPDATE "HabitEvent" AS event
  SET "context" = jsonb_set(event."context", '{episodeKey}',
    to_jsonb(COALESCE(source."taskId", 'work:' || source."id"::text)))
  FROM "Habit" AS habit, "WorkEvidence" AS source
  WHERE event."habitId" = habit."id" AND habit."userId" = source."userId"
    AND source."rubric" IN ('reported-action-v1', 'reported-action-v2')
    AND event."context" ->> 'kind' = 'ability_practice'
    AND event."context" #>> '{sourceRef,evidenceId}' = source."id"::text
    AND event."context" ->> 'episodeKey' IS DISTINCT FROM COALESCE(source."taskId", 'work:' || source."id"::text)
  RETURNING habit."userId"
), changed_owners AS (
  SELECT "userId" FROM changed_assessments
  UNION
  SELECT "userId" FROM changed_practices
)
UPDATE "ModelFitJob" AS job
SET "requestSource" = 'correction', "status" = 'SKIPPED',
    "requestedRevision" = job."requestedRevision" + 1,
    "attempts" = 0, "leaseToken" = NULL, "claimExpiresAt" = NULL,
    "cancelRequestedAt" = NULL, "notBefore" = NULL,
    "lastError" = 'ABILITY_GROWTH_AWAITING_CAPACITY', "updatedAt" = CURRENT_TIMESTAMP
FROM changed_owners AS affected, "User" AS owner
WHERE job."userId" = affected."userId" AND owner."id" = affected."userId" AND owner."deletedAt" IS NULL
  AND job."subjectType" = 'ability' AND job."jobType" = 'ability_state_update'
  AND job."modelCode" = 'ability-growth-index-v1' AND job."dedupeKey" LIKE 'ability-growth:1:%';
