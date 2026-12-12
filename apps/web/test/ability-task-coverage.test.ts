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
  for (status of ["CLAIMED", "FAILED"]) {
    assert.equal((await read())!.abilities[0]!.taskCoverageNote, undefined);
  }
});
