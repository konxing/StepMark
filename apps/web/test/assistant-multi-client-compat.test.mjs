import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const route = read("../src/app/api/v1/assistant/route.ts");
const analysis = read("../src/server/assistant-analysis.ts");
const request = read("../src/server/assistant-request.ts");
const execute = read("../src/server/assistant-execute.ts");
const miniapp = read("../../wechat-miniapp/pages/index/assistant.js");
const miniRequest = read("../../wechat-miniapp/pages/index/assistant-send-state.js");

test("the assistant API keeps the request and response shape the mini-program consumes", () => {
  assert.match(route, /boundedJson\(request, z\.union\(\[assistantRequestSchema, confirmPracticeRequest\]\), 384 \* 1024\)/);
  for (const key of [
    "message",
    "requestId",
    "localDate",
    "consentToAI",
    "includeGoalContext",
    "selectedGoalId",
    "consentUserId",
    "recordGrowthEvidence",
    "history", "historyRefs", "growthEvidenceScope", "researchGrantAt", "personalGrowthContext", "practiceScope", "selectedPractice"
  ]) {
    assert.match(request, new RegExp(`\\b${key}\\b`), `route must accept ${key}`);
    assert.match(miniRequest, new RegExp(`\\b${key}\\b`), `mini-program sends ${key}`);
  }
  // GET status stays {configured,userId}; POST preserves execution fields and followUp.
  assert.match(route, /configured/);
  assert.match(route, /userId/);
  assert.match(route, /const result = await analyzeAssistantRequest[\s\S]+NextResponse\.json\(result, \{ headers \}\)/);
  assert.match(analysis, /\.\.\.executed, analysisIntent: allowed\.intent, followUp:/);
  for (const key of ["reply", "change", "progress", "workEvidenceAdded", "goal"]) {
    assert.match(miniapp, new RegExp(`result\\.${key}\\b`), `mini-program reads ${key}`);
    assert.match(execute, new RegExp(`\\b${key}\\b`), `executor must still return ${key}`);
  }
});

test("B08 persisted proposals use the existing gate without a second native/UI path", () => {
  assert.match(route, /readEvidenceUtilityFollowUpDecision/);
  assert.match(analysis, /evaluateEvidenceUtilityFollowUp/);
  assert.match(analysis, /requestId: body\.requestId/);
  assert.match(analysis, /recentFollowUpCount/);
  assert.match(analysis, /durable/);
  assert.doesNotMatch(route + analysis, /RustResearchAdapter|runEvidenceUtilityResearch/);
});

test("stopping or losing the background worker never blocks chat", () => {
  for (const source of [route, execute]) {
    assert.doesNotMatch(source, /runHabitModelFit/);
    assert.doesNotMatch(source, /proposeHabitModelAdaptation/);
    assert.doesNotMatch(source, /processModelFitJobs/);
    assert.doesNotMatch(source, /run-model-fit-jobs/);
  }
  // The assistant may only enqueue a review; the bounded worker decides.
  assert.match(execute, /enqueueHabitFitCheck/);
});
