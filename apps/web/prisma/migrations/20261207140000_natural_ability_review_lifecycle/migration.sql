ALTER TABLE "WorkEvidence" ADD COLUMN "assessmentRevision" INTEGER;

-- Restore the material version before consecutive metadata-only edits.
WITH RECURSIVE metadata_edits AS (
  SELECT DISTINCT "userId", "subject", "details"->>'revision' AS revision
  FROM "AuditLog"
  WHERE "action" IN ('work_evidence.context_confirm', 'work_evidence.practice_link')
), unchanged AS (
  SELECT w."userId", w.id, w.revision AS material_revision
  FROM "WorkEvidence" w
  JOIN metadata_edits a ON a."userId" = w."userId" AND a."subject" = w.id::text AND a.revision = w.revision::text
  WHERE w."rubric" IN ('reported-action-v1', 'reported-action-v2') AND w.revision > 0
  UNION ALL
  SELECT u."userId", u.id, u.material_revision - 1
  FROM unchanged u JOIN metadata_edits a ON a."userId" = u."userId" AND a."subject" = u.id::text
    AND a.revision = u.material_revision::text
  WHERE u.material_revision > 0
), restored AS (
  UPDATE "WorkEvidence" w SET "assessmentRevision" = tail.material_revision
  FROM (SELECT id, min(material_revision) AS material_revision FROM unchanged GROUP BY id) tail
  WHERE w.id = tail.id AND tail.material_revision < w.revision
  RETURNING w.id, w."userId", w."assessmentRevision"
), touched AS (
  SELECT DISTINCT w."userId", grade."abilityCode"
  FROM restored w JOIN "WorkEvidence" grade ON grade."userId" = w."userId"
    AND grade."rubric" = 'natural-ability-v1' AND grade."reviewStatus" = 'ai_reviewed'
    AND grade."context"->'sourceRefs' @> jsonb_build_array(jsonb_build_object('evidenceId', w.id::text, 'revision', w."assessmentRevision"))
  UNION
  SELECT DISTINCT w."userId", replace(a."constructCode", 'ability.', '')
  FROM restored w JOIN "Habit" h ON h."userId" = w."userId"
  JOIN "HabitEvent" e ON e."habitId" = h.id AND e."context"#>>'{sourceRef,evidenceId}' = w.id::text
    AND e."context"#>>'{sourceRef,revision}' = w."assessmentRevision"::text
  JOIN "HabitAssociation" a ON a."habitId" = h.id AND a."constructCode" LIKE 'ability.%'
)
INSERT INTO "ModelFitJob" ("id", "userId", "subjectType", "subjectId", "modelCode", "jobType", "dedupeKey",
  "status", "requestSource", "priority", "requestedRevision", "lastError", "inputPayload", "updatedAt")
SELECT gen_random_uuid(), "userId", 'ability', "abilityCode", 'ability-growth-index-v1', 'ability_state_update',
  'ability-growth:1:' || "userId" || ':' || "abilityCode", 'SKIPPED', 'correction', 1, 1,
  'ABILITY_GROWTH_AWAITING_CAPACITY', '{"modelVersion":"1"}'::jsonb, CURRENT_TIMESTAMP
FROM touched
WHERE "abilityCode" IN ('thinking','expression','observation','prediction','learning_memory','metacognition',
  'goal_execution','creativity','emotion_regulation','collaboration')
ON CONFLICT ("dedupeKey") DO UPDATE SET "requestedRevision" = "ModelFitJob"."requestedRevision" + 1,
  "status" = 'SKIPPED', "attempts" = 0, "requestSource" = 'correction', "lastError" = 'ABILITY_GROWTH_AWAITING_CAPACITY',
  "claimExpiresAt" = NULL, "leaseToken" = NULL, "cancelRequestedAt" = NULL, "notBefore" = NULL, "updatedAt" = CURRENT_TIMESTAMP;

-- Recover formerly timed-out assessments where the authorized material is still present.
INSERT INTO "ModelFitJob" ("id", "userId", "subjectType", "subjectId", "modelCode", "jobType", "dedupeKey", "status",
  "requestSource", "requestedRevision", "lastError", "inputPayload", "updatedAt")
SELECT gen_random_uuid(), source."userId", 'work_evidence', source.id::text, 'natural-ability-review-v1',
  'natural_ability_review', 'natural-ability-review-v1:' || source."userId" || ':' || source.id || ':' || source.material_revision,
  'SKIPPED', 'new_evidence', source.material_revision, 'ABILITY_ASSESSMENT_AWAITING_CAPACITY',
  jsonb_build_object('abilityCodes', CASE source.domain
    WHEN 'thinking' THEN ARRAY['thinking','metacognition','creativity']
    WHEN 'expression' THEN ARRAY['expression','collaboration']
    WHEN 'observation' THEN ARRAY['observation','metacognition']
    WHEN 'prediction' THEN ARRAY['prediction','metacognition']
    WHEN 'learning' THEN ARRAY['learning_memory','thinking','metacognition']
    WHEN 'creation' THEN ARRAY['creativity','goal_execution','thinking']
    WHEN 'collaboration' THEN ARRAY['collaboration','expression','emotion_regulation']
    WHEN 'direction' THEN ARRAY['goal_execution','emotion_regulation','metacognition','creativity']
    ELSE ARRAY[]::text[] END), CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT w."userId", w.id, w.domain, COALESCE(w."assessmentRevision", w.revision) AS material_revision
  FROM "AssistantAction" action
  JOIN "User" owner ON owner.id = action."userId" AND owner."deletedAt" IS NULL
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(action.result#>'{growthEvidence,entries}') = 'array'
    THEN action.result#>'{growthEvidence,entries}' ELSE '[]'::jsonb END) receipt
  JOIN "WorkEvidence" w ON w."userId" = owner.id AND w.id::text = receipt->>'id'
    AND COALESCE(w."assessmentRevision", w.revision)::text = receipt->>'revision'
  WHERE action.result#>>'{growthEvidence,reviewUnavailable}' = 'true'
    AND w."rubric" IN ('reported-action-v1','reported-action-v2') AND w."reviewStatus" <> 'rejected'
    AND w."observedOn" IS NOT NULL AND jsonb_typeof(w."context"->'materials') = 'array'
) source
ON CONFLICT ("dedupeKey") DO NOTHING;
