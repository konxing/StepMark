-- A result-only follow-up could invalidate a prior assessment while the former
-- foreground evaluator returned an empty result from the short follow-up alone.
WITH enriched_sources AS (
  SELECT DISTINCT source."userId", source.id, source.domain,
    COALESCE(source."assessmentRevision", source.revision) AS material_revision
  FROM "AuditLog" AS enrichment
  JOIN "WorkEvidence" AS source ON source."userId" = enrichment."userId" AND source.id::text = enrichment.subject
    AND COALESCE(source."assessmentRevision", source.revision)::text = enrichment.details->>'revision'
  JOIN "User" AS owner ON owner.id = source."userId" AND owner."deletedAt" IS NULL
  WHERE enrichment.action = 'work_evidence.enrich' AND enrichment.details->>'source' = 'assistant'
    AND enrichment.details->'fields' @> '["outcomeQuote"]'::jsonb
    AND source."rubric" IN ('reported-action-v1', 'reported-action-v2') AND source."reviewStatus" <> 'rejected'
    AND source."observedOn" IS NOT NULL AND to_char(source."observedOn", 'YYYY-MM-DD') <= source."reportDay"
    AND source."outcomeQuote" IS NOT NULL AND source."context"->>'format' = 'assistant-growth-v1'
    AND COALESCE(source."context"#>>'{assessmentAttribution,assistance}',
      source."context"#>>'{practice,assistance}') IS DISTINCT FROM 'delegated'
    AND source."context"#>>'{assessmentAttribution,contribution}' IS DISTINCT FROM 'false'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(source."context"->'materials') = 'array'
        THEN source."context"->'materials' ELSE '[]'::jsonb END) AS clip(value)
      WHERE jsonb_typeof(clip.value) = 'string' AND char_length(btrim(clip.value #>> '{}')) BETWEEN 2 AND 180
    )
), missing_assessments AS (
  SELECT source.* FROM enriched_sources AS source
  WHERE EXISTS (
    SELECT 1 FROM "WorkEvidence" AS old_grade
    WHERE old_grade."userId" = source."userId" AND old_grade.rubric = 'natural-ability-v1'
      AND old_grade."reviewStatus" = 'ai_reviewed' AND old_grade."behaviorLevel" BETWEEN 0 AND 4
      AND old_grade."context"->>'kind' = 'ability_assessment'
      AND old_grade."context"#>>'{sourceRefs,0,evidenceId}' = source.id::text
      AND old_grade."context"#>'{sourceRefs,1}' IS NULL
      AND jsonb_typeof(old_grade."context"#>'{sourceRefs,0,revision}') = 'number'
      AND old_grade."context"#>'{sourceRefs,0,revision}' < to_jsonb(source.material_revision)
  ) AND NOT EXISTS (
    SELECT 1 FROM "WorkEvidence" AS current_grade
    WHERE current_grade."userId" = source."userId" AND current_grade.rubric = 'natural-ability-v1'
      AND current_grade."context"->>'kind' = 'ability_assessment'
      -- A current assessment that the user explicitly rejected also blocks recovery.
      AND current_grade."context"->'sourceRefs' @> jsonb_build_array(
        jsonb_build_object('evidenceId', source.id::text, 'revision', source.material_revision))
  )
)
INSERT INTO "ModelFitJob" ("id", "userId", "subjectType", "subjectId", "modelCode", "jobType", "dedupeKey", "status",
  "requestSource", "requestedRevision", "lastError", "inputPayload", "updatedAt")
SELECT gen_random_uuid(), source."userId", 'work_evidence', source.id::text, 'natural-ability-review-v1',
  'natural_ability_review', 'natural-ability-review-v1:' || source."userId" || ':' || source.id || ':' || source.material_revision,
  'SKIPPED', 'correction', source.material_revision, 'ABILITY_ASSESSMENT_AWAITING_CAPACITY',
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
FROM missing_assessments AS source
ON CONFLICT ("dedupeKey") DO NOTHING;
