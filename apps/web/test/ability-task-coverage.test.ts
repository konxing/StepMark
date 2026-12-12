import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { abilityGrowthRubricVersion, replayAbilityGrowth, type AbilityGrowthObservation } from "@stepmark/core";
import type { PrismaClient } from "../src/generated/prisma/client";
import { currentAbilityAssessmentProtocol } from "../src/server/ability-assessment-protocol";
import { readAbilityGrowthSummaries } from "../src/server/ability-growth-summary";
import { readAssistantPersonalContext } from "../src/server/assistant-personal-context";

test("a coverage gap reaches the authorized chat without becoming a transfer claim or displacing the score", async () => {
  const owner = randomUUID();
  const now = new Date();
  const date = (age: number) => new Date(+now - age * 86400000).toISOString().slice(0, 10);
  const assessmentProtocolId = currentAbilityAssessmentProtocol("expression")?.id ?? "fixed";
  const observations: AbilityGrowthObservation[] = Array.from({ length: 8 }, (_, i) => ({
    id: "review-" + i, taskId: "task-" + i, episodeKey: "episode-" + i,
    localDate: date(Math.floor(i / 2)), level: 3, evidenceTier: "inspectable_artifact",
    taskContext: i % 2 ? "writing" : "analysis", weeklyTaskForm: i % 2 ? "short_answer" : "multi_source_analysis",
    rubricVersion: abilityGrowthRubricVersion, assessmentProtocolId, subdimension: "accuracy",
    referenceScope: "written_communication", difficulty: "moderate", assistance: "independent",
    independentContribution: true, reviewStatus: "ai_reviewed"
  }));
  const growth = replayAbilityGrowth({ abilityCode: "expression", throughDate: date(0), observations, practices: [] });
  let status = "DONE";
  let reads = 0;
  const tx = {
    modelVersion: { findUnique: async () => null },
    modelFitJob: { findMany: async ({ select }: { select: { subjectId?: boolean } }) =>
      select.subjectId ? [{ subjectId: "expression", status }] : [] },
    $queryRaw: async () => [{ subjectId: "expression", state: { formatVersion: 1, growth, assessmentProtocolId,
      modelVersion: growth.modelVersion, catalogVersion: growth.catalogVersion, recentEvidence: [], clock: {} } }]
  };
  const db = {
    $transaction: async (read: (source: typeof tx) => unknown) => { reads++; return read(tx); },
    growthPractice: { findMany: async () => [] }
  } as unknown as PrismaClient;
  const body = { requestId: randomUUID(), consentUserId: owner, consentToAI: true as const, localDate: date(0),
    message: "我的表达能力有进步吗？" };
  assert.equal(await readAssistantPersonalContext(db, owner, body, [], []), undefined);
  assert.equal(reads, 0);
  const summary = (await readAbilityGrowthSummaries(db, owner, now)).find(row => row.abilityCode === "expression")!;
  assert.match(summary.taskCoverageNote!, /准确性.*两种题型/);
  const read = (bytes = 0) => readAssistantPersonalContext(db, owner, {
    ...body, personalGrowthContext: "summary-v1"
  }, [], [], bytes);
  const chat = (await read())!;
  const row = chat.abilities[0]!;
  assert.equal(row.taskCoverageNote, summary.taskCoverageNote);
  assert.equal(row.subdimension?.score, 75);
  assert.equal(row.overallScore, null);
  assert.equal(row.weeklyPerformanceChange.comparable, false);
  assert.equal(row.progressClaim, "no_new_comparable_progress_claim");
  assert.doesNotMatch(JSON.stringify(chat), /review-0|task-0|episode-0/);
  const small = (await read(4096 - Buffer.byteLength(JSON.stringify(chat)) + 1))!;
  assert.equal(small.truncated, true);
  assert.equal(small.abilities[0]?.subdimension?.score, 75);
  assert.equal(small.abilities[0]?.taskCoverageNote, undefined);
  const overview = await readAssistantPersonalContext(db, owner, {
    ...body, message: "我目前各项能力怎么样？", personalGrowthContext: "summary-v1"
  }, [], []);
  assert.equal(overview?.abilityOverview?.length, 10);
  assert.equal(overview?.abilityOverview?.find(row => row.abilityCode === "expression")?.subdimension?.score, 75);
  assert.equal(overview?.abilityOverview?.find(row => row.abilityCode === "expression")?.overallScore, null);
  assert.ok(Buffer.byteLength(JSON.stringify(overview)) <= 4096);
  const profile = () => readAssistantPersonalContext(db, owner, {
    ...body, message: "你对我了解多少？", personalGrowthContext: "summary-v1", responseMode: "conversation"
  }, [], []);
  const measured = (await profile())?.abilityOverview;
  assert.equal(measured?.length, 1);
  assert.equal(measured?.[0]?.subdimension?.score, 75);
  assert.equal(measured?.[0]?.overallScore, null);
  const habits = Array.from({ length: 30 }, (_, i) => ({ id: randomUUID(), title: "晚餐后练习" + i }));
  const mixedSource = Object.assign(db, {
    habit: { findMany: async ({ select }: { select: { reflections?: unknown } }) => habits.map(({ id }) =>
      select.reflections ? { id, reflections: [] } : { id, reviewEnabled: false, cue: "晚餐", action: "阅读", associations: [] }) },
    $queryRaw: async () => []
  });
  const mixed = await readAssistantPersonalContext(mixedSource, owner, {
    ...body, message: "我的习惯有哪些？已有能力评分呢？", personalGrowthContext: "summary-v1"
  }, [], habits);
  assert.equal(mixed?.habitOverview?.totalActive, 30);
  assert.equal(mixed?.abilityOverview?.[0]?.subdimension?.score, 75);
  assert.equal(mixed?.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(mixed)) <= 4096);
  for (status of ["CLAIMED", "FAILED"]) {
    assert.equal((await read())!.abilities[0]!.taskCoverageNote, undefined);
    assert.deepEqual((await profile())?.abilityOverview, [], status);
  }
});

test("material context is confined to comparable, current details and never returned as raw evidence", async () => {
  const now = new Date();
  const date = (age: number) => new Date(+now - age * 86400000).toISOString().slice(0, 10);
  const assessmentProtocolId = currentAbilityAssessmentProtocol("expression")?.id ?? "fixed";
  const observations: AbilityGrowthObservation[] = [13, 10, 7, 6, 3, 0].map((age, i) => ({
    id: "review-" + i, taskId: "work-" + i, episodeKey: "episode-" + i, materialKey: "secret-" + (i % 3),
    localDate: date(age), level: age < 7 ? 3 : 2, evidenceTier: "inspectable_artifact",
    taskContext: "writing", weeklyTaskForm: "short_answer", rubricVersion: abilityGrowthRubricVersion,
    assessmentProtocolId, subdimension: "accuracy", referenceScope: "written_communication", difficulty: "moderate",
    assistance: "independent", independentContribution: true, reviewStatus: "ai_reviewed"
  }));
  const replay = () => replayAbilityGrowth({ abilityCode: "expression", throughDate: date(0), observations, practices: [] });
  const growth = replay();
  const state = { formatVersion: 1, growth, assessmentProtocolId, reason: "new_performance",
    modelVersion: growth.modelVersion, catalogVersion: growth.catalogVersion, recentEvidence: [], clock: {} };
  let status = "DONE";
  const tx = {
    modelVersion: { findUnique: async () => null },
    modelFitJob: { findMany: async ({ select }: { select: { subjectId?: boolean } }) =>
      select.subjectId ? [{ subjectId: "expression", status }] : [] },
    habit: { findMany: async () => [] }, habitEvent: { findMany: async () => [] },
    $queryRaw: async () => [{ subjectId: "expression", state }]
  };
  const db = { $transaction: async (read: (source: typeof tx) => unknown) => read(tx) } as unknown as PrismaClient;
  const owner = randomUUID();
  const read = async (details: boolean) =>
    (await readAbilityGrowthSummaries(db, owner, now, { details })).find(item => item.abilityCode === "expression")!;
  const repeated = await read(true);
  assert.equal(repeated.delta.value, 25);
  assert.match(repeated.weeklyMaterialNote!, /同材料复练 3 次/);
  assert.doesNotMatch(JSON.stringify(repeated), /新材料独立表现|secret-|episode-|materialAttempts/);
  assert.equal((await read(false)).weeklyMaterialNote, undefined);
  observations.forEach((row, i) => { row.materialKey = "secret-" + i; });
  state.growth = replay();
  const fresh = await read(true);
  assert.equal(fresh.delta.value, 25);
  assert.match(fresh.weeklyMaterialNote!, /新材料独立表现 3 次/);
  assert.doesNotMatch(JSON.stringify(fresh), /同材料复练|secret-|episode-|materialAttempts/);
  for (status of ["CLAIMED", "FAILED"]) assert.equal((await read(true)).weeklyMaterialNote, undefined);
  status = "DONE";
  state.reason = "source_correction";
  assert.equal((await read(true)).weeklyMaterialNote, undefined);
});
