import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "../src/generated/prisma/client";
import { abilityGrowthModelCode } from "@stepmark/core";
import {
  enqueueHabitFitCheck,
  enqueueHabitDriftChecks,
  enqueueHabitEvidenceResearch,
  enqueueHabitAbilityResearch,
  enqueueEvidenceUtilityResearch,
  habitFitDedupeKey,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { createResearchRunner } from "../src/server/research/research-runner";
import { admitDeferredNaturalAbilityAssessments, enqueueNaturalAbilityAssessment,
  NATURAL_ABILITY_ASSESSMENT_DEFERRED, NATURAL_ABILITY_ASSESSMENT_JOB, NATURAL_ABILITY_ASSESSMENT_MODEL } from "../src/server/ability-assessment-enqueue";
import { ABILITY_GROWTH_VERSION, admitDeferredAbilityGrowth } from "../src/server/ability-growth-enqueue";
import { currentAbilityReviewProtocol } from "../src/server/ability-assessment-protocol";
import { enqueuePendingHabitAnnotations } from "../src/server/habit-reflection-jobs";
import { cancelResearchConsentJobs } from "../src/server/research/research-consent-jobs";
import { naturalAbilityCodesForSource, readNaturalAbilityAssessmentInput, type GroundedAbilityReview } from "../src/server/ability-assessment";
import { applyAssistantGrowthEvidence, reviseWorkEvidence } from "../src/server/work-evidence-store";
import { readWorkerConfig } from "../src/server/model-fit-worker-config";
import { runModelFitBatch } from "../src/server/model-fit/scheduler";
import type { JobRegistry } from "../src/server/model-fit/contracts";
import { confirmAssistantPractice } from "../src/server/assistant-practice-actions";
import { issuePracticeProof, type PracticeProof } from "../src/server/assistant-practice";
import { readGrowthAssessmentAttribution, type GrowthMetadata } from "../src/server/work-evidence-context";
import { workEvidenceAssessmentRevision } from "../src/server/work-evidence-assessment-revision";
import { growthEvidenceFence } from "../src/server/work-evidence-candidates";

const userId = "00000000-0000-4000-8000-000000000001";
const otherUserId = "00000000-0000-4000-8000-000000000009";
const habitId = "00000000-0000-4000-8000-000000000002";
const DAY = 86_400_000;
const now = new Date(40 * DAY);

type JobRow = {
  id: string;
  userId: string;
  subjectType: string;
  subjectId: string;
  jobType: string;
  modelCode: string;
  requestSource: string;
  inputPayload: unknown;
  status: string;
  priority: number;
  attempts: number;
  claimExpiresAt: Date | null;
  leaseToken: string | null;
  notBefore: Date | null;
  cancelRequestedAt: Date | null;
  consentScope: string | null;
  requestedRevision: number;
  dedupeKey: string;
  lastError: string | null;
  result: unknown;
  createdAt: Date;
  updatedAt: Date;
};

/** Minimal in-memory ModelFitJob store; no database connection is involved. */
function jobStore(initial: Partial<JobRow>[] = []) {
  const jobs: JobRow[] = initial.map((row, index) => ({
    id: `job-${index + 1}`,
    userId,
    subjectType: "habit",
    subjectId: habitId,
    jobType: "habit_fit",
    modelCode: "habit-state-space-v1",
    requestSource: "new_evidence",
    inputPayload: null,
    status: "PENDING",
    priority: 0,
    attempts: 0,
    claimExpiresAt: null,
    leaseToken: null,
    notBefore: null,
    cancelRequestedAt: null,
    consentScope: null,
    requestedRevision: 0,
    dedupeKey: `dedupe-${row.id ?? `job-${index + 1}`}`,
    lastError: null,
    result: null,
    createdAt: new Date(index * 1000),
    updatedAt: new Date(index * 1000),
    ...row
  }));
  const matches = (row: JobRow, where: any = {}): boolean => {
    for (const [key, value] of Object.entries(where)) {
      if (key === "OR") {
        if (!(value as any[]).some((branch) => matches(row, branch))) return false;
        continue;
      }
      if (key === "user") {
        const none = (value as any).modelFitJobs?.none;
        if (none && jobs.some((other) => other.userId === row.userId && matches(other, none))) return false;
        continue;
      }
      if (value === null) {
        if ((row as any)[key] !== null) return false;
        continue;
      }
      if (value && typeof value === "object") {
        const range = value as any;
        let current = (row as any)[key] as any;
        if (range.path) current = range.path.reduce((item: any, part: string) => item?.[part], current);
        if (range.in && !range.in.includes(current)) return false;
        if (range.notIn && range.notIn.includes(current)) return false;
        if (range.not !== undefined && current === range.not) return false;
        if (range.lt !== undefined && !(current !== null && current < range.lt)) return false;
        if (range.gt !== undefined && !(current !== null && current > range.gt)) return false;
        if (range.gte !== undefined && !(current !== null && current >= range.gte)) return false;
        if (range.lte !== undefined && !(current !== null && current <= range.lte)) return false;
        continue;
      }
      if ((row as any)[key] !== value) return false;
    }
    return true;
  };
  const apply = (row: JobRow, data: any) => {
    for (const [key, value] of Object.entries(data)) {
      if ((key === "attempts" || key === "requestedRevision") && value && typeof value === "object") {
        if ((value as any).increment) (row as any)[key] += (value as any).increment;
        if ((value as any).decrement) (row as any)[key] -= (value as any).decrement;
        continue;
      }
      (row as any)[key] = value;
    }
    row.updatedAt = now;
  };
  const db: any = {
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    habit: {
      findFirst: async ({ where }: any) => where.userId === otherUserId ? null : { id: where.id }
    },
    modelFitJob: {
      findUnique: async ({ where }: any) => jobs.find((row) => matches(row, where)) ?? null,
      findMany: async ({ where, take }: any) => jobs.filter((row) => matches(row, where)).slice(0, take),
      findFirst: async ({ where }: any) => {
        const rows = jobs
          .filter((row) => matches(row, where))
          .sort((a, b) => b.priority - a.priority || a.createdAt.getTime() - b.createdAt.getTime());
        return rows[0] ? { ...rows[0] } : null;
      },
      createMany: async ({ data, skipDuplicates }: any) => {
        assert.equal(skipDuplicates, true);
        if (jobs.some((row) => row.dedupeKey === data.dedupeKey)) return { count: 0 };
        const id = `job-${jobs.length + 1}`;
        jobs.push({
          id,
          userId,
          subjectType: "habit",
          subjectId: habitId,
          jobType: "habit_fit",
          modelCode: "habit-state-space-v1",
          requestSource: "new_evidence",
          inputPayload: null,
          status: "PENDING",
          priority: 0,
          attempts: 0,
          claimExpiresAt: null,
          leaseToken: null,
          notBefore: null,
          cancelRequestedAt: null,
          consentScope: null,
          requestedRevision: 0,
          dedupeKey: `dedupe-${id}`,
          lastError: null,
          result: null,
          createdAt: new Date(jobs.length * 1000),
          updatedAt: new Date(jobs.length * 1000),
          ...data
        });
        return { count: 1 };
      },
      updateMany: async ({ where, data }: any) => {
        const rows = jobs.filter((row) => matches(row, where));
        rows.forEach((row) => apply(row, data));
        return { count: rows.length };
      },
      async update({ where, data }: any) {
        const job = jobs.find((row) => matches(row, where));
        assert.ok(job);
        apply(job, data);
        return job;
      },
      async upsert({ where, create, update }: any) {
        const job = jobs.find((row) => matches(row, where));
        if (job) {
          apply(job, update);
          return job;
        }
        await this.createMany({ data: create, skipDuplicates: true });
        return jobs.at(-1);
      },
      count: async ({ where }: any) => jobs.filter((row) => matches(row, where)).length
    }
  };
  db.$transaction = async (callback: (tx: any) => unknown) => callback(db);
  return { db: db as PrismaClient, jobs };
}

test("natural ability review retries durable material once and rejects a source changed during review", async () => {
  const { db, jobs } = jobStore();
  const start = new Date();
  const evidenceId = "00000000-0000-4000-8000-000000000035";
  const source = { id: evidenceId, userId, revision: 0, assessmentRevision: null, taskId: null,
    observedOn: new Date("2026-11-29"), reportDay: "2026-11-30", domain: "thinking", outcomeQuote: null,
    actionQuote: "我独立分析了故障和设备约束。", context: { format: "assistant-growth-v1", materials: ["我对照了两份日志来排除供电故障。"] } };
  const writes: object[] = [];
  Object.assign(db, { workEvidence: {
    findFirst: async ({ where }: any) => {
      assert.equal(where.id, evidenceId);
      assert.equal(where.userId, userId);
      return { ...source };
    },
    createMany: async ({ data }: any) => {
      writes.push(...data);
      return { count: data.length };
    }
  }, habitEvent: { findFirst: async () => null } });

  const initial = { userId, evidenceId, revision: 0, abilityCodes: ["thinking"] };
  await enqueueNaturalAbilityAssessment(db, initial);
  await enqueueNaturalAbilityAssessment(db, initial);
  assert.equal(jobs.length, 1);
  const review: GroundedAbilityReview = { modelId: "fixture", practice: null, assessments: [{
    sourceIndex: 0, abilityCode: "thinking", subdimension: "hypothesis_testing", referenceScope: "problem_solving",
    taskContext: "troubleshooting", level: 3, difficulty: "moderate", assistance: "independent", evidenceTier: "traceable_process",
    contribution: source.context.materials[0]!, assistanceEvidence: source.actionQuote,
    support: [{ excerpt: source.context.materials[0]!, criterion: "排除假设" }], limitations: []
  }] };
  let requests = 0;
  const process = (at: Date) => processModelFitJobs(db, { now: at, batchSize: 1,
    naturalAbilityAssessment: async (_db, input, { beforeSend }) => {
      await beforeSend?.();
      assert.deepEqual(input.materials, source.context.materials);
      requests++;
      if (requests === 1) return null;
      if (requests === 3) source.revision++;
      return review;
    } });

  await process(start);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.lastError, "ABILITY_ASSESSMENT_PROVIDER_UNAVAILABLE");
  assert.equal(writes.length, 0);
  // A metadata-only edit advances the owner edit revision while the pending task keeps its material revision.
  source.revision++;
  Object.assign(source, { assessmentRevision: 0 });
  await process(new Date(start.getTime() + 31_000));
  assert.equal(jobs[0]!.status, "DONE");
  assert.deepEqual(jobs[0]!.result, { reviewRecorded: true, assessmentCount: 1,
    practiceRecorded: false, canonicalContributionCount: 0, assessmentIssues: [], assessmentNotice: null });
  assert.equal(writes.length, 1);
  assert.equal(jobs.filter((row) => row.subjectType === "ability" && row.subjectId === "thinking").length, 1);

  await enqueueNaturalAbilityAssessment(db, initial);
  assert.equal(jobs.filter((row) => row.jobType === NATURAL_ABILITY_ASSESSMENT_JOB).length, 1);
  jobs.find((row) => row.subjectType === "ability")!.status = "DONE";
  source.revision++;
  source.assessmentRevision = null;
  await enqueueNaturalAbilityAssessment(db, { ...initial, revision: source.revision, source: "correction" });
  await process(new Date(start.getTime() + 32_000));
  assert.equal(jobs.at(-1)?.status, "CANCELLED");
  assert.equal(writes.length, 1);
});

test("a full queue preserves natural review work and admits it once capacity returns", async () => {
  const maxDepth = readWorkerConfig().maxQueueDepth;
  const { db, jobs } = jobStore(Array.from({ length: maxDepth }, () => ({})));
  await enqueueNaturalAbilityAssessment(db, { userId, evidenceId: "00000000-0000-4000-8000-000000000036", revision: 0 });
  assert.equal(jobs.at(-1)?.lastError, NATURAL_ABILITY_ASSESSMENT_DEFERRED);
  assert.equal(await admitDeferredNaturalAbilityAssessments(db, maxDepth), 0);
  jobs[0]!.status = "DONE";
  assert.equal(await admitDeferredNaturalAbilityAssessments(db, maxDepth), 1);
  assert.equal(jobs.at(-1)?.status, "PENDING");
  assert.equal(jobs.at(-1)?.lastError, null);
});

test("research consent revocation preserves standalone work and recovers only current authorized evidence", async () => {
  const interrupted = { status: "CANCELLED", cancelRequestedAt: now, lastError: "cancelled_by_owner" } as const;
  const natural = { ...interrupted, subjectType: "work_evidence", jobType: NATURAL_ABILITY_ASSESSMENT_JOB,
    modelCode: NATURAL_ABILITY_ASSESSMENT_MODEL, requestedRevision: 2, inputPayload: { abilityCodes: ["thinking"] } } as const;
  const evidenceId = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const naturalRow = (id: string, source: number) => ({ ...natural, id, subjectId: evidenceId(source),
    dedupeKey: `${NATURAL_ABILITY_ASSESSMENT_MODEL}:${userId}:${evidenceId(source)}:2` });
  const annotation = { ...interrupted, id: "note", subjectType: "reflection", jobType: "habit_note_ai", modelCode: "habit-note-annotation-v2",
    requestSource: "reflection_consent", subjectId: evidenceId(6), requestedRevision: 2, dedupeKey: `habit-note:${evidenceId(6)}:2` };
  const cases: { row: Partial<JobRow>; cancelled?: boolean; recovered?: boolean }[] = [
    { row: { id: "persistent", consentScope: "persistent" }, cancelled: true },
    { row: { id: "assistant", jobType: "dual_habit_research", status: "CLAIMED", requestSource: "assistant_decision",
      inputPayload: { assistantDecision: { authorizedAtMs: now.getTime() } } }, cancelled: true },
    { row: { id: "study", jobType: "hierarchical_habit", requestSource: "hierarchical_request" }, cancelled: true },
    { row: { id: "one-shot", consentScope: "one_shot" } },
    { row: { id: "local-fit" } },
    { row: { id: "local-research", jobType: "dual_habit_research" } },
    { row: { id: "independent-review", jobType: NATURAL_ABILITY_ASSESSMENT_JOB, subjectType: "work_evidence" } },
    { row: { id: "independent-note", jobType: "habit_note_ai", subjectType: "reflection", requestSource: "reflection_consent" } },
    { row: { id: "foreign-owner", userId: otherUserId, consentScope: "persistent" } },
    { row: { ...interrupted, id: "local-growth", jobType: "ability_state_update", subjectType: "ability", subjectId: "thinking",
      modelCode: abilityGrowthModelCode, dedupeKey: `ability-growth:${ABILITY_GROWTH_VERSION}:${userId}:thinking` }, recovered: true },
    { row: naturalRow("current-material", 1), recovered: true },
    { row: naturalRow("old-material", 2) },
    { row: naturalRow("deleted-material", 3) },
    { row: naturalRow("without-receipt", 4) },
    { row: naturalRow("no-personal-contribution", 5) },
    { row: annotation, recovered: true }
  ];
  const { db, jobs } = jobStore(cases.map(({ row }) => row));
  const fake = db as any;
  const actionQuote = "我独立对比了两份清单中的材料规格。";
  fake.workEvidence = { findMany: async () => [], findFirst: async ({ where }: any) => {
    assert.equal(where.userId, userId);
    if (where.id === evidenceId(3)) return null;
    return { id: where.id, revision: where.id === evidenceId(2) ? 3 : 2, observedOn: now,
      actionQuote, reportDay: now.toISOString().slice(0, 10), domain: "creation", context: {
        format: "assistant-growth-v1", assessmentAttribution: { contribution: where.id !== evidenceId(5) }
      } };
  } };
  fake.habitEvent = { findFirst: async () => null };
  fake.assistantAction = { findFirst: async ({ where }: any) => {
    assert.equal(where.userId, userId);
    assert.deepEqual(where.AND[0].result, { path: ["growthEvidence", "reviewPending"], equals: true });
    return where.AND[1].result.array_contains[0].id === evidenceId(1) ? { id: "receipt" } : null;
  } };
  fake.habitReflection = { findMany: async () => [], updateMany: async ({ where }: any) => {
    assert.equal(where.aiConsent, true);
    assert.equal(where.revision, annotation.requestedRevision);
    return { count: 1 };
  } };
  fake.$queryRaw = async (parts: TemplateStringsArray) => {
    if (!parts.join("").includes('FROM "HabitReflection"')) return [];
    assert.match(parts.join(""), /reflection\."aiConsent"/u);
    assert.match(parts.join(""), /job\."requestedRevision" = reflection\.revision/u);
    return [{ id: annotation.subjectId, userId, revision: annotation.requestedRevision, interruptedJobId: annotation.id }];
  };

  await cancelResearchConsentJobs(db, userId);
  for (const { row, cancelled } of cases.filter(({ row }) => row.status !== "CANCELLED")) {
    assert.equal(Boolean(jobs.find(({ id }) => id === row.id)?.cancelRequestedAt), Boolean(cancelled), row.id);
  }
  assert.equal(await admitDeferredAbilityGrowth(db, 64), 1);
  assert.equal(await admitDeferredNaturalAbilityAssessments(db, 64), 1);
  assert.equal(await enqueuePendingHabitAnnotations(db, 64), 1);
  for (const { row, recovered } of cases.filter(({ row }) => row.status === "CANCELLED")) {
    const job = jobs.find(({ id }) => id === row.id)!;
    assert.equal(job.status, recovered ? "PENDING" : "CANCELLED", row.id);
    if (recovered) assert.equal(job.cancelRequestedAt, null);
  }
  assert.equal(await enqueueNaturalAbilityAssessment(db, { userId, evidenceId: evidenceId(4), revision: 2 }), false);
  const receipt = await applyAssistantGrowthEvidence(fake, { userId, requestId: evidenceId(8), reportDay: now.toISOString().slice(0, 10),
    model: "fixture", plan: { changes: [], needsConfirmation: false, duplicate: true, fence: growthEvidenceFence([]),
      reviewResubmission: { id: evidenceId(4), revision: 2 } } });
  assert.deepEqual(receipt, { status: "duplicate", entries: [], reviewPending: true });
  assert.equal(jobs.find(({ id }) => id === "without-receipt")?.status, "PENDING");
});

test("context confirmation keeps the material revision, while result edits queue the full saved material", async () => {
  const { db, jobs } = jobStore();
  const id = "00000000-0000-4000-8000-000000000037";
  const material = "我逐项核查了两份交付清单，发现阀门型号不一致。";
  const context = { format: "assistant-growth-v1", materials: [material] };
  const row = { id, userId, revision: 0, assessmentRevision: null, taskId: null,
    observedOn: new Date("2026-11-29"), reportDay: "2026-11-30", domain: "observation", outcomeQuote: null,
    actionQuote: "我独立核对了交付清单。", rubric: "reported-action-v2", reviewStatus: "provisional", timePrecision: "day",
    assistanceLevel: "unknown", independentContribution: false, taskDifficulty: "unknown", context };
  Object.assign(db, { workEvidence: {
    findFirst: async ({ where }: any) => where.id === id && where.userId === userId ? { ...row } : null,
    findFirstOrThrow: async () => ({ ...row }),
    findMany: async () => [],
    updateMany: async ({ where, data }: any) => {
      if (where.id !== id || where.userId !== userId || where.revision !== row.revision) return { count: 0 };
      const { revision, ...fields } = data;
      Object.assign(row, fields);
      row.revision += revision?.increment ?? 0;
      return { count: 1 };
    }
  }, auditLog: { create: async () => ({ id }) }, habitEvent: { findMany: async () => [], findFirst: async () => null } });
  const source = { userId, evidenceId: id, revision: 0 };
  const before = await readNaturalAbilityAssessmentInput(db, source);
  await reviseWorkEvidence(db, { userId, id, revision: 0, action: "work_evidence.context_confirm",
    data: { context: { ...context, context: { status: "confirmed", quote: "当时精神体力不错。",
      values: { energy: 0.8 }, grantAtMs: 0, reportedAtMs: 0, confirmedAtMs: 1 } } }, audit: {} });
  assert.equal(row.revision, 1);
  assert.deepEqual(await readNaturalAbilityAssessmentInput(db, source), before);
  assert.equal(jobs.length, 0);

  const outcomeQuote = "对方核对了型号并更正交付清单。";
  await reviseWorkEvidence(db, { userId, id, revision: 1, action: "work_evidence.enrich", data: { outcomeQuote, stage: 2 }, audit: {} });
  assert.equal(await readNaturalAbilityAssessmentInput(db, source), null);
  const recheck = await readNaturalAbilityAssessmentInput(db, { ...source, revision: 2 });
  assert.deepEqual(recheck?.materials, [material]);
  assert.equal(recheck?.source.outcomeQuote, outcomeQuote);
  assert.equal(jobs[0]?.requestedRevision, 2);

  await reviseWorkEvidence(db, { userId, id, revision: 2, action: "work_evidence.correct", data: { reviewStatus: "rejected" }, audit: {} });
  assert.equal(await readNaturalAbilityAssessmentInput(db, { ...source, revision: 2 }), null);
  assert.equal(jobs[0]?.status, "CANCELLED");
});

test("same-source practice confirmation changes the assessment only for a new explicit attribution", async (t) => {
  const secret = process.env.AI_ASSISTANT_DIGEST_SECRET;
  process.env.AI_ASSISTANT_DIGEST_SECRET = "practice-assessment-fixture-secret";
  t.after(() => {
    if (secret === undefined) delete process.env.AI_ASSISTANT_DIGEST_SECRET;
    else process.env.AI_ASSISTANT_DIGEST_SECRET = secret;
  });
  const { db, jobs } = jobStore();
  const evidenceId = "00000000-0000-4000-8000-000000000038";
  const practice = { id: "00000000-0000-4000-8000-000000000039", revision: 0, dimension: "thinking",
    completedAt: null, prediction: null, evidence: "" };
  const context: GrowthMetadata = { format: "assistant-growth-v1", assessmentAttribution: { assistance: "independent" } };
  const source = { id: evidenceId, userId, revision: 0, assessmentRevision: null, observedOn: new Date("2026-11-29"),
    reportDay: "2026-11-30", actionQuote: "我对比了两种故障解释。", outcomeQuote: null, taskId: null, domain: "thinking",
    reviewStatus: "provisional", rubric: "reported-action-v2", timePrecision: "day", assistanceLevel: "unknown",
    independentContribution: false, taskDifficulty: "unknown", context };
  const independentGrade = { abilityCode: "thinking", sourceRef: { evidenceId, revision: 0 } };
  Object.assign(db, {
    session: { findFirst: async () => ({ id: "session" }) },
    assistantAction: { findUnique: async () => null, create: async () => ({}) },
    auditLog: { create: async () => ({}) },
    growthPractice: {
      findFirst: async () => ({ ...practice }),
      updateManyAndReturn: async ({ data }: any) => {
        const { revision, ...fields } = data;
        Object.assign(practice, fields);
        practice.revision += revision.increment;
        return [{ ...practice }];
      }
    },
    workEvidence: {
      findFirst: async ({ where }: any) => where.id === evidenceId && where.userId === userId &&
        (where.revision === undefined || where.revision === source.revision) ? { ...source } : null,
      findFirstOrThrow: async () => ({ ...source }),
      findMany: async ({ where }: any) => where.context?.array_contains?.[0].revision === independentGrade.sourceRef.revision
        ? [independentGrade] : [],
      updateMany: async ({ where, data }: any) => {
        if (where.id !== evidenceId || where.userId !== userId || where.revision !== source.revision) return { count: 0 };
        const { revision, ...fields } = data;
        Object.assign(source, fields);
        source.revision += revision?.increment ?? 0;
        return { count: 1 };
      }
    },
    habitEvent: { findMany: async () => [], findFirst: async () => null }
  });
  const session = "practice-test-session";
  const feedback = async (assistance: PracticeProof["assistance"]) => {
    const confirmation = issuePracticeProof({ assistance,
      action: { op: "feedback", practice: { id: practice.id, revision: practice.revision }, quote: "完成了交付复盘。" }
    }, userId, session, { id: evidenceId, revision: source.revision });
    return confirmAssistantPractice(db, { userId, kind: "WEB", email: null }, session, {
      confirmPractice: true, requestId: confirmation.id, consentToAI: true, consentUserId: userId, proof: confirmation.proof
    }, new AbortController().signal);
  };

  const ordinary = await feedback("unknown") as { practice: { workEvidenceChanged?: boolean } };
  assert.equal(ordinary.practice.workEvidenceChanged, undefined);
  assert.equal(source.revision, 1);
  assert.equal(workEvidenceAssessmentRevision(source), independentGrade.sourceRef.revision);
  assert.equal(jobs.length, 0);

  const delegated = await feedback("delegated") as { practice: { workEvidenceChanged: boolean } };
  assert.equal(delegated.practice.workEvidenceChanged, true);
  assert.equal(source.revision, 2);
  assert.equal(source.context.assessmentAttribution?.assistance, "delegated");
  assert.notEqual(workEvidenceAssessmentRevision(source), independentGrade.sourceRef.revision);
  assert.equal(await readNaturalAbilityAssessmentInput(db, { userId, evidenceId, revision: 2 }), null);
  assert.deepEqual(jobs.map(({ jobType, subjectId }) => [jobType, subjectId]), [["ability_state_update", "thinking"]]);

  const legacy = { ...source.context, assessmentAttribution: { assistance: "unknown" } } satisfies GrowthMetadata;
  assert.equal(readGrowthAssessmentAttribution({ format: legacy.format, practice: legacy.practice! }).assistance, "delegated");
  assert.equal(readGrowthAssessmentAttribution(legacy).assistance, "unknown");
});

test("legacy result enrichment without an unavailable flag targets the current material revision", async () => {
  const { db, jobs } = jobStore(Array.from({ length: readWorkerConfig().maxQueueDepth }, () => ({})));
  const evidenceId = "00000000-0000-4000-8000-000000000037";
  const audit = { action: "work_evidence.enrich", subject: evidenceId, userId,
    details: { source: "assistant", revision: 1, fields: ["outcomeQuote", "stage"] } };
  const receipt = { growthEvidence: { entries: [{ id: evidenceId, revision: 1 }] } };
  const oldGradeRef = { evidenceId, revision: 0 };
  const source = { id: evidenceId, userId, revision: 2, assessmentRevision: 1,
    taskId: null, observedOn: new Date("2026-11-29"), reportDay: "2026-11-29", domain: "thinking",
    actionQuote: "我独立查验了旧日志。", outcomeQuote: "核验结论后来被负责人采用。",
    context: { format: "assistant-growth-v1", materials: ["我比较了两个排查结果，排除了线路故障。"] } };
  Object.assign(db, { workEvidence: { findFirst: async () => source }, habitEvent: { findFirst: async () => null } });
  assert.equal(await readNaturalAbilityAssessmentInput(db, { userId, ...oldGradeRef }), null);
  const current = await readNaturalAbilityAssessmentInput(db, { userId, evidenceId, revision: audit.details.revision });
  assert.ok(current);
  assert.deepEqual(current.materials, source.context.materials);
  assert.equal(current.source.outcomeQuote, source.outcomeQuote);
  assert.equal("reviewUnavailable" in receipt.growthEvidence, false);

  const migration = readFileSync(new URL("../prisma/migrations/20261207150000_natural_ability_review_recovery/migration.sql", import.meta.url), "utf8");
  assert.ok(migration.includes(`enrichment.action = '${audit.action}'`));
  assert.ok(migration.includes(`enrichment.details->'fields' @> '["${audit.details.fields[0]}"]'::jsonb`));
  assert.match(migration, /COALESCE\(source\."assessmentRevision", source\.revision\)::text = enrichment\.details->>'revision'/u);
  assert.match(migration, /old_grade\."context"#>'\{sourceRefs,0,revision\}' < to_jsonb\(source\.material_revision\)/u);
  assert.match(migration, /NOT EXISTS\s*\(\s*SELECT 1 FROM "WorkEvidence" AS current_grade/u);
  assert.doesNotMatch(migration, /reviewUnavailable/u);
  await enqueueNaturalAbilityAssessment(db, { userId, evidenceId, revision: current.source.revision, source: "correction",
    abilityCodes: naturalAbilityCodesForSource(source.domain) });
  const deferred = jobs.at(-1)!;
  assert.equal(deferred.dedupeKey, `natural-ability-review-v1:${userId}:${evidenceId}:1:${currentAbilityReviewProtocol()?.id ?? "unconfigured"}`);
  assert.equal(deferred.lastError, NATURAL_ABILITY_ASSESSMENT_DEFERRED);
  assert.ok(migration.includes(`'SKIPPED', 'correction', source.material_revision, '${deferred.lastError}'`));
  assert.match(migration, /ON CONFLICT \("dedupeKey"\) DO NOTHING/u);
});

test("dedupe keys merge trigger sources per habit, model family and UTC day", () => {
  assert.equal(
    habitFitDedupeKey({ habitId, dayKey: "2026-11-29" }),
    `habit:${habitId}:habit-state-space-v1:2026-11-29`
  );
});

test("enqueue returns real receipts for new and merged owned jobs", async () => {
  const { db, jobs } = jobStore();
  const input = {
    userId,
    habitId,
    source: "new_evidence" as const,
    scope: "day:2026-11-29",
    dayKey: "2026-11-29"
  };
  const first = await enqueueHabitFitCheck(db, input);
  assert.equal(first?.jobId, "job-1");
  assert.equal(first?.status, "PENDING");
  assert.equal(first?.merged, false);
  const second = await enqueueHabitFitCheck(db, input);
  assert.equal(second?.jobId, first?.jobId);
  assert.equal(second?.merged, true);
  assert.equal(jobs[0]!.requestedRevision, 2);
  assert.equal(await enqueueHabitFitCheck(db, { ...input, userId: otherUserId }), null);
});

test("different request sources on the same UTC day merge into one pending job", async () => {
  const { db, jobs } = jobStore();
  Object.assign(db.habit, { findFirst: async () => ({ id: habitId, user: {
    personalModelAiConsentAt: new Date("2026-11-28T00:00:00Z"),
    personalModelAiConsentRevokedAt: null,
    personalModelAiConsentVersion: "v1"
  } }) });
  const base = { userId, habitId, dayKey: "2026-11-29" };
  const first = await enqueueHabitFitCheck(db, { ...base, source: "new_evidence", scope: "a" });
  assert.equal(first?.consentScope, "persistent");
  const second = await enqueueHabitFitCheck(db, {
    ...base,
    source: "ai_request",
    scope: "b",
    consentScope: "one_shot"
  });
  assert.equal(second?.jobId, first?.jobId);
  assert.equal(second?.merged, true);
  assert.equal(second?.consentScope, "one_shot");
  assert.equal(jobs.length, 1);
  assert.equal((jobs[0] as any).requestSource, "ai_request");
  assert.equal(jobs[0]!.requestedRevision, 2);
});

test("periodic drift checks reach later habits and only queue newer evidence with drift", async () => {
  const store = jobStore();
  const db: any = store.db;
  const failedHabitId = "00000000-0000-4000-8000-000000000003";
  const laterHabitId = "00000000-0000-4000-8000-000000000004";
  const habits = [
    { userId, scopeId: habitId, _min: { fittedThrough: new Date(10 * DAY) } },
    { userId, scopeId: failedHabitId, _min: { fittedThrough: null } },
    { userId, scopeId: laterHabitId, _min: { fittedThrough: null } }
  ];
  db.personalModelParameter = {
    groupBy: async ({ by, where, take }: any) => {
      assert.deepEqual(by, ["scopeId", "userId"]);
      assert.equal(where.status, "ACTIVE");
      return habits.filter((row) => !where.OR || row.scopeId > where.OR[0].scopeId.gt).slice(0, take);
    }
  };
  db.habitReflection = {
    findFirst: async ({ where }: any) => {
      if (where.habitId === failedHabitId) throw new Error("Cannot read this habit");
      return where.habitId === laterHabitId ? { id: "r1" } : null;
    }
  };
  const seen: string[] = [];
  const { periodicMaintenance } = await import("../scripts/model-fit-worker-maintenance.mjs");
  let time = 0;
  let errors = 0;
  let after: Awaited<ReturnType<typeof enqueueHabitDriftChecks>>["next"];
  const whenDue = periodicMaintenance({
    now: () => time,
    intervalMs: 100,
    onError: (error: unknown) => { throw error; },
    run: async () => {
      const page = await enqueueHabitDriftChecks(db, {
        limit: 2, after, onHabitError: () => { errors++; },
        evaluateDrift: async ({ habitId: id }) => {
          seen.push(id);
          return { drifted: true, scoredDays: 9, incumbentLoss: 1.2, naiveLoss: 1.1 };
        }
      });
      after = page.next;
      return page.queued;
    }
  });
  assert.equal(await whenDue(), 0);
  assert.equal(after?.scopeId, failedHabitId);
  assert.equal(errors, 1);
  time = 99;
  assert.equal(await whenDue(), undefined);
  time = 100;
  assert.equal(await whenDue(), 1);
  assert.equal(after, undefined);
  assert.deepEqual(seen, [laterHabitId], "only habits with newer evidence are evaluated");
  assert.equal((store.jobs[0] as any).requestSource, "error_drift");
});

test("new evidence without prediction drift does not enqueue a drift job", async () => {
  const db: any = {
    personalModelParameter: {
      groupBy: async () => [
        { userId, scopeId: habitId, _min: { fittedThrough: new Date(10 * DAY) } }
      ]
    },
    habitReflection: { findFirst: async () => ({ id: "r1" }) },
    habit: { findFirst: async () => ({ id: habitId }) },
    modelFitJob: { createMany: async () => ({ count: 1 }) }
  };
  const { queued } = await enqueueHabitDriftChecks(db, {
    evaluateDrift: async () => ({
      drifted: false,
      scoredDays: 9,
      incumbentLoss: 1.0,
      naiveLoss: 1.01
    })
  });
  assert.equal(queued, 0);
});

test("habit evidence enqueue keeps B02/B04 and all four independent B10 jobs mergeable", async () => {
  const { db, jobs } = jobStore();
  const first = await enqueueHabitEvidenceResearch(db, {
    userId,
    habitId,
    source: "new_evidence"
  });
  assert.equal(first.length, 6);
  assert.equal(jobs.length, 6);
  assert.deepEqual(
    jobs.map((job) => job.jobType).sort(),
    [
      "dual_habit_research",
      "habit_ability_research",
      "habit_ability_research",
      "habit_ability_research",
      "habit_ability_research",
      "prediction_fusion"
    ].sort()
  );
  for (const job of jobs.filter((row) => row.jobType === "habit_ability_research")) {
    const payload = job.inputPayload as any;
    assert.equal(payload.schemaVersion, 1);
    assert.ok(["thinking", "expression", "observation", "prediction"].includes(payload.abilityCode));
    assert.equal(payload.habitIndicator, "practice_volume");
  }
  const second = await enqueueHabitEvidenceResearch(db, {
    userId,
    habitId,
    source: "correction"
  });
  assert.equal(second.length, 6);
  assert.ok(second.every((receipt) => receipt.merged));
  assert.equal(jobs.length, 6);
  assert.ok(jobs.every((job) => job.requestedRevision === 2));
  assert.equal((await enqueueHabitAbilityResearch(db, {
    userId: otherUserId,
    habitId,
    abilityCode: "thinking"
  })), null);
  await assert.rejects(() => enqueueHabitAbilityResearch(db, {
    userId,
    habitId,
    abilityCode: "all"
  } as any), /RESEARCH_INPUT_INVALID/);
});

test("B08 enqueue deduplicates per owner/request and retains the complete input DTO", async () => {
  const { db, jobs } = jobStore();
  const requestId = "00000000-0000-4000-8000-000000000101";
  const input = {
    states: [{ stateKey: "unknown", posterior: 1 }],
    questions: [],
    utility: { informationWeight: 1 },
    posteriorSupported: false,
    questionTextByKey: {},
    dataOrigin: "authorized_product_sample" as const
  };
  const first = await enqueueEvidenceUtilityResearch(db, { userId, requestId, input });
  assert.equal(first.merged, false);
  assert.equal(jobs[0]!.subjectType, "assistant");
  assert.equal(jobs[0]!.subjectId, "follow-up");
  assert.equal(jobs[0]!.modelCode, "evidence-utility-v1");
  assert.equal(jobs[0]!.jobType, "evidence_utility");
  assert.deepEqual(jobs[0]!.inputPayload, { schemaVersion: 1, ...input });
  const second = await enqueueEvidenceUtilityResearch(db, { userId, requestId, input });
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.merged, true);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.requestedRevision, 2);
  await enqueueEvidenceUtilityResearch(db, {
    userId,
    requestId: "00000000-0000-4000-8000-000000000102",
    input
  });
  assert.equal(jobs.length, 2, "a new assistant request must not consume an old proposal");
});

test("the worker claims with an attempt-scoped lease token and completes a bounded job", async () => {
  const { db, jobs } = jobStore([{ id: "job-a" }]);
  const calls: any[] = [];
  const fences: any[] = [];
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    computeThreads: 99,
    runFit: async (_db, input, fence) => {
      calls.push(input);
      fences.push(fence);
      return { source: "math", decided: true } as any;
    }
  });
  assert.deepEqual(summary, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { userId, habitId });
  assert.equal(fences[0].jobId, "job-a");
  assert.equal(fences[0].attempt, 1);
  assert.equal(fences[0].computeThreads, 8);
  assert.equal(typeof fences[0].leaseToken, "string");
  assert.ok(fences[0].leaseToken.length > 0);
  assert.equal(jobs[0]!.status, "DONE");
  assert.equal(jobs[0]!.leaseToken, null);
  assert.deepEqual(jobs[0]!.result, { source: "math", decided: true });
});

test("claimed jobs carry their consent scope to the runner", async () => {
  const { db } = jobStore([{ id: "job-consent", consentScope: "persistent" } as Partial<JobRow>]);
  let scope: unknown;
  await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async (_db, _input, fence) => {
      scope = fence?.consentScope;
      return { source: "math" } as any;
    }
  });
  assert.equal(scope, "persistent");
});

test("stale claims are recovered before processing", async () => {
  const stale = new Date(now.getTime() - 60 * 60 * 1000);
  const { db, jobs } = jobStore([{ id: "job-a", status: "CLAIMED", claimExpiresAt: stale }]);
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => ({ source: "math" }) as any
  });
  assert.equal(summary.recovered, 1);
  assert.equal(summary.completed, 1);
  assert.equal(jobs[0]!.status, "DONE");
});

test("a running job renews its fenced lease and stops the heartbeat when settled", async () => {
  const { db, jobs } = jobStore([{ id: "job-renew" }]);
  const expiry: { initial: Date | null; renewed: Date | null } = { initial: null, renewed: null };
  let renewalWrites = 0;
  const originalUpdateMany = db.modelFitJob.updateMany;
  db.modelFitJob.updateMany = (async (args: any) => {
    if (args.data.claimExpiresAt && args.data.status === undefined) renewalWrites++;
    return originalUpdateMany(args);
  }) as any;
  const summary = await processModelFitJobs(db, {
    now: new Date(),
    batchSize: 1,
    leaseRenewIntervalMs: 5,
    runFit: async () => {
      expiry.initial = jobs[0]!.claimExpiresAt;
      await new Promise((resolve) => setTimeout(resolve, 35));
      expiry.renewed = jobs[0]!.claimExpiresAt;
      return { source: "renewed" } as any;
    }
  });
  assert.equal(summary.completed, 1);
  assert.ok(expiry.initial && expiry.renewed);
  assert.ok(expiry.renewed.getTime() > expiry.initial.getTime());
  assert.ok(renewalWrites > 0);
  const writesAtSettle = renewalWrites;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(renewalWrites, writesAtSettle);
  assert.equal(jobs[0]!.claimExpiresAt, null);
});

test("a renewed lease never extends a replacement worker's token", async () => {
  const { db, jobs } = jobStore([{ id: "job-stale-renew" }]);
  const replacementExpiry = new Date(Date.now() + 60_000);
  let observedExpiry: Date | null = null;
  const summary = await processModelFitJobs(db, {
    now: new Date(),
    batchSize: 1,
    leaseRenewIntervalMs: 5,
    runFit: async () => {
      jobs[0]!.leaseToken = "replacement-token";
      jobs[0]!.attempts++;
      jobs[0]!.claimExpiresAt = replacementExpiry;
      await new Promise((resolve) => setTimeout(resolve, 35));
      observedExpiry = jobs[0]!.claimExpiresAt;
      return { source: "stale" } as any;
    }
  } as any);
  assert.equal(summary.completed, 0);
  assert.equal(jobs[0]!.leaseToken, "replacement-token");
  assert.equal(observedExpiry, replacementExpiry);
  assert.equal(jobs[0]!.result, null);
});

test("an expired worker cannot overwrite a reclaimed job and observes its DONE completion", async () => {
  const { db, jobs } = jobStore([{ id: "job-a" }]);
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => {
      const renewed = await processModelFitJobs(db, {
        now: new Date(now.getTime() + DAY),
        batchSize: 1,
        runFit: async () => ({ source: "renewed" }) as any
      });
      assert.equal(renewed.completed, 1);
      return { source: "expired" } as any;
    }
  });
  assert.equal(summary.completed, 1);
  assert.deepEqual(jobs[0]!.result, { source: "renewed" });
});

test("a second in-flight job for the same user is not claimed or run", async () => {
  const { db, jobs } = jobStore([
    { id: "job-a", status: "CLAIMED", claimExpiresAt: new Date(now.getTime() + DAY) },
    { id: "job-b" }
  ]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  assert.equal(jobs[1]!.status, "PENDING");
  assert.equal(jobs[1]!.attempts, 0);
  assert.equal(summary.claimed, 0);
});

test("the per-user daily fit cap defers the job instead of dropping it", async () => {
  const { db, jobs } = jobStore([
    { id: "done-1", status: "DONE", updatedAt: new Date(now) },
    { id: "done-2", status: "DONE", updatedAt: new Date(now) },
    { id: "job-c" }
  ]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  const pending = jobs.find((row) => row.id === "job-c")!;
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.lastError, "user_daily_limit");
  assert.equal(pending.attempts, 0, "a quota deferral does not consume an attempt");
  const nextDay = new Date(now);
  nextDay.setUTCHours(24, 0, 0, 0);
  assert.equal(pending.notBefore?.getTime(), nextDay.getTime());
  assert.equal(summary.skipped, 1);
});

test("a batch crossing UTC midnight checks each claim against its own day", async (t) => {
  const beforeMidnight = new Date(now.getTime() - 1);
  t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight.getTime() });
  const { db } = jobStore([
    { status: "DONE", updatedAt: beforeMidnight },
    { status: "DONE", updatedAt: beforeMidnight },
    { userId: otherUserId },
    { userId }
  ]);
  const runs: string[] = [];
  await processModelFitJobs(db, {
    batchSize: 2, runFit: async (_db, input) => {
      runs.push(input.userId);
      t.mock.timers.setTime(now.getTime());
      return { source: "math" } as any;
    }
  });
  assert.deepEqual(runs, [otherUserId, userId]);
});

test("a cancelled job is not claimed or run", async () => {
  const { db, jobs } = jobStore([{ id: "job-x", cancelRequestedAt: new Date(now) }]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  assert.equal(jobs[0]!.status, "CANCELLED");
  assert.equal(summary.skipped, 1);
});

test("failures retry with a notBefore backoff up to three attempts", async () => {
  const first = jobStore([{ id: "job-d", attempts: 0 }]);
  const firstSummary = await processModelFitJobs(first.db, {
    now,
    batchSize: 1,
    runFit: async () => {
      throw new Error("AI_TIMEOUT");
    }
  });
  assert.equal(firstSummary.failed, 1);
  assert.equal(first.jobs[0]!.status, "PENDING");
  assert.equal(first.jobs[0]!.lastError, "AI_TIMEOUT");
  assert.ok(first.jobs[0]!.notBefore!.getTime() > now.getTime());
  // The retry is not claimed before its backoff expiry.
  const tooSoon = await processModelFitJobs(first.db, {
    now,
    batchSize: 1,
    runFit: async () => ({ source: "early" }) as any
  });
  assert.equal(tooSoon.claimed, 0);

  const last = jobStore([{ id: "job-e", attempts: 2 }]);
  await processModelFitJobs(last.db, {
    now,
    batchSize: 1,
    runFit: async () => {
      throw new Error("AI_TIMEOUT");
    }
  });
  assert.equal(last.jobs[0]!.status, "FAILED");
  assert.equal(last.jobs[0]!.attempts, 3);
});

test("saving a third failure cannot discard a correction merged into the claimed job", async () => {
  const dayKey = "2026-12-12";
  const { db, jobs } = jobStore([{
    attempts: 2, requestedRevision: 1, dedupeKey: habitFitDedupeKey({ habitId, dayKey })
  }]);
  const update = db.modelFitJob.updateMany.bind(db.modelFitJob);
  Object.assign(db.modelFitJob, {
    async updateMany(args: any) {
      if (args.data.status === "FAILED") {
        const receipt = await enqueueHabitFitCheck(db, { userId, habitId, dayKey, scope: "habit", source: "correction" });
        assert.equal(receipt?.merged, true);
      }
      return update(args);
    }
  });
  await processModelFitJobs(db, {
    now, batchSize: 1, runFit: async () => { throw new Error("FIT_TIMEOUT"); }
  });
  assert.equal(jobs[0]!.requestedRevision, 2);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.attempts, 0);
  assert.equal(jobs[0]!.notBefore, null);
  assert.equal(jobs[0]!.leaseToken, null);
  const retry = await processModelFitJobs(db, {
    now, batchSize: 1, runFit: async (_db, _input, fence) => {
      assert.equal(fence?.requestedRevision, 2);
      return { source: "math" } as any;
    }
  });
  assert.equal(retry.completed, 1);
});

for (const status of ["FAILED", "PENDING"]) {
  test(`an owner cancellation takes precedence while the worker writes ${status}`, async () => {
    const { db, jobs } = jobStore([{ attempts: 2 }]);
    const update = db.modelFitJob.updateMany.bind(db.modelFitJob);
    Object.assign(db.modelFitJob, {
      async updateMany(args: any) {
        if (args.where.leaseToken && args.data.status === status) jobs[0]!.cancelRequestedAt = now;
        return update(args);
      }
    });
    const summary = await processModelFitJobs(db, {
      now, batchSize: 1, runFit: async () => {
        if (status === "FAILED") throw new Error("FIT_TIMEOUT");
        jobs[0]!.requestedRevision++;
        return { source: "math" } as any;
      }
    });
    assert.equal(jobs[0]!.status, "CANCELLED");
    assert.equal(jobs[0]!.lastError, "cancelled_by_owner");
    assert.equal(summary.claimed, 1);
    assert.equal(summary.skipped, 1);
  });
}

test("deferring an obsolete attempt releases the latest revision immediately", async () => {
  const { db, jobs } = jobStore([{ requestedRevision: 1 }]);
  const registry: JobRegistry = new Map([["habit_fit", {
    available: true, matches: () => true,
    prepare: () => ({
      run: async () => {
        jobs[0]!.requestedRevision++;
        throw new Error("BUSY");
      },
      completion: () => ({ data: {} })
    }),
    deferUntil: () => new Date(now.getTime() + 60_000)
  }]]);
  const summary = await runModelFitBatch(db, registry, { now, batchSize: 1 });
  assert.equal(summary.skipped, 1);
  assert.equal(jobs[0]!.requestedRevision, 2);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.attempts, 0);
  assert.equal(jobs[0]!.notBefore, null);
  assert.equal(jobs[0]!.leaseToken, null);
});

test("accepted due jobs drain at and above the admission watermark", async () => {
  for (const rows of [
    [{ id: "p1", userId: "user-1" }, { id: "p2", userId: "user-2" }],
    [{ id: "p1", userId: "user-1" }, { id: "p2", userId: "user-2" }, { id: "p3", userId: "user-3" }]
  ]) {
    const { db, jobs } = jobStore(rows);
    let runs = 0;
    const options = {
      now,
      batchSize: 2,
      jobConcurrency: 1,
      maxQueueDepth: 2,
      runFit: async () => {
        runs++;
        return { source: "math" } as any;
      }
    } as any;
    const first = await processModelFitJobs(db, options);
    const second = await processModelFitJobs(db, options);
    assert.equal(first.claimed + second.claimed, rows.length);
    assert.equal(runs, rows.length);
    assert.ok(jobs.every((row) => row.status === "DONE"));
  }
});

test("a stale selection does not consume the bounded worker's job budget", async () => {
  const { db, jobs } = jobStore([
    { id: "stale", userId, subjectId: "habit-a" },
    { id: "available", userId: otherUserId, subjectId: "habit-b" }
  ]);
  const originalFindFirst = db.modelFitJob.findFirst;
  let staleSelection = true;
  db.modelFitJob.findFirst = (async (args: any) => {
    if (staleSelection && args.where.id === "stale") {
      staleSelection = false;
      return null;
    }
    return originalFindFirst(args);
  }) as any;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 2,
    jobConcurrency: 1,
    runFit: async () => ({ source: "math" }) as any
  });
  assert.equal(summary.completed, 2);
  assert.ok(jobs.every((job) => job.status === "DONE"));
});

test("a stop signal halts claiming before the next job", async () => {
  const { db } = jobStore([{ id: "p1" }, { id: "p2" }]);
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 2,
    shouldStop: () => true,
    runFit: async () => ({ source: "math" }) as any
  });
  assert.equal(summary.claimed, 0);
});

test("an external stop aborts the active attempt and prevents later claims", async () => {
  const { db, jobs } = jobStore([
    { id: "active" },
    { id: "later", userId: otherUserId }
  ]);
  const worker = new AbortController();
  let runs = 0;
  let aborts = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 2,
    jobConcurrency: 1,
    fitTimeoutMs: 100,
    signal: worker.signal,
    runFit: async (_db, _input, fence) => {
      runs++;
      await new Promise<void>((_resolve, reject) => {
        const fallback = setTimeout(() => reject(new Error("STOP_NOT_PROPAGATED")), 20);
        fence?.signal?.addEventListener("abort", () => {
          aborts++;
          clearTimeout(fallback);
          reject(new Error("NATIVE_CANCELLED"));
        }, { once: true });
        worker.abort(new Error("WORKER_STOPPED"));
      });
      return { source: "unexpected" } as any;
    }
  });
  assert.equal(runs, 1);
  assert.equal(aborts, 1);
  assert.equal(summary.claimed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(jobs[1]!.status, "PENDING");
  assert.equal(jobs[1]!.attempts, 0);
});

test("a failed claim cancels and drains other lanes before the worker releases shared resources", async () => {
  const { db, jobs } = jobStore([{ id: "active" }, { id: "waiting", userId: otherUserId }]);
  const findFirst = db.modelFitJob.findFirst;
  let selections = 0;
  let markRunning!: () => void;
  const running = new Promise<void>(resolve => { markRunning = resolve; });
  const failure = new Error("CLAIM_UNAVAILABLE");
  db.modelFitJob.findFirst = (async (args: any) => {
    if (args.where.status === "PENDING" && !args.where.id && ++selections === 2) {
      await running;
      throw failure;
    }
    return findFirst(args);
  }) as typeof findFirst;
  let cleaned = false;
  const batch = processModelFitJobs(db, {
    now, batchSize: 3, jobConcurrency: 2, fitTimeoutMs: 500,
    runFit: async (_db, _input, fence) => {
      markRunning();
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 200);
        fence!.signal!.addEventListener("abort", () => {
          clearTimeout(timer);
          setImmediate(() => { cleaned = true; resolve(); });
        }, { once: true });
      });
      throw new Error("NATIVE_CANCELLED");
    }
  });
  await assert.rejects(batch, error => error === failure);
  assert.equal(cleaned, true);
  assert.equal(selections, 2);
  assert.deepEqual(jobs.map(job => [job.status, job.attempts]), [["PENDING", 0], ["PENDING", 0]]);
});

test("timing out during asynchronous preparation cannot start a late job", async () => {
  const { db, jobs } = jobStore([{ id: "slow-prepare" }]);
  let started = false;
  const registry: JobRegistry = new Map([["habit_fit", {
    available: true,
    matches: () => true,
    prepare: async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      return {
        run: async () => { started = true; },
        completion: () => ({ data: {} })
      };
    }
  }]]);
  const summary = await runModelFitBatch(db, registry, { now, batchSize: 1, fitTimeoutMs: 5 });
  assert.equal(started, false);
  assert.equal(summary.failed, 1);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.lastError, "FIT_TIMEOUT");
});

test("owner cancellation aborts the in-flight attempt and persists CANCELLED", async () => {
  const { db, jobs } = jobStore([{ id: "cancel-running" }]);
  let aborts = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    leaseRenewIntervalMs: 5,
    cancelPollIntervalMs: 5,
    runFit: async (_db, _input, fence) => {
      jobs[0]!.cancelRequestedAt = new Date(now);
      await new Promise<void>((_resolve, reject) => {
        const fallback = setTimeout(() => reject(new Error("OWNER_CANCEL_NOT_PROPAGATED")), 60);
        fence?.signal?.addEventListener("abort", () => {
          aborts++;
          clearTimeout(fallback);
          reject(new Error("NATIVE_CANCELLED"));
        }, { once: true });
      });
      return { source: "unexpected" } as any;
    }
  });
  assert.equal(aborts, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 0);
  assert.equal(jobs[0]!.status, "CANCELLED");
  assert.equal(jobs[0]!.lastError, "cancelled_by_owner");
});

test("a fit timeout aborts the attempt and is recorded as a retryable failure", async () => {
  const { db, jobs } = jobStore([{ id: "slow" }]);
  let attemptSignal: AbortSignal | undefined;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    fitTimeoutMs: 5,
    runFit: async (_db, _input, fence) => {
      attemptSignal = fence?.signal;
      await new Promise<void>((resolve, reject) => {
        const late = setTimeout(resolve, 40);
        attemptSignal?.addEventListener("abort", () => {
          clearTimeout(late);
          reject(new Error("NATIVE_CANCELLED"));
        }, { once: true });
      });
      return { source: "late" } as any;
    }
  });
  assert.equal(summary.failed, 1);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.lastError, "FIT_TIMEOUT");
  assert.ok(jobs[0]!.notBefore!.getTime() > now.getTime());
  assert.equal(attemptSignal?.aborted, true);
});

test("ability research jobs run through the research runner and persist only a report", async () => {
  const { db, jobs } = jobStore([
    {
      id: "research-1",
      subjectType: "ability",
      subjectId: "thinking",
      jobType: "ability_research",
      modelCode: "ability-dynamic-irt-v1"
    }
  ]);
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runResearch: async (_db, input) => {
      assert.equal(input.abilityCode, "thinking");
      return { usable: false, reason: "insufficient_or_uncalibrated_evidence" };
    }
  });
  assert.equal(summary.completed, 1);
  assert.equal(jobs[0]!.status, "DONE");
  assert.deepEqual(jobs[0]!.result, {
    usable: false,
    reason: "insufficient_or_uncalibrated_evidence"
  });
});

test("ability jobs are skipped when no research runner is configured", async () => {
  const { db, jobs } = jobStore([
    {
      id: "research-2",
      subjectType: "ability",
      subjectId: "thinking",
      jobType: "ability_research",
      modelCode: "ability-dynamic-irt-v1"
    }
  ]);
  const summary = await processModelFitJobs(db, { now, batchSize: 1 });
  assert.equal(summary.skipped, 1);
  assert.equal(jobs[0]!.lastError, "unsupported_subject");
});

test("habit research dispatches by jobType with its strict stored input, never to personal fit", async () => {
  const inputPayload = {
    schemaVersion: 1,
    abilityCode: "thinking",
    habitIndicator: "practice_volume"
  };
  const { db, jobs } = jobStore([
    {
      id: "lagged-research",
      subjectType: "habit",
      subjectId: habitId,
      jobType: "habit_ability_research",
      modelCode: "habit-ability-lag-v1",
      inputPayload
    }
  ]);
  let fitRuns = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => {
      fitRuns++;
      throw new Error("PERSONAL_FIT_MUST_NOT_RUN");
    },
    runResearch: async (_db, rawInput) => {
      const input = rawInput as any;
      assert.equal(input.jobType, "habit_ability_research");
      assert.equal(input.modelCode, "habit-ability-lag-v1");
      assert.equal(input.subjectId, habitId);
      assert.deepEqual(input.inputPayload, inputPayload);
      return { usable: false, reason: "insufficient" };
    }
  });
  assert.equal(fitRuns, 0);
  assert.equal(summary.completed, 0);
  assert.equal(summary.failed, 1, "a fabricated non-native B10 envelope must fail closed");
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.lastError, "HABIT_ABILITY_RESEARCH_ENVELOPE_INVALID");
});

test("research jobs are not starved by the personal-fit daily quota", async () => {
  const { db, jobs } = jobStore([
    { id: "fit-done-1", status: "DONE", jobType: "habit_fit", updatedAt: new Date(now) },
    { id: "fit-done-2", status: "DONE", jobType: "fit", updatedAt: new Date(now) },
    {
      id: "research-after-quota",
      subjectType: "ability",
      subjectId: "thinking",
      jobType: "ability_research",
      modelCode: "ability-dynamic-irt-v1"
    }
  ]);
  let researchRuns = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runResearch: async () => {
      researchRuns++;
      return { usable: false };
    }
  });
  assert.equal(researchRuns, 1);
  assert.equal(summary.skipped, 0);
  assert.equal(summary.completed, 1);
  assert.equal(jobs[2]!.status, "DONE");
  assert.notEqual(jobs[2]!.lastError, "user_daily_limit");
});

test("registered native-batch jobs reject malformed outcomes instead of writing DONE JSON", async () => {
  const { db, jobs } = jobStore([
    {
      id: "malformed-batch",
      subjectType: "habit",
      subjectId: habitId,
      jobType: "dual_habit_research",
      modelCode: "habit-dual-v1",
      inputPayload: { schemaVersion: 1 }
    }
  ]);
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runResearch: async () => ({ kind: "native_research_batch", executions: [] })
  });
  assert.equal(summary.completed, 0);
  assert.equal(summary.failed, 1);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.result, null);
  assert.equal(jobs[0]!.lastError, "NATIVE_RESEARCH_OUTCOME_INVALID");
});

test("pending or unknown research jobTypes fail closed without entering either runner", async () => {
  const { db, jobs } = jobStore([
    {
      id: "pending-b03",
      subjectType: "habit",
      subjectId: habitId,
      jobType: "habit_hier_map",
      modelCode: "habit-hier-map-v1"
    }
  ]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runFit: async () => {
      runs++;
      return { source: "invalid" } as any;
    },
    runResearch: async () => {
      runs++;
      return { usable: false };
    }
  });
  assert.equal(runs, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(jobs[0]!.status, "SKIPPED");
  assert.equal(jobs[0]!.lastError, "unsupported_job");
});

test("the research runner passes the attempt signal to native execution control", async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  const runtime: any = {
    native: {
      describe: async () => ({
        engineLanguage: "rust",
        protocolVersion: 1,
        schemaVersion: 2,
        adoptionAllowed: false,
        models: [{
          modelCode: "evidence-utility-v1",
          modelVersion: "0.1.0",
          researchStatus: "RESEARCH",
          modes: [{ mode: "utility", stages: ["decide", "score"] }]
        }]
      }),
      run: async (_request: unknown, control: { signal?: AbortSignal }) => {
        receivedSignal = control.signal;
        throw new Error("NATIVE_STOP");
      }
    },
    control: { timeoutMs: 1000, maxThreads: 1, memoryBudgetMb: 128 }
  };
  const runResearch = createResearchRunner(runtime);
  await assert.rejects(runResearch({} as PrismaClient, {
    userId,
    subjectType: "assistant",
    subjectId: "follow-up",
    abilityCode: "follow-up",
    jobType: "evidence_utility",
    modelCode: "evidence-utility-v1",
    jobId: "research-signal",
    asOfMs: now.getTime(),
    requestedRevision: 1,
    inputPayload: {
      schemaVersion: 1,
      states: [],
      questions: [],
      posteriorSupported: false,
      questionTextByKey: {},
      dataOrigin: "authorized_product_sample"
    }
  }, {
    jobId: "research-signal",
    leaseToken: "signal-lease",
    attempt: 1,
    requestedRevision: 1,
    signal: controller.signal
  }), /NATIVE_STOP/);
  assert.equal(receivedSignal, controller.signal);
});
