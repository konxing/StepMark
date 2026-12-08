import assert from "node:assert/strict";
import test from "node:test";
import { conversationEstimateEvidence } from "../src/server/habit-estimate-evidence";

test("only grounded current conversation tied to a completed dated event becomes inferred evidence",()=>{
  const now=Date.parse("2026-12-08T12:00:00Z");
  const row={note:"我现在大多会自己开始。",aiQuote:"我现在大多会自己开始。",aiLevel:3,
    initiationLevel:null,aiPromptVersion:"conversation-intent-v1",
    event:{occurredAt:new Date(now),opportunityKey:"session:2026-12-08:morning"}};
  const observations=conversationEstimateEvidence([row],now);
  assert.equal(observations[0]?.source,"chat_coded");
  assert.equal(observations[0]?.level,3);
  assert.equal(observations[0]?.confidence,0.5);
  assert.deepEqual(conversationEstimateEvidence([{...row,event:null}],now),[]);
  assert.deepEqual(conversationEstimateEvidence([{...row,aiPromptVersion:"literal-self-report-v1",initiationLevel:4}],now),[]);
  const negated="我不是不用提醒就会开始，还是需要刻意提醒自己。";
  assert.deepEqual(conversationEstimateEvidence([{...row,note:negated,aiQuote:"不用提醒就会开始",aiLevel:4}],now),[]);
});
