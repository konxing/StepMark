import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../src/generated/prisma/client";
import { assistantRequestFingerprint, assistantRequestSchema, type AssistantRequest } from "../src/server/assistant-request";
import { readConversationHistory, readConversationAnalysisState } from "../src/server/assistant-conversation";
import { analyzeAssistantRequest } from "../src/server/assistant-analysis";

const owner = randomUUID();
const request: AssistantRequest = { requestId:randomUUID(),message:"好",localDate:"2026-12-07",consentToAI:true };

test("conversation fingerprints separate execution mode and keep delivery retry compatible", () => {
  process.env.AI_ASSISTANT_DIGEST_SECRET = "conversation-regression-fixture-secret";
  const legacy = assistantRequestFingerprint(owner, request);
  const chat = assistantRequestFingerprint(owner, {...request,responseMode:"conversation"});
  assert.notEqual(legacy, chat);
  assert.equal(chat, assistantRequestFingerprint(owner,{...request,responseMode:"conversation",stream:true}));
  assert.ok(assistantRequestSchema.safeParse(request).success);
  assert.ok(assistantRequestSchema.safeParse({...request,message:"字".repeat(16000)}).success);
  assert.equal(assistantRequestSchema.safeParse({...request,message:"字".repeat(16001)}).success,false);
});

test("durable history keeps newest whole turns within native UTF-8 response budget", async () => {
  const rows = [0,1,2].map(i => ({requestId:randomUUID(), result:{userMessage:`${i}：`+"中".repeat(16000),reply:"文".repeat(24000)}}));
  const db = {assistantAction:{findMany:async (input:{where:{userId:string}}) => {
    assert.equal(input.where.userId,owner); return rows;
  }}} as unknown as PrismaClient;
  const messages = await readConversationHistory(db,owner);
  assert.equal(messages.length,2);
  assert.equal(messages[0]!.text,rows[0]!.result.userMessage);
  assert.equal(messages[1]!.text,rows[0]!.result.reply);
  assert.ok(Buffer.byteLength(JSON.stringify(messages),"utf8") < 192*1024);
});

test("analysis status is owner scoped and never exposes provider exception text", async () => {
  const db = {modelFitJob:{findFirst:async (input:{where:{userId:string;inputPayload:{equals:string}}}) => {
    assert.equal(input.where.userId,owner); assert.equal(input.where.inputPayload.equals,request.requestId);
    return {status:"FAILED",lastError:"provider internal diagnostic secret"};
  }}} as unknown as PrismaClient;
  assert.deepEqual(await readConversationAnalysisState(db,owner,request.requestId),{
    receiptState:"failed",analysisState:"failed",errorCode:"ASSISTANT_ANALYSIS_UNAVAILABLE"
  });
});

test("history restores one terminal analysis note without leaking queue diagnostics", async () => {
  const analysisId = randomUUID();
  const row = {requestId:request.requestId,result:{userMessage:"请记录这件事",reply:"我先帮你整理。",analysisRequestId:analysisId}};
  const db = {assistantAction:{findMany:async (input:{where:{intent?:string}}) => input.where.intent ? [row] : []},
    modelFitJob:{findMany:async () => [{subjectId:request.requestId,status:"FAILED",lastError:"private upstream diagnostic"}]}} as unknown as PrismaClient;
  const messages = await readConversationHistory(db,owner);
  assert.equal(messages.length,3);
  assert.equal(messages[2]!.id,`${analysisId}:receipt`);
  assert.match(messages[2]!.text,/后台分析未完成/u);
  assert.doesNotMatch(JSON.stringify(messages),/private upstream diagnostic/u);
});

test("queued research rejects a revoked persistent grant before context or provider access", async () => {
  const grant = new Date("2026-12-07T01:00:00Z");
  const db = {user:{findUnique:async () => ({personalModelAiConsentAt:grant,personalModelAiConsentVersion:"v1",
    personalModelAiConsentRevokedAt:new Date("2026-12-07T02:00:00Z")})}} as unknown as PrismaClient;
  await assert.rejects(analyzeAssistantRequest(db,owner,{...request,consentToResearch:true,researchGrantAt:grant.toISOString()},
    "digest","session",new AbortController().signal), /ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED/u);
});
