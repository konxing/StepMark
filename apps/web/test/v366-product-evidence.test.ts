import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "../src/generated/prisma/client";
import { desktopCodeHash, newDesktopCode, verifyDesktopGrant } from "../src/server/desktop-auth";
import { desktopGoalStatusAllowed, desktopTokenScope } from "../src/server/desktop-access";
import { hashToken, lookupSession, principalFromRequest } from "../src/server/security";
import { assistantRequestFingerprint, assistantRequestSchema } from "../src/server/assistant-request";
import { prepareAssistantGrowth } from "../src/server/assistant-growth-application";
import { proposeAssistantCommand } from "../src/server/assistant-provider";
import { renderDesktopConsentPage } from "../src/app/api/v1/auth/desktop/authorize/consent-page";
import { findAssistantReceipt, projectAssistantReceipt, requireMatchingAssistantRequest } from "../src/server/assistant-receipt";
import { claimAssistantRequest } from "../src/server/assistant-request-claim";
import { groundGrowthPlan } from "../src/server/work-evidence-proposal";
import { growthEvidenceFence, growthEvidencePromptView, readGrowthEvidencePool } from "../src/server/work-evidence-candidates";
import { applyAssistantGrowthEvidence } from "../src/server/work-evidence-store";
import { confirmGrowthContext, projectGrowthMetadata } from "../src/server/work-evidence-context";
import { buildAbilityEvidenceStates } from "../src/server/ability-evidence";
import {
  readAbilityContextStudy, readAbilityContextTarget, readIndependentAbilityContextLabel
} from "../src/server/research/ability-context-repository";
import { listGoals } from "../src/server/goals/queries";
import { hasLegacyAssessmentHistory, mayContinueLegacyForm } from "../src/server/legacy-assessment-access";
import { hasOwnedLegacyAttempt } from "../src/server/assessment-forms";
import { getPracticeSchedule } from "../src/server/practice-bank";
import { freezeChatRequest, permitsOriginalRequest } from "../src/app/dashboard/assistant-send-state";

const owner = "0562797f-3ee7-45be-bac4-3a53f3e2ef26";
const other = "d764ee4a-0861-4c0e-9313-faf166734360";
const report = { reportDay: "2026-12-03", timeZone: "Asia/Shanghai", timezoneOffsetMinutes: 480 };
const grantAt = Date.parse("2026-12-02T00:00:00Z");
const secret = "synthetic-v366-test-secret-with-sufficient-length";

test("desktop scope is signed, exact, tenant-scoped, and disjoint from cookies and WeChat", async () => {
  const old = process.env.RATE_LIMIT_SECRET;
  process.env.RATE_LIMIT_SECRET = secret;
  try {
    const verifier = "A".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const redirect = "http://127.0.0.1:34567/callback";
    const signed = newDesktopCode(challenge, redirect, 1_000, "workspace-v1");
    assert.deepEqual(verifyDesktopGrant(signed.code, verifier, redirect, 1_001), { nonce: signed.nonce, scope: "workspace-v1" });
    assert.notEqual(desktopCodeHash(signed.nonce, "workspace-v1"), desktopCodeHash(signed.nonce));
    const legacy = newDesktopCode(challenge, redirect, 1_000);
    assert.equal(verifyDesktopGrant(legacy.code, verifier, redirect, 1_001).scope, "read-only");
    assert.throws(() => verifyDesktopGrant(signed.code, verifier, redirect, 125_000), /INVALID_DESKTOP_CODE/);
    assert.match(renderDesktopConsentPage("/approve", "fixture", "workspace-v1"), /name="approveScope" value="workspace-v1"/);
    assert.doesNotMatch(renderDesktopConsentPage("/approve", "fixture"), /approveScope/);
  } finally {
    if (old === undefined) delete process.env.RATE_LIMIT_SECRET;
    else process.env.RATE_LIMIT_SECRET = old;
  }

  const oldToken = "sm_desktop_" + "A".repeat(43);
  const workspace = "sm_desktop_v2." + "B".repeat(43);
  const cookie = "C".repeat(43);
  const wx = "D".repeat(43);
  const expired = "sm_desktop_v2." + "E".repeat(43);
  const revoked = "sm_desktop_v2." + "F".repeat(43);
  const records = new Map([oldToken, workspace, cookie, wx, expired, revoked].map((token) => [hashToken(token), {
    userId: token === wx ? other : owner, kind: token === wx ? "WECHAT" as const : "WEB" as const,
    expiresAt: new Date(Date.now() + (token === expired ? -60_000 : 60_000)),
    revokedAt: token === revoked ? new Date() : null,
    user: { deletedAt: null, credential: { email: "fixture@example.test", verifiedAt: new Date() } }
  }]));
  const authenticate = (token: string | undefined, kind: "WEB" | "WECHAT", desktop?: boolean) =>
    lookupSession(token, kind, desktop, async (hash) => records.get(hash) ?? null);
  const request = (method: string, path: string, token: string, asCookie = false) =>
    principalFromRequest(new NextRequest("https://stepmark.test" + path, {
      method, headers: asCookie ? { cookie: "sm_session=" + token } : { authorization: "Bearer " + token }
    }), authenticate);
  assert.equal(desktopTokenScope(workspace), "workspace-v1");
  assert.equal((await request("GET", "/api/v1/habits", oldToken)).userId, owner);
  await assert.rejects(request("POST", "/api/v1/assistant", oldToken), /DESKTOP_REAUTH_REQUIRED/);
  await assert.rejects(request("PUT", `/api/v1/goals/${owner}/plan`, oldToken), /DESKTOP_REAUTH_REQUIRED/);
  await assert.rejects(request("GET", "/api/v1/measurement-evidence?view=summary", oldToken), /DESKTOP_REAUTH_REQUIRED/);
  for (const [method, path] of [
    ["POST", "/api/v1/assistant"], ["GET", "/api/v1/goals"], ["PATCH", `/api/v1/goals/${owner}`],
    ["PATCH", "/api/v1/assistant/evidence"], ["PUT", "/api/v1/quant/model-ai-consent"], ["PUT", `/api/v1/goals/${owner}/plan`],
    ["GET", "/api/v1/measurement-evidence?view=summary"]
  ] as const) assert.equal((await request(method, path, workspace)).userId, owner);
  for (const [method, path] of [
    ["PUT", `/api/v1/goals/${owner}`], ["GET", `/api/v1/goals/${owner}/evidence`],
    ["DELETE", "/api/v1/assistant/evidence"], ["GET", "/api/v1/account/export"], ["POST", `/api/v1/goals/${owner}/plan`],
    ["PUT", `/api/v1/goals/${owner}/plan/other`], ["POST", "/api/v1/measurement-evidence"],
    ["GET", "/api/v1/measurement-evidence/other"]
  ] as const) await assert.rejects(request(method, path, workspace), /DESKTOP_SCOPE_DENIED/);
  for (const token of [expired, revoked, "sm_desktop_v2." + "A".repeat(43)]) {
    await assert.rejects(request("GET", "/api/v1/assistant", token), /UNAUTHENTICATED/);
  }
  await assert.rejects(request("GET", "/api/v1/me", workspace, true), /UNAUTHENTICATED/);
  await assert.rejects(request("GET", "/api/v1/me", cookie), /UNAUTHENTICATED/);
  assert.equal((await request("GET", "/api/v1/me", cookie, true)).kind, "WEB");
  assert.equal((await request("GET", "/api/v1/me", wx)).userId, other);
  const status = { expectedRevision: 2, status: "ACTIVE" };
  assert.ok(desktopGoalStatusAllowed(status));
  assert.equal(desktopGoalStatusAllowed({ ...status, title: "fixture" } as typeof status), false);
});

test("growth context uses one mocked Provider call and requires explicit permission for prior records", async (t) => {
  const api = {
    AI_ASSISTANT_PROVIDER: "openai",
    AI_ASSISTANT_API_KEY: "fixture-only",
    AI_ASSISTANT_MODEL: "fixture-model"
  };
  const previous = Object.keys(api).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, api);
  t.after(() => previous.forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    calls++;
    const prompt = JSON.parse(String(init?.body));
    const input = JSON.parse(prompt.messages.at(-1).content);
    assert.equal(input.growthCandidates.length, 12);
    assert.equal(input.growthReport.timeZone, "Asia/Shanghai");
    assert.equal(Object.hasOwn(input.growthCandidates[0], "context"), false);
    const first = input.growthCandidates[0];
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: "chat", habitId: null, title: null, action: null, cue: null, status: null, when: null,
      initiationLevel: null, confidence: 0, quote: null, reply: "可以沿用昨天的记录。",
      growthEvidence: [{ op: "duplicate", evidenceId: first.id, expectedRevision: first.revision, anchorQuote: "昨天那次核对" }]
    }) } }] });
  });
  const db = { workEvidence: { findMany: async ({ where, take }: { where: { userId: string }; take: number }) => {
    assert.equal(where.userId, owner);
    assert.equal(take, 64);
    return Array.from({ length: 15 }, () => ({
      id: randomUUID(), revision: 0, domain: "creation", actionQuote: "我核对了两份测试报告",
      outcomeQuote: null, observedOn: null, reportDay: report.reportDay, createdAt: new Date(), modelId: "fixture"
    }));
  } } } as unknown as Prisma.TransactionClient;
  const body = assistantRequestSchema.parse({
    message: "昨天那次核对报告", requestId: randomUUID(), localDate: report.reportDay, timeZone: report.timeZone,
    consentToAI: true, recordGrowthEvidence: true
  });
  assert.equal((await prepareAssistantGrowth(db, owner, body)).prompt, undefined);
  const scoped = await prepareAssistantGrowth(db, owner, { ...body, growthEvidenceScope: "history-v1" });
  assert.ok(scoped.prompt);
  assert.equal(scoped.prompt.contextAllowed, false);
  const proposed = await proposeAssistantCommand(body.message, [], true, [], [], undefined, {
    signal: new AbortController().signal, growth: scoped.prompt
  });
  assert.equal(scoped.ground(proposed).growthEvidence?.duplicate, true);
  assert.equal(scoped.ground(proposed).growthEvidence?.reviewResubmission, undefined);
  const resubmitted = await prepareAssistantGrowth(db, owner, { ...body, growthEvidenceScope: "history-v1",
    message: "昨天那次核对，我核对了两份测试报告。" });
  const submitted = resubmitted.prompt!.candidates[0]!;
  assert.deepEqual(resubmitted.ground({ comB: [], growthEvidence: [
    { op: "duplicate", evidenceId: submitted.id, expectedRevision: submitted.revision, anchorQuote: "昨天那次核对" }
  ] }).growthEvidence?.reviewResubmission, { id: submitted.id, revision: submitted.revision });
  assert.equal(calls, 1);
});

test("one request binds every input and recovers an owner receipt without disclosing revoked research", async (t) => {
  const saved = process.env.AI_ASSISTANT_DIGEST_SECRET;
  process.env.AI_ASSISTANT_DIGEST_SECRET = secret;
  t.after(() => {
    if (saved === undefined) delete process.env.AI_ASSISTANT_DIGEST_SECRET;
    else process.env.AI_ASSISTANT_DIGEST_SECRET = saved;
  });
  const permissions = { userId: owner, consent: true, recordEvidence: true, researchConsent: true,
    researchGrantAt: new Date(grantAt).toISOString() };
  const frozen = freezeChatRequest({
    ...permissions, message: "我核对了两份报告", history: [{ role: "user", text: "比较结果" }], selectedGoalId: other
  }, new Date("2026-12-03T04:00:00Z"), randomUUID());
  const body = assistantRequestSchema.parse(frozen);
  const fingerprint = assistantRequestFingerprint(owner, body);
  for (const changes of [
    { localDate: "2026-12-04" }, { recordGrowthEvidence: false }, { history: [] },
    { selectedGoalId: owner }, { timezoneOffsetMinutes: -60 }, { researchGrantAt: "2026-12-03T00:00:00Z" }
  ]) assert.notEqual(assistantRequestFingerprint(owner, { ...body, ...changes }), fingerprint);
  assert.equal(assistantRequestFingerprint(owner, assistantRequestSchema.parse(JSON.parse(JSON.stringify(frozen)))), fingerprint);
  assert.ok(permitsOriginalRequest({ body: frozen, receiptOnly: false }, permissions));
  assert.equal(permitsOriginalRequest({ body: frozen, receiptOnly: false }, { ...permissions, userId: other }), false);
  assert.equal(permitsOriginalRequest({ body: frozen, receiptOnly: false }, { ...permissions, researchConsent: false }), false);

  const accepted = new Set<string>();
  const claimDb = {
    $queryRaw: async (_sql: TemplateStringsArray, key: string) => {
      if (accepted.has(key)) return [];
      accepted.add(key);
      return [{ key }];
    }, $executeRaw: async () => 0
  } as unknown as Parameters<typeof claimAssistantRequest>[0];
  let providerCalls = 0;
  await Promise.all([body.requestId, body.requestId.toUpperCase()].map(async (id) => {
    if (await claimAssistantRequest(claimDb, owner, id)) providerCalls++;
  }));
  assert.equal(providerCalls, 1);
  const stored = {
    messageDigest: fingerprint, createdAt: new Date(grantAt + 10_000),
    result: {
      reply: "private-research-forecast",
      progress: null, change: null, workEvidenceAdded: 1,
      researchAuthorization: { authorizedAtMs: grantAt + 1, goalRevisions: [], persistentGrantAtMs: grantAt },
      decision: { schemaVersion: 1, decisionId: "r1", outcomes: [{
        kind: "request_research", status: "queued", jobId: "j1", jobRevision: 1,
        capabilityRef: "unknown", targetRef: "t1", resultSummary: { score: "private-research-forecast" }
      }] }
    }
  };
  const db = {
    assistantAction: { findUnique: async ({ where }: { where: { userId_requestId: { userId: string; requestId: string } } }) =>
      where.userId_requestId.userId === owner && where.userId_requestId.requestId === body.requestId ? stored : null },
    user: { findFirst: async ({ where }: { where: { id: string; personalModelAiConsentAt: Date } }) => {
      assert.equal(where.id, owner);
      assert.equal(where.personalModelAiConsentAt.getTime(), grantAt);
      return null; // The original consent was revoked or replaced.
    } },
    modelFitJob: { findMany: async ({ where }: { where: { userId: string } }) => {
      assert.equal(where.userId, owner);
      return [];
    } }
  } as unknown as Prisma.TransactionClient;
  assert.equal(await findAssistantReceipt(db, other, body.requestId), null);
  const row = (await findAssistantReceipt(db, owner, body.requestId))!;
  requireMatchingAssistantRequest(row, fingerprint);
  assert.throws(() => requireMatchingAssistantRequest(row, "v2.changed"), /ASSISTANT_REQUEST_ID_REUSED/);
  assert.throws(() => requireMatchingAssistantRequest({ ...row, messageDigest: "a".repeat(64) }, fingerprint), /RECOVERY_REQUIRED/);
  const recovered = await projectAssistantReceipt(db, owner, row);
  assert.equal(recovered.receipt.workEvidenceAdded, 1);
  assert.equal(recovered.authorized, false);
  assert.doesNotMatch(JSON.stringify(recovered), /private-research-forecast|persistentGrantAtMs/);
});

test("assistant evidence distinguishes occurrences and fences corrections independently of the request", async (t) => {
  const before = process.env.AI_ASSISTANT_DIGEST_SECRET;
  process.env.AI_ASSISTANT_DIGEST_SECRET = secret;
  t.after(() => {
    if (before === undefined) delete process.env.AI_ASSISTANT_DIGEST_SECRET;
    else process.env.AI_ASSISTANT_DIGEST_SECRET = before;
  });
  type Row = { id: string; userId: string; revision: number; createdAt: Date; digest: string; context: unknown } & Record<string, unknown>;
  type EvidenceWhere = { userId: string; id: string; revision?: number };
  type ReviewJob = Pick<Prisma.ModelFitJobUncheckedCreateInput,
    "dedupeKey" | "userId" | "subjectId" | "subjectType" | "jobType" | "modelCode" | "requestedRevision" | "status" | "lastError">;
  type ReviewBarrierWhere = Pick<ReviewJob,
    "userId" | "subjectId" | "subjectType" | "jobType" | "modelCode" | "requestedRevision" | "status"> & { lastError: { in: string[] } };
  const rows: Row[] = [];
  const audits: unknown[] = [];
  const reviews = new Map<string, ReviewJob & { updatedAt: Date }>();
  const findEvidence = ({ userId, id, revision }: EvidenceWhere) => rows.find((row) =>
    row.userId === userId && row.id === id && (revision === undefined || row.revision === revision));
  const db = {
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    workEvidence: {
      findMany: async ({ where }: { where: { userId: string; rubric?: string | { in: string[] } } }) =>
        rows.filter((row) => row.userId === where.userId &&
          (typeof where.rubric === "string" ? row.rubric === where.rubric :
            !where.rubric || where.rubric.in.includes(row.rubric as string))).reverse(),
      findFirst: async ({ where }: { where: EvidenceWhere }) => {
        const row = findEvidence(where);
        return row ? { ...row } : null;
      },
      findFirstOrThrow: async ({ where }: { where: EvidenceWhere }) => {
        const row = findEvidence(where);
        assert.ok(row, "expected the saved source to exist for its owner");
        return { ...row };
      },
      create: async ({ data }: { data: Row }) => {
        assert.ok(!rows.some((row) => row.userId === data.userId && row.digest === data.digest));
        const row = { assessmentRevision: null, taskId: null, assistanceLevel: "unknown", independentContribution: false,
          taskDifficulty: "unknown", ...data, id: randomUUID(), revision: 0, createdAt: new Date(),
          reviewStatus: "provisional", abilityCode: null };
        rows.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: EvidenceWhere; data: Prisma.WorkEvidenceUpdateManyMutationInput }) => {
        const row = findEvidence(where);
        if (!row) return { count: 0 };
        const nextRevision = typeof data.revision === "object" ? row.revision + (data.revision.increment ?? 0) :
          data.revision ?? row.revision;
        Object.assign(row, data, { revision: nextRevision });
        return { count: 1 };
      }
    },
    habitEvent: { findMany: async () => [] },
    modelFitJob: {
      findUnique: async ({ where }: { where: { dedupeKey: string } }) => reviews.get(where.dedupeKey) ?? null,
      findFirst: async ({ where }: { where: ReviewBarrierWhere }) => [...reviews.values()]
        .filter((row) => row.userId === where.userId && row.subjectId === where.subjectId &&
          row.subjectType === where.subjectType && row.jobType === where.jobType && row.modelCode === where.modelCode &&
          row.requestedRevision === where.requestedRevision && row.status === where.status &&
          typeof row.lastError === "string" && where.lastError.in.includes(row.lastError))
        .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())[0] ?? null,
      count: async () => reviews.size,
      updateMany: async () => ({ count: 0 }),
      upsert: async ({ create }: { create: ReviewJob }) => {
        const row = { ...create, updatedAt: new Date() };
        reviews.set(create.dedupeKey, row);
        return row;
      }
    },
    user: { findUnique: async () => ({ personalModelAiConsentAt: new Date(grantAt), personalModelAiConsentRevokedAt: null }) },
    auditLog: { create: async ({ data }: { data: unknown }) => { audits.push(data); } }
  } as unknown as Prisma.TransactionClient;
  const actionQuote = "我核对了两份测试报告";
  const create = { op: "create", domain: "creation", actionQuote };
  const run = async (userId: string, message: string, raw: unknown, context = false) => {
    const pool = await readGrowthEvidencePool(db, userId);
    const candidates = growthEvidencePromptView(pool, message);
    return applyAssistantGrowthEvidence(db, {
      userId, requestId: randomUUID(), reportDay: report.reportDay, model: "fixture-only",
      plan: { ...groundGrowthPlan(raw, message, report, candidates, context), fence: growthEvidenceFence(pool),
        ...(context ? { contextGrantAt: grantAt } : {}) }
    });
  };
  const timing = (day: string, quote: string) => ({ day, quote, source: "stated", precision: "day" });
  const first = await run(owner, "昨天" + actionQuote, [{ ...create, timing: timing("2026-12-02", "昨天") }]);
  const id = first.entries[0]!.id;
  assert.equal((rows[0]!.observedOn as Date).toISOString().slice(0, 10), "2026-12-02");
  const reference = { anchorQuote: "昨天那次核对", evidenceId: id, expectedRevision: 0 };
  const duplicate = await run(owner, "昨天那次核对，" + actionQuote, [{ op: "duplicate", ...reference }]);
  assert.equal(duplicate.status, "duplicate");
  assert.equal(rows.length, 1);
  const unresolved = await run(owner, "昨天那次核对，" + actionQuote, [{ ...create, op: "duplicate" }]);
  assert.equal(unresolved.status, "needs_confirmation");
  assert.equal(unresolved.entries.length, 0);
  assert.equal(rows[0]!.revision, 0);
  const outcomeQuote = "实测发现遗漏两项";
  const enriched = await run(owner, `${reference.anchorQuote}，${outcomeQuote}。`, [{ op: "enrich", ...reference, outcomeQuote }]);
  assert.equal(enriched.entries[0]?.revision, 1);
  const noop = await run(owner, `${reference.anchorQuote}，${outcomeQuote}。`, [{
    op: "enrich", ...reference, expectedRevision: 1, outcomeQuote
  }]);
  assert.equal(noop.entries.length, 0);
  assert.equal(audits.length, 1);
  const stale = await run(owner, "昨天那次核对，实际遗漏三项。", [{ op: "correct", ...reference, outcomeQuote: "实际遗漏三项" }]);
  assert.equal(stale.status, "needs_confirmation");
  assert.equal(rows[0]?.outcomeQuote, outcomeQuote);
  assert.equal((await run(other, "昨天那次核对，实际遗漏三项。", [{ op: "correct", ...reference, outcomeQuote: "实际遗漏三项" }])).entries.length, 0);
  assert.deepEqual([...reviews.values()].map(({ userId, subjectId, requestedRevision }) => [userId, subjectId, requestedRevision]),
    [[owner, id, 0], [owner, id, 1]]);

  await run(owner, "今天" + actionQuote, [{ ...create, timing: timing("2026-12-03", "今天") }]);
  await run(owner, "今天第二轮" + actionQuote, [{ ...create, timing: timing("2026-12-03", "今天") }]);
  await run(owner, "之前" + actionQuote, [{ ...create, timing: { ...timing("2026-12-01", "之前"), source: "inferred" } }]);
  assert.equal(new Set(rows.map((row) => row.digest)).size, 4);
  assert.equal(rows.at(-1)?.observedOn, null);
  assert.equal(rows.at(-1)?.timePrecision, "unknown");
  assert.equal(projectGrowthMetadata(rows.at(-1)?.context).proposedTiming?.state, "inferred");

  const savedContext = await run(owner, actionQuote + "。昨晚睡了五小时。", [
    { ...create, context: { quote: "昨晚睡了五小时", values: { sleepHours: 5, stress: 9 } } }
  ], true);
  assert.equal(savedContext.entries[0]?.contextCandidate?.status, "pending");
  assert.deepEqual(savedContext.entries[0]?.contextCandidate?.values, { sleepHours: 5 });
  const metadata = rows.at(-1)?.context;
  assert.equal(confirmGrowthContext(metadata, grantAt + 1, Date.now()), null);
  const confirmed = confirmGrowthContext(metadata, grantAt, Date.now());
  assert.equal(projectGrowthMetadata(confirmed, grantAt).contextCandidate?.researchEligible, false);
});

test("B05 requires a calibrated task, timed independent evidence and authorized context", async () => {
  const at = Date.parse("2026-12-03T00:00:00Z");
  const calibrationVersion = "fixture-cal-1";
  const task = { ownerId: owner, abilityCode: "thinking" as const, taskId: randomUUID(), taskVersion: "fixture-v1", asOfMs: at };
  const context = { sleepHours: 7, source: "self_report", consent: true, reportedAtMs: at - 1000 };
  const row = {
    id: randomUUID(), revision: 0, createdAt: new Date(at - 500), observedOn: new Date(at - 500),
    reviewStatus: "system_verified", context, behaviorLevel: 2, subdimension: "logic",
    reportDay: "2026-12-02", taskDifficulty: "moderate", assistanceLevel: "independent",
    independentContribution: true, confidence: null
  };
  const profile = {
    format: "ability-context-calibration-v1", dataOrigin: "authorized_product_sample", sourceRef: "fixture",
    approvalStatus: "approved", taskId: task.taskId, taskVersion: task.taskVersion, abilityCode: task.abilityCode,
    baseline: { theta: 0, discrimination: 1, thresholds: [-2, -1, 1, 2], calibrated: true, scaleVersion: "fixture",
      calibrationVersion, effectiveFromMs: at - 2000, status: "active" }
  }; // In-memory shape only. No model was calibrated by this test.
  let candidate: unknown = context;
  let currentVersion = calibrationVersion;
  const db = {
    task: { findFirst: async () => ({ rubricVersion: task.taskVersion, calibration: {
      calibrationVersion: currentVersion, rubricVersion: task.taskVersion, effectiveFrom: new Date(at - 2000).toISOString()
    } }) },
    quantStateSnapshot: { findFirst: async () => ({ id: randomUUID(), calculatedAt: new Date(at - 1500), staleAt: null, state: profile }) },
    workEvidence: {
      findMany: async () => [{ ...row, context: candidate }],
      findFirst: async ({ where }: { where: { userId: string; rubric: string; behaviorLevel: null } }) => {
        assert.equal(where.rubric, task.taskVersion);
        assert.equal(where.behaviorLevel, null);
        return where.userId === owner ? { ...row, behaviorLevel: null, context: candidate } : null;
      }
    }
  } as unknown as Parameters<typeof readAbilityContextStudy>[0];
  assert.equal((await readAbilityContextStudy(db, task)).ratings.length, 1);
  assert.equal((await readAbilityContextTarget(db, { ...task, contextEvidenceId: row.id })).context.sleepHours, 7);
  await assert.rejects(readAbilityContextTarget(db, { ...task, ownerId: other, contextEvidenceId: row.id }), /CONTEXT_UNAVAILABLE/);
  for (const invalid of [null, { ...context, consent: false }, { ...context, reportedAtMs: at + 1 },
    { ...context, sleepHours: undefined }, { format: "assistant-growth-v1", context }]) {
    candidate = invalid;
    await assert.rejects(readAbilityContextTarget(db, { ...task, contextEvidenceId: row.id }), /CONTEXT_UNAVAILABLE/);
  }
  currentVersion = "fixture-cal-2";
  await assert.rejects(readAbilityContextStudy(db, task), /CALIBRATION_UNAVAILABLE/);
  await assert.rejects(readIndependentAbilityContextLabel(db, { ...task, issuedAtMs: at, target: {
    targetKey: "future", targetFromMs: at, targetThroughMs: at + 86_400_000 - 1
  } }), /LABEL_WINDOW_OPEN/);
  const daily = buildAbilityEvidenceStates([{
    ...row, domain: "thinking", abilityCode: "thinking", taskId: task.taskId, rubric: "reported-action-v2"
  }], at);
  assert.equal(daily[0]?.level, null);
});

test("goal paging is stable and legacy assessment eligibility never starts a new cohort", async () => {
  type GoalArgs = Parameters<Parameters<typeof listGoals>[0]["goal"]["findMany"]>[0];
  const source = Array.from({ length: 51 }, (_, index) => ({
    id: String(100 + index), userId: owner, updatedAt: new Date(report.reportDay)
  })).reverse();
  const db = { goal: { findMany: async (query: GoalArgs) => {
    assert.equal(query.where.userId, owner);
    assert.deepEqual(query.orderBy, [{ updatedAt: "desc" }, { id: "desc" }]);
    return source.slice(query.skip, query.skip + query.take);
  } } } as unknown as Parameters<typeof listGoals>[0];
  const first = await listGoals(db, owner, { offset: 0 });
  assert.equal(first.items.length, 50);
  assert.equal(first.nextOffset, 50);
  const last = await listGoals(db, owner, { offset: 50 });
  assert.equal(last.items.length, 1);
  assert.equal(last.nextOffset, null);
  assert.equal(new Set([...first.items, ...last.items].map(({ id }) => id)).size, 51);
  const forms = [
    { code: "logic-a-v1", status: "ready", attempted: 0, integrityStatus: "verified" },
    { code: "logic-b-v1", status: "locked", attempted: 0, integrityStatus: "verified" }
  ];
  assert.equal(mayContinueLegacyForm(forms, "logic-a-v1"), false);
  assert.equal(hasLegacyAssessmentHistory(forms), false);
  assert.ok(getPracticeSchedule("conditional", [], report.reportDay).item);
  forms[0] = { ...forms[0]!, status: "in_progress", attempted: 1 };
  assert.equal(mayContinueLegacyForm(forms, "logic-a-v1"), true);
  assert.equal(mayContinueLegacyForm(forms, "logic-b-v1"), false);
  assert.equal(await hasOwnedLegacyAttempt({
    assessmentAttempt: { findFirst: async ({ where }: { where: { userId: string } }) => {
      assert.equal(where.userId, owner);
      return null;
    } }
  } as unknown as Parameters<typeof hasOwnedLegacyAttempt>[0], owner), false);
});
