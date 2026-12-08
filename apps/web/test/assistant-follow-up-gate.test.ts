import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import { persistAssistantFollowUpResult } from "../src/server/assistant-evidence-utility";
import {
  evaluateFollowUp,
  hasDurableAssistantReceipt
} from "../src/server/assistant-follow-up-gate";

const base = {
  followUp: "开始前你通常是什么感觉？",
  reply: "我记录了这一条。",
  message: "今天又完成了练习。",
  intent: "record_opportunity",
  recentFollowUpCount: 0,
  durable: true
};

test("a short neutral question is allowed at most once per day", () => {
  assert.equal(evaluateFollowUp(base).allowed, true);
  const again = evaluateFollowUp({ ...base, recentFollowUpCount: 1 });
  assert.equal(again.allowed, false);
  assert.equal(again.reason, "frequency_limit");
});

test("sensitive or credential requests are refused", () => {
  for (const followUp of ["请告诉我你的密码", "把银行卡号发我", "你的 API key 是多少？"]) {
    const result = evaluateFollowUp({ ...base, followUp });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "sensitive_request");
  }
});

test("duplicates of the reply and non-question noise are refused", () => {
  assert.equal(evaluateFollowUp({ ...base, followUp: base.reply }).reason, "duplicate_of_reply");
  assert.equal(evaluateFollowUp({ ...base, followUp: "嗯" }).reason, "too_short");
});

test("an explicit request not to ask is honored without treating it as evidence", () => {
  const result = evaluateFollowUp({ ...base, message: "先别问了，我也不想说。" });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "user_declined");
});

test("a question without a durable receipt is suppressed so the limit can be enforced", () => {
  const result = evaluateFollowUp({ ...base, durable: false });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "no_durable_receipt");
});

test("ordinary chat and clarification intents never add an extra question", () => {
  assert.equal(evaluateFollowUp({ ...base, intent: "chat" }).reason, "intent_not_eligible");
  assert.equal(evaluateFollowUp({ ...base, intent: "clarify" }).reason, "intent_not_eligible");
});

test("a receipt exists for write intents and for any turn that wrote something", () => {
  assert.equal(hasDurableAssistantReceipt({ intent: "create_goal", wrote: false }), true);
  assert.equal(hasDurableAssistantReceipt({ intent: "chat", wrote: true }), true);
  assert.equal(hasDurableAssistantReceipt({ intent: "chat", wrote: false }), false);
  assert.equal(hasDurableAssistantReceipt({ intent: "clarify", wrote: false }), false);
  assert.equal(hasDurableAssistantReceipt({ intent: "check_progress", wrote: false }), false);
  assert.equal(hasDurableAssistantReceipt({ intent: "check_progress", wrote: true }), true);
});

test("follow-up persistence preserves the analysis intent and exact first response on replay", async () => {
  for (const followUp of ["开始时是什么感觉？",null]) {
    let stored:Record<string,unknown> = {reply:"习惯已建立。",change:{kind:"habit_created",habitId:"habit-1",habitTitle:"阅读"},progress:null};
    let writes=0;
    const db={assistantAction:{
      findUnique:async()=>({messageDigest:"fingerprint",intent:"create_habit",result:structuredClone(stored)}),
      updateMany:async(input:{where:{result:{equals:unknown}};data:{result:Record<string,unknown>}})=>{
        assert.deepEqual(input.where.result.equals,stored);
        stored=structuredClone(input.data.result);writes++;return{count:1};
      }
    }} as unknown as Pick<PrismaClient,"assistantAction">;
    const result={reply:"习惯已建立。",change:{kind:"habit_created" as const,habitId:"habit-1",habitTitle:"阅读"},
      progress:null,analysisIntent:"create_habit" as const,followUp};
    const input={userId:"owner-1",requestId:"request-1",messageDigest:"fingerprint",intent:"create_habit",
      followUpAsked:followUp !== null,result};
    const first=await persistAssistantFollowUpResult(db,input);
    assert.deepEqual(stored,first);
    const replay=await persistAssistantFollowUpResult(db,{...input,result:{...result,followUp:"后来的问题？"}});
    assert.deepEqual(replay,first);
    assert.equal(writes,1,"replay must keep the first committed follow-up");
  }
});

test("a competing completed receipt still wins the follow-up compare-and-swap",async()=>{
  let stored:Record<string,unknown>={reply:"已保存",change:null,progress:null};
  const winner={...stored,analysisIntent:"create_habit",followUp:null};
  const db={assistantAction:{
    findUnique:async()=>({messageDigest:"fingerprint",intent:"create_habit",result:structuredClone(stored)}),
    updateMany:async()=>{stored=winner;return{count:0};}
  }} as unknown as Pick<PrismaClient,"assistantAction">;
  const replay=await persistAssistantFollowUpResult(db,{userId:"owner-1",requestId:"request-1",messageDigest:"fingerprint",
    intent:"create_habit",followUpAsked:true,result:{reply:"已保存",change:null,progress:null,
      analysisIntent:"create_habit",followUp:"现在开始的感觉？"}});
  assert.deepEqual(replay,winner);
});
