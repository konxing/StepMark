-- Historic candidates and retired fits must coexist. Only the active rate is unique.
CREATE UNIQUE INDEX "personal_parameter_one_active_rate"
  ON "PersonalModelParameter" ("userId", "scopeType", "scopeId", "modelVersionId", "parameterKey")
  WHERE "status" = 'ACTIVE';
DROP INDEX "PersonalModelParameter_userId_scopeType_scopeId_modelVersionId_parameterKey_status_key";
