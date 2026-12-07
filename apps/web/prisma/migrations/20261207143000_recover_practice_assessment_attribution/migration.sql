-- The previous migration treated all practice links as metadata edits.
-- Replay only conflicting assessments and explicit attribution changes supported by the edit history.
WITH legacy_links AS (
  SELECT w.id, w."userId", w.domain, w.revision, w."observedOn", w."reportDay", w."context",
    COALESCE(w."assessmentRevision", w.revision) AS old_material_revision,
    CASE w."context"#>>'{practice,assistance}'
      WHEN 'independent_claimed' THEN 'independent'
      ELSE w."context"#>>'{practice,assistance}'
    END AS practice_assistance,
    w."context"#>>'{assessmentAttribution,assistance}' AS declared_assistance,
    w."context"#>'{assessmentAttribution,contribution}' AS declared_contribution,
    link.revision AS link_revision,
    direct_edit.revision AS direct_revision, direct_edit.assistance AS direct_assistance,
    contribution_edit.contribution AS direct_contribution
  FROM "WorkEvidence" w
  JOIN "User" owner ON owner.id = w."userId" AND owner."deletedAt" IS NULL
  JOIN LATERAL (
    SELECT max((a.details->>'revision')::bigint) AS revision FROM "AuditLog" a
    WHERE a."userId" = w."userId" AND a.subject = w.id::text AND a.action = 'work_evidence.practice_link'
      AND a.details->>'practiceId' = w."context"#>>'{practice,id}' AND a.details->>'revision' ~ '^[0-9]{1,10}$'
  ) link ON link.revision <= w.revision
  LEFT JOIN LATERAL (
    SELECT (a.details->>'revision')::bigint AS revision, a.details#>>'{next,assistanceLevel}' AS assistance
    FROM "AuditLog" a
    WHERE a."userId" = w."userId" AND a.subject = w.id::text AND a.action = 'work_evidence.correct'
      AND a.details#>>'{next,assistanceLevel}' IN ('independent', 'tool_assisted', 'ai_assisted', 'delegated', 'unknown')
      AND a.details->>'revision' ~ '^[0-9]{1,10}$'
    ORDER BY revision DESC, a.id DESC LIMIT 1
  ) direct_edit ON true
  LEFT JOIN LATERAL (
    SELECT a.details#>'{next,independentContribution}' AS contribution FROM "AuditLog" a
    WHERE a."userId" = w."userId" AND a.subject = w.id::text AND a.action = 'work_evidence.correct'
      AND jsonb_typeof(a.details#>'{next,independentContribution}') = 'boolean' AND a.details->>'revision' ~ '^[0-9]{1,10}$'
    ORDER BY (a.details->>'revision')::bigint DESC, a.id DESC LIMIT 1
  ) contribution_edit ON true
  WHERE w.rubric IN ('reported-action-v1', 'reported-action-v2') AND w."reviewStatus" <> 'rejected'
    AND w."context"->>'format' = 'assistant-growth-v1' AND w."context"#>>'{practice,source}' = 'self_report'
    AND w."context"#>>'{practice,assistance}' IN ('independent_claimed', 'tool_assisted', 'ai_assisted', 'delegated')
), applicable AS (
  SELECT legacy_links.*,
    CASE WHEN direct_revision > link_revision THEN COALESCE(declared_assistance, direct_assistance)
      WHEN declared_assistance IS NULL OR direct_revision < link_revision THEN practice_assistance
      ELSE declared_assistance END AS assistance,
    COALESCE(declared_contribution, direct_contribution) AS contribution
  FROM legacy_links
), active_grades AS (
  SELECT source.id AS source_id, grade."abilityCode", grade."assistanceLevel"
  FROM applicable source JOIN "WorkEvidence" grade ON grade."userId" = source."userId"
    AND grade.rubric = 'natural-ability-v1' AND grade."reviewStatus" = 'ai_reviewed'
    AND grade."context"->'sourceRefs' @> jsonb_build_array(jsonb_build_object(
      'evidenceId', source.id::text, 'revision', source.old_material_revision))
), active_practices AS (
  SELECT source.id AS source_id, event."context"->>'assistance' AS assistance
  FROM applicable source JOIN "Habit" habit ON habit."userId" = source."userId"
  JOIN "HabitEvent" event ON event."habitId" = habit.id AND event.eligible AND event.completed AND event."outcomeState" = 'DONE'
    AND event."context"->>'kind' = 'ability_practice'
    AND event."context"#>>'{sourceRef,evidenceId}' = source.id::text
    AND event."context"#>>'{sourceRef,revision}' = source.old_material_revision::text
    AND event."context"->>'eventRevision' = event.revision::text
), corrected AS (
  UPDATE "WorkEvidence" w
  SET revision = w.revision + 1, "assessmentRevision" = NULL,
    "context" = jsonb_set(w."context", '{assessmentAttribution}', jsonb_strip_nulls(
      jsonb_build_object('assistance', source.assistance, 'contribution', source.contribution)))
  FROM applicable source
  WHERE w.id = source.id AND w.revision = source.revision AND (
    COALESCE(source.declared_assistance, source.practice_assistance) <> source.assistance
    OR source.declared_contribution IS DISTINCT FROM source.contribution
    OR EXISTS (SELECT 1 FROM active_grades grade WHERE grade.source_id = source.id
      AND (grade."assistanceLevel" <> source.assistance OR source.contribution = 'false'::jsonb))
    OR EXISTS (SELECT 1 FROM active_practices practice WHERE practice.source_id = source.id
      AND (practice.assistance <> source.assistance OR source.contribution = 'false'::jsonb))
  )
  RETURNING w.id, w."userId", w.revision, w.domain, w."context", w."observedOn", w."reportDay", source.assistance
), affected_abilities AS (
  SELECT DISTINCT source."userId", grade."abilityCode"
  FROM corrected source JOIN active_grades grade ON grade.source_id = source.id
  UNION
  SELECT DISTINCT source."userId", substr(association."constructCode", length('ability.') + 1)
  FROM corrected source JOIN active_practices practice ON practice.source_id = source.id
  JOIN "Habit" habit ON habit."userId" = source."userId"
  JOIN "HabitAssociation" association ON association."habitId" = habit.id AND association."constructCode" LIKE 'ability.%'
), cancelled AS (
  UPDATE "ModelFitJob" job
  SET status = CASE WHEN job.status = 'CLAIMED' THEN job.status ELSE 'CANCELLED'::"ModelFitJobStatus" END,
    "cancelRequestedAt" = CASE WHEN job.status = 'CLAIMED' THEN COALESCE(job."cancelRequestedAt", CURRENT_TIMESTAMP) ELSE NULL END,
    "lastError" = CASE WHEN job.status = 'CLAIMED' THEN job."lastError" ELSE 'ability_assessment_source_changed' END,
    "notBefore" = NULL, "updatedAt" = CURRENT_TIMESTAMP
  FROM corrected source
  WHERE job."userId" = source."userId" AND job."subjectId" = source.id::text AND job."subjectType" = 'work_evidence'
    AND job."jobType" = 'natural_ability_review' AND job."modelCode" = 'natural-ability-review-v1'
    AND job."requestedRevision" < source.revision AND (job.status IN ('PENDING','CLAIMED')
      OR (job.status = 'SKIPPED' AND job."lastError" = 'ABILITY_ASSESSMENT_AWAITING_CAPACITY'))
), recorded AS (
  INSERT INTO "AuditLog" (id, "userId", action, subject, details)
  SELECT gen_random_uuid(), "userId", 'work_evidence.assessment_attribution_recovery', id::text,
    jsonb_build_object('revision', revision, 'assistance', assistance)
  FROM corrected
), replayed AS (
  INSERT INTO "ModelFitJob" (id, "userId", "subjectType", "subjectId", "modelCode", "jobType", "dedupeKey", status,
    "requestSource", priority, "requestedRevision", "lastError", "inputPayload", "updatedAt")
  SELECT gen_random_uuid(), "userId", 'ability', "abilityCode", 'ability-growth-index-v1', 'ability_state_update',
    'ability-growth:1:' || "userId" || ':' || "abilityCode", 'SKIPPED', 'correction', 1, 1,
    'ABILITY_GROWTH_AWAITING_CAPACITY', '{"modelVersion":"1"}'::jsonb, CURRENT_TIMESTAMP
  FROM affected_abilities
  WHERE "abilityCode" IN ('thinking','expression','observation','prediction','learning_memory','metacognition',
    'goal_execution','creativity','emotion_regulation','collaboration')
  ON CONFLICT ("dedupeKey") DO UPDATE SET "requestedRevision" = "ModelFitJob"."requestedRevision" + 1, status = 'SKIPPED',
    attempts = 0, "requestSource" = 'correction', "lastError" = 'ABILITY_GROWTH_AWAITING_CAPACITY',
    "claimExpiresAt" = NULL, "leaseToken" = NULL, "cancelRequestedAt" = NULL, "notBefore" = NULL, "updatedAt" = CURRENT_TIMESTAMP
)
INSERT INTO "ModelFitJob" (id, "userId", "subjectType", "subjectId", "modelCode", "jobType", "dedupeKey", status,
  "requestSource", "requestedRevision", "lastError", "inputPayload", "updatedAt")
SELECT gen_random_uuid(), source."userId", 'work_evidence', source.id::text, 'natural-ability-review-v1',
  'natural_ability_review', 'natural-ability-review-v1:' || source."userId" || ':' || source.id || ':' || source.revision,
  'SKIPPED', 'correction', source.revision, 'ABILITY_ASSESSMENT_AWAITING_CAPACITY',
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
FROM corrected source
WHERE source.assistance <> 'delegated' AND source."context"#>>'{assessmentAttribution,contribution}' IS DISTINCT FROM 'false'
  AND to_char(source."observedOn", 'YYYY-MM-DD') <= source."reportDay"
ON CONFLICT ("dedupeKey") DO NOTHING;
