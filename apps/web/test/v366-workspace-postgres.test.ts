import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";
import test, { after } from "node:test";
import { NextRequest } from "next/server";
import { getDb } from "../src/server/db";
import { hashPassword, issueSession, SESSION_COOKIE } from "../src/server/security";
import { GET as assistantGET, POST as assistantPOST } from "../src/app/api/v1/assistant/route";
import { GET as evidenceGET, PATCH as evidencePATCH } from "../src/app/api/v1/assistant/evidence/route";
import { POST as authorizePOST } from "../src/app/api/v1/auth/desktop/authorize/route";
import { POST as exchangePOST } from "../src/app/api/v1/auth/desktop/exchange/route";
import { POST as logoutPOST } from "../src/app/api/v1/auth/desktop/logout/route";
import { GET as goalsGET } from "../src/app/api/v1/goals/route";
import { GET as goalGET, PATCH as goalPATCH, PUT as goalPUT } from "../src/app/api/v1/goals/[id]/route";
import { PUT as consentPUT } from "../src/app/api/v1/quant/model-ai-consent/route";
import { buildAbilityEvidenceStates } from "../src/server/ability-evidence";
import { readAbilityContextTarget } from "../src/server/research/ability-context-repository";

const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
const databaseUrl = process.env.DATABASE_URL;
const database = databaseUrl === process.env.DIRECT_URL ? URL.parse(databaseUrl ?? "") : null;
assert.ok(
  scratch && basename(scratch).startsWith("stepmark-v32-pg-") && database?.protocol === "postgresql:" &&
    database.hostname === "127.0.0.1" && database.port && database.pathname === "/postgres",
  "run the workspace integration tests via with-isolated-postgres.mjs"
);
after(() => getDb().$disconnect());

const origin = "http://localhost:3000";
const assistant = "/api/v1/assistant";
const consent = "/api/v1/quant/model-ai-consent";
const evidence = `${assistant}/evidence`;
const date = new Date().toISOString().slice(0, 10);

function request(path: string, method = "GET", token?: string, body?: unknown) {
  const headers: Record<string, string> = { origin };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(origin + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

async function ownerFixture() {
  const db = getDb();
  const user = await db.user.create({ data: { credential: { create: {
    email: `workspace-${randomUUID()}@example.test`,
    passwordHash: await hashPassword("synthetic-workspace-fixture-123"),
    verifiedAt: new Date()
  } } }, select: { id: true } });
  return user.id;
}

async function exchangeDesktop(userId: string, workspace = true) {
  const browser = (await issueSession(userId, "WEB")).token;
  const codeVerifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const redirectUri = "http://127.0.0.1:54123/callback";
  const parameters = new URLSearchParams({
    code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"), state, redirect_uri: redirectUri
  });
  if (workspace) parameters.set("scope", "workspace-v1");
  const url = `${origin}/api/v1/auth/desktop/authorize?${parameters}`;
  const headers = { origin, cookie: `${SESSION_COOKIE}=${browser}` };
  if (workspace) {
    const withoutApproval = await authorizePOST(new NextRequest(url, { method: "POST", headers }));
    assert.equal(withoutApproval.status, 400);
    assert.equal((await withoutApproval.json()).error.code, "DESKTOP_APPROVAL_REQUIRED");
  }
  const authorized = await authorizePOST(new NextRequest(url, {
    method: "POST", headers, ...(workspace ? { body: new URLSearchParams({ approveScope: "workspace-v1" }) } : {})
  }));
  assert.equal(authorized.status, 303);
  const callback = new URL(authorized.headers.get("location")!);
  assert.equal(callback.searchParams.get("state"), state);
  const payload = { code: callback.searchParams.get("code"), codeVerifier, redirectUri };
  const exchange = () => exchangePOST(request("/api/v1/auth/desktop/exchange", "POST", undefined, payload));
  const response = await exchange();
  assert.equal(response.status, 200);
  const { accessToken } = await response.json();
  assert.match(accessToken, workspace ? /^sm_desktop_v2\./ : /^sm_desktop_[A-Za-z0-9_-]{43}$/u);
  assert.equal((await exchange()).status, 400);
  return accessToken as string;
}

test("workspace-v1 is explicitly issued and only updates authorized owner resources", async (t) => {
  const db = getDb();
  const owner = await ownerFixture();
  t.after(async () => { await db.user.delete({ where: { id: owner } }); });
  const outsider = await ownerFixture();
  t.after(async () => { await db.user.delete({ where: { id: outsider } }); });
  const goal = await db.goal.create({
    data: { userId: owner, title: "Workspace fixture goal", goalType: "simple", progressMode: "open" }
  });
  const other = await db.goal.create({
    data: { userId: outsider, title: "Other workspace fixture goal", goalType: "simple", progressMode: "open" }
  });
  const legacy = await exchangeDesktop(owner, false);
  const token = await exchangeDesktop(owner);
  const path = `/api/v1/goals/${goal.id}`;
  const params = { params: Promise.resolve({ id: goal.id }) };
  const foreign = { params: Promise.resolve({ id: other.id }) };
  assert.equal((await goalGET(request(path, "GET", legacy), params)).status, 403);
  assert.equal((await goalGET(request(path, "GET", token), params)).status, 200);
  assert.equal((await goalGET(request(`/api/v1/goals/${other.id}`, "GET", token), foreign)).status, 404);
  const page = await goalsGET(request("/api/v1/goals", "GET", token));
  assert.deepEqual((await page.json()).items.map((item: { id: string }) => item.id), [goal.id]);
  assert.equal((await goalPUT(request(path, "PUT", token, { expectedRevision: 0, status: "ACTIVE" }), params)).status, 403);
  assert.equal((await goalPATCH(request(path, "PATCH", token, { expectedRevision: 0, title: "Forbidden edit" }), params)).status, 403);
  assert.equal((await goalPATCH(request(path, "PATCH", token, { expectedRevision: 0, status: "ACTIVE" }), params)).status, 200);
  assert.equal((await db.goal.findUniqueOrThrow({ where: { id: goal.id } })).status, "ACTIVE");
  assert.equal((await consentPUT(request(consent, "PUT", token, { granted: true, consentUserId: outsider }))).status, 409);
  assert.equal((await logoutPOST(request("/api/v1/auth/desktop/logout", "POST", token))).status, 200);
  assert.equal((await goalsGET(request("/api/v1/goals", "GET", token))).status, 401);
});

test("real PostgreSQL fences concurrent growth, stale corrections and revoked workspace receipts", { timeout: 35_000 }, async (t) => {
  const db = getDb();
  const owner = await ownerFixture();
  t.after(async () => { await db.user.delete({ where: { id: owner } }); });
  const outsider = await ownerFixture();
  t.after(async () => { await db.user.delete({ where: { id: outsider } }); });
  const token = await exchangeDesktop(owner);
  const otherToken = (await issueSession(outsider, "WECHAT")).token;
  const editToken = (await issueSession(owner, "WECHAT")).token;
  const values = { AI_ASSISTANT_PROVIDER: "deepseek", AI_ASSISTANT_API_KEY: "synthetic-only", AI_ASSISTANT_MODEL: "deepseek-flash" };
  const previous = Object.entries(values).map(([key, value]) => {
    const old = process.env[key];
    process.env[key] = value;
    return [key, old] as const;
  });
  t.after(() => previous.forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  const sentence = "我独立核对了两份合成报告";
  const contextQuote = "昨晚睡了五小时";
  const create = { op: "create", domain: "thinking", actionQuote: sentence,
    context: { quote: contextQuote, values: { sleepHours: 5 } } };
  let answer: object = create;
  let calls = 0;
  let onProvider = () => {};
  let providerGate: Promise<void> | undefined;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const plan = answer;
    onProvider();
    await providerGate;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
      intent: "chat", habitId: null, title: null, action: null, cue: null, status: null, when: null,
      initiationLevel: null, quote: null, confidence: 0, reply: "我已分析这次核对。", growthEvidence: [plan],
      actions: [{ kind: "no_action", reason: "no_relevant_work" }]
    }) } }] });
  });
  const setGrant = async (granted: boolean) => {
    const response = await consentPUT(request(consent, "PUT", token, { granted, consentUserId: owner }));
    assert.equal(response.status, 200);
    return (await response.json()).grantedAt as string;
  };
  const researchGrantAt = await setGrant(true);
  const body = { requestId: randomUUID(), message: `${contextQuote}。今天${sentence}。`, localDate: date,
    timeZone: "UTC", consentToAI: true, consentToResearch: true, researchGrantAt,
    recordGrowthEvidence: true, growthEvidenceScope: "history-v1", consentUserId: owner };
  const send = (payload: object = body) => assistantPOST(request(assistant, "POST", token, payload));
  const read = (id: string, accessToken = token) => assistantGET(request(`${assistant}?requestId=${id}`, "GET", accessToken));
  const before = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  providerGate = resume.promise;
  onProvider = () => { before.resolve(); if (calls === 2) both.resolve(); };
  const first = send();
  const secondBody = { ...body, requestId: randomUUID() };
  let second: Promise<Response> | undefined;
  try {
    await before.promise;
    const ongoing = await read(body.requestId);
    assert.equal((await ongoing.json()).receiptState, "attempted_without_receipt");
    const duplicate = await send();
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error.code, "ASSISTANT_REQUEST_ALREADY_ATTEMPTED");
    second = send(secondBody);
    await both.promise;
  } finally {
    resume.resolve();
  }
  const [one, two] = await Promise.all([first, second!]);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  const results = await Promise.all([one.json(), two.json()]);
  assert.equal(results[0].workEvidenceAdded + results[1].workEvidenceAdded, 1);
  assert.ok(results.some((result) => result.growthEvidence.status === "needs_confirmation"));
  const savedBody = results[0].workEvidenceAdded === 1 ? body : secondBody;
  assert.equal(calls, 2);
  const row = await db.workEvidence.findFirstOrThrow({ where: { userId: owner } });
  assert.equal(row.revision, 0);
  const receipt = await (await read(savedBody.requestId)).json();
  assert.equal(receipt.receiptState, "committed");
  assert.equal(receipt.receipt.growthEvidence.entries[0].contextCandidate.status, "pending");
  assert.equal((await (await read(savedBody.requestId, otherToken)).json()).receiptState, "not_found");
  const changed = await send({ ...savedBody, recordGrowthEvidence: false });
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error.code, "ASSISTANT_REQUEST_ID_REUSED");

  const outcomeQuote = "实际发现两项差异";
  answer = { op: "enrich", evidenceId: row.id, expectedRevision: 0, anchorQuote: "刚才那次核对", outcomeQuote };
  const supplement = { ...body, requestId: randomUUID(), message: `刚才那次核对，${outcomeQuote}。` };
  const added = await send(supplement);
  assert.equal((await added.json()).workEvidenceAdded, 1);
  answer = { op: "duplicate", evidenceId: row.id, expectedRevision: 1, anchorQuote: "刚才那次核对",
    outcomeQuote: "不能通过重复提案覆盖已保存的结果" };
  const repeated = await send({ ...supplement, requestId: randomUUID() });
  assert.equal(repeated.status, 200);
  const repeatedResult = await repeated.json();
  assert.equal(repeatedResult.growthEvidence.status, "duplicate");
  assert.equal(repeatedResult.workEvidenceAdded, 0);
  const unchanged = await db.workEvidence.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(unchanged.revision, 1);
  assert.equal(unchanged.outcomeQuote, outcomeQuote);
  const late = Promise.withResolvers<void>();
  const keepWaiting = Promise.withResolvers<void>();
  providerGate = keepWaiting.promise;
  onProvider = late.resolve;
  answer = { op: "correct", evidenceId: row.id, expectedRevision: 1, anchorQuote: "刚才那次核对",
    outcomeQuote: "实际发现三项差异" };
  const revising = send({ ...body, requestId: randomUUID(), message: "刚才那次核对有误，实际发现三项差异。" });
  const itemPath = `${evidence}?id=${row.id}`;
  try {
    await late.promise;
    assert.equal((await evidencePATCH(request(itemPath, "PATCH", otherToken, {
      expectedRevision: 1, outcomeQuote: "另一人的记录"
    }))).status, 404);
    assert.equal((await evidencePATCH(request(itemPath, "PATCH", editToken, {
      expectedRevision: 1, outcomeQuote: "人工已核对为一项差异"
    }))).status, 200);
  } finally {
    keepWaiting.resolve();
  }
  const stale = await (await revising).json();
  assert.equal(stale.workEvidenceAdded, 0);
  assert.equal(stale.growthEvidence.status, "needs_confirmation");
  const retained = await db.workEvidence.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(retained.outcomeQuote, "人工已核对为一项差异");
  assert.equal(retained.revision, 2);
  const confirmed = await evidencePATCH(request(itemPath, "PATCH", token, {
    expectedRevision: 2, confirmContext: true, consentUserId: owner
  }));
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).evidence.contextCandidate.status, "confirmed");
  const selfReport = await db.workEvidence.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(selfReport.behaviorLevel, null);
  assert.equal(selfReport.independentContribution, false);
  assert.equal(buildAbilityEvidenceStates([selfReport], Date.now())[0]?.level, null);
  await assert.rejects(readAbilityContextTarget(db, {
    ownerId: owner, abilityCode: "thinking", taskId: randomUUID(), taskVersion: "reported-action-v2",
    asOfMs: Date.now(), contextEvidenceId: row.id
  }), /ABILITY_CONTEXT_TARGET_CONTEXT_UNAVAILABLE/);

  await setGrant(false);
  assert.doesNotMatch(await (await evidenceGET(request(evidence, "GET", token))).text(), /contextCandidate/);
  await setGrant(true);
  assert.doesNotMatch(await (await read(savedBody.requestId)).text(), /contextCandidate/);
  const replayed = await send(savedBody);
  assert.equal(replayed.status, 200);
  assert.doesNotMatch(await replayed.text(), /contextCandidate/);
  const oldGrant = await send({ ...body, requestId: randomUUID() });
  assert.equal(oldGrant.status, 409);
  assert.equal((await oldGrant.json()).error.code, "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED");
  assert.equal(await db.workEvidence.count({ where: { userId: owner } }), 1);
  assert.equal(calls, 5);
});
