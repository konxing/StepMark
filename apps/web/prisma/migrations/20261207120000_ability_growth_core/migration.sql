ALTER TABLE "HabitAssociation" ADD COLUMN "context" JSONB,
ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "HabitEvent" ADD COLUMN "context" JSONB;
CREATE INDEX "QuantStateSnapshot_owner_model_latest_idx" ON "QuantStateSnapshot"
  ("userId", "subjectType", "modelVersionId", "subjectId", "calculatedAt" DESC, "id" DESC);

INSERT INTO "Construct" ("code", "title", "version", "metadata")
SELECT 'ability.' || code, title, '1', jsonb_build_object('abilityCode', code, 'catalogVersion', '1')
FROM (VALUES
  ('thinking', '思维与问题解决'), ('expression', '语言表达'),
  ('observation', '观察与信息辨别'), ('prediction', '判断与预测'),
  ('learning_memory', '学习与知识保持'), ('metacognition', '自我监控与反思'),
  ('goal_execution', '目标与执行'), ('creativity', '创造与方案设计'),
  ('emotion_regulation', '情境中的情绪调节'), ('collaboration', '协作')
) AS catalog(code, title)
ON CONFLICT ("code") DO NOTHING;

-- The worker admits these through its normal queue budget. Preserve original grades.
INSERT INTO "ModelFitJob" ("id", "userId", "subjectType", "subjectId", "modelCode",
  "requestSource", "jobType", "dedupeKey", "status", "priority", "requestedRevision", "lastError", "updatedAt", "inputPayload")
SELECT gen_random_uuid(), evidence."userId", 'ability', evidence.code, 'ability-growth-index-v1',
  'model_revision', 'ability_state_update', 'ability-growth:1:' || evidence."userId" || ':' || evidence.code,
  'SKIPPED', 1, 1, 'ABILITY_GROWTH_AWAITING_CAPACITY', CURRENT_TIMESTAMP, '{"modelVersion":"1"}'::jsonb
FROM (
  SELECT DISTINCT w."userId", COALESCE(w."abilityCode", w."domain") AS code
  FROM "WorkEvidence" w JOIN "User" u ON w."userId" = u."id" AND u."deletedAt" IS NULL
  WHERE w."rubric" NOT IN ('reported-action-v1', 'reported-action-v2')
    AND w."reviewStatus" IN ('system_verified','user_confirmed')
    AND w."observedOn" IS NOT NULL AND w."taskId" IS NOT NULL AND w."behaviorLevel" BETWEEN 0 AND 4
) AS evidence JOIN "Construct" c ON c."code" = 'ability.' || evidence.code
ON CONFLICT ("dedupeKey") DO NOTHING;
