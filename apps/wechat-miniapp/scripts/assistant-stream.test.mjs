import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createAssistantStream } = require("../lib/assistant-stream.js");
const { requestApi } = require("../lib/api.js");
const { assistantHandlers } = require("../pages/index/assistant.js");
const { markdownBlocks } = require("../lib/chat-markdown.js");
const bytes = text => new TextEncoder().encode(text);

test("a missing outcome differs from an explicit miss even when eligible and completed match", () => {
  const { habitHandlers } = require("../pages/index/habits.js");
  assert.equal(habitHandlers.auditStateLabel(true, false, "UNKNOWN"), "状态未明确");
  assert.equal(habitHandlers.auditStateLabel(true, false, "MISSED"), "有机会但未执行");
});

test("frozen history identifies the committed conversation, excluding receipts and local notices", () => {
  const { freezeChatRequest } = require("../pages/index/assistant-send-state.js");
  const requestId = "00000000-0000-4000-8000-000000000003";
  const history = [
    { requestId, role: "user", text: "今天做了" },
    { requestId, role: "assistant", text: "感觉怎么样？" },
    { requestId, role: "assistant", text: "回执", excludeFromContext: true },
    { requestId: "local", role: "assistant", text: "本地提示" }
  ];
  const body = freezeChatRequest({ history, message: "补一句感受" });
  assert.deepEqual(body.historyRefs, [requestId + ":user", requestId + ":assistant"]);
  assert.equal(body.history.length, 3);
});

test("coaching style follows summary permission and can never silently change on retry", () => {
  const { freezeChatRequest, permitsOriginalRequest } = require("../pages/index/assistant-send-state.js");
  const input = { userId: "owner", history: [], coachingStyle: "steps" };
  assert.equal(freezeChatRequest(input).coachingStyle, undefined);
  assert.equal(freezeChatRequest({ ...input, personalGrowth: true, coachingStyle: "unknown" }).coachingStyle, undefined);
  const pending = { body: freezeChatRequest({ ...input, personalGrowth: true, encouragementEnabled: true }) };
  assert.equal(pending.body.coachingStyle, "steps");
  assert.equal(pending.body.encouragementEnabled, undefined);
  const enabled = { chatConsentUser: "owner", chatConsent: true, personalGrowth: true, coachingStyle: "steps" };
  assert.ok(permitsOriginalRequest(pending, enabled));
  assert.equal(permitsOriginalRequest(pending, { ...enabled, coachingStyle: "" }), false);
  assert.equal(permitsOriginalRequest(pending, { ...enabled, coachingStyle: "questions" }), false);
  assert.equal(permitsOriginalRequest(pending, { ...enabled, personalGrowth: false }), false);
});

test("a committed sticker decorates one assistant bubble across streaming, polling and history", async t => {
  const { restoreChatHistoryMessages } = require("../pages/index/assistant.js");
  const { boundedChatHistory } = require("../pages/index/assistant-send-state.js");
  const previous = globalThis.wx;
  globalThis.wx = { getStorageSync: () => "session" };
  t.after(() => { globalThis.wx = previous; });
  const owner = "owner";
  const pending = { requestId: "analysis", sourceId: "turn" };
  const receipt = { conversationRequestId: "turn", analysisNotice: "记录已核对", encouragement: "highFive" };
  const view = {
    ...assistantHandlers, pendingAnalysis: [pending],
    data: { authenticated: true, chatConsentUser: owner, chatConsent: true, chatAvailability: "ready",
      chatInput: "今天做了", chatMessages: [], personalGrowth: true, coachingStyle: "concise" },
    newRequestId: () => "turn",
    setData(update) { Object.assign(this.data, update); },
    async api(path, method, data, auth, task, event) {
      if (method === "GET") return { userId: owner, receipt };
      assert.equal(data.coachingStyle, "concise");
      event({ kind: "delta", text: "收" });
      assert.equal(this.data.chatMessages.at(-1).sticker, undefined);
      return { reply: "收到。", encouragement: "highFive" };
    }
  };
  await view.sendChat();
  assert.equal(view.data.chatMessages.at(-1).sticker?.src, "/stickers/highFive.webp");
  delete view.data.chatMessages.at(-1).sticker;
  const run = view.pollGrowthAnalysis(pending);
  view.growthAnalysisRuns.get(pending.requestId).finishWait();
  await run;
  assert.equal(view.data.chatMessages.length, 2);
  assert.equal(view.data.chatMessages.at(-1).text, "收到。");
  const saved = restoreChatHistoryMessages([
    { id: "turn:user", turnId: "turn", role: "user", text: "今天做了" },
    { id: "turn:assistant", turnId: "turn", role: "assistant", text: "收到。", receipt },
    { id: "analysis:receipt", turnId: "turn", role: "assistant", text: receipt.analysisNotice }
  ]);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].sticker.src, "/stickers/highFive.webp");
  assert.deepEqual(saved[1].sticker, view.data.chatMessages.at(-1).sticker);
  assert.deepEqual(boundedChatHistory(saved), [{ role: "user", text: "今天做了" }, { role: "assistant", text: "收到。" }]);
  const [unsafe] = restoreChatHistoryMessages([{ id: "turn:assistant", role: "assistant", text: "收到。",
    sticker: { src: "https://example.test/untrusted" },
    receipt: { encouragement: "https://example.test/not-a-sticker" } }]);
  assert.equal(unsafe.sticker, undefined);
});

test("mobile Markdown renders a Chinese plan with lists, code and a scrollable table as safe nodes", () => {
  const blocks = markdownBlocks('# 今天的计划 🌱\n先做 **最小行动**，再检查 `result`。\n1. 写下目标\n2. 记录反馈\n```python\nprint("你好")\n```\n| 行动 | 反馈 |\n| --- | --- |\n| 阅读十分钟 | 写一句感受 |\n<script>alert(1)</script>');
  const nodes = [];
  const visit = value => { for (const entry of value) { nodes.push(entry); if (entry.children) visit(entry.children); } };
  for (const block of blocks) visit(block.nodes);
  const names = nodes.map(node => node.name).filter(Boolean);
  for (const name of ["h1","strong","code","ol","li","pre","table","th","td"]) assert.ok(names.includes(name));
  assert.equal(blocks.find(block => block.kind === "table").scroll, true);
  assert.equal(blocks.find(block => block.kind === "code").scroll, true);
  assert.ok(nodes.some(node => node.type === "text" && node.text === '<script>alert(1)</script>'));
  assert.ok(nodes.some(node => node.type === "text" && node.text === 'print("你好")'));
  assert.ok(!names.includes("script"));
});

test("assistant SSE preserves Chinese and emoji split at every byte and returns the saved completion", () => {
  const deltas = [];
  const stream = createAssistantStream(({text}) => deltas.push(text));
  const result = { reply: "先迈出一步 🌱", analysisRequestId: "analysis-1" };
  const wire = `event: delta\r\ndata: ${JSON.stringify({text:result.reply})}\r\n\r\nevent: complete\ndata: ${JSON.stringify(result)}\n\n`;
  for (const byte of bytes(wire)) stream.push(Uint8Array.of(byte).buffer);
  assert.equal(deltas.join(""), result.reply);
  assert.deepEqual(stream.finish(), result);
  const recovered = createAssistantStream(() => {});
  recovered.push(bytes(JSON.stringify(result)).buffer);
  assert.deepEqual(recovered.finish(), result);
});

test("chunked transport delivers partial text before its final receipt", async t => {
  const original = globalThis.wx;
  t.after(() => { globalThis.wx = original; });
  const deltas = [];
  globalThis.wx = { request(options) {
    assert.equal(options.enableChunked, true);
    return { onChunkReceived(callback) {
      queueMicrotask(() => {
        callback({ data: bytes('event: delta\ndata: {"text":"开始"}\n\n').buffer });
        assert.deepEqual(deltas, ["开始"]);
        callback({ data: bytes('event: complete\ndata: {"reply":"开始"}\n\n').buffer });
        options.success({ statusCode:200 });
      });
    } };
  } };
  const result = await requestApi({apiBase:"https://stepmark.xin",path:"/api/v1/assistant",method:"POST",
    accessToken:"fixture",data:{stream:true},onEvent:event => deltas.push(event.text)});
  assert.equal(result.reply, "开始");
});

test("stopping a mobile reply retains partial text and clears the pending write without another POST", async t => {
  const original = globalThis.wx;
  t.after(() => { globalThis.wx = original; });
  globalThis.wx = { getStorageSync: () => "fixture-token" };
  let posts = 0;
  const page = { ...assistantHandlers,
    data:{authenticated:true,chatConsentUser:"user-a",chatConsent:true,chatAvailability:"ready",
      chatInput:"帮我开始",chatMessages:[]},
    setData(update) { Object.assign(this.data,update); },
    api(path,method,body,auth,onTask,onEvent) {
      posts += 1;
      return new Promise((resolve,reject) => {
        onTask({abort() { reject(new Error("aborted")); }});
        onEvent({kind:"delta",text:"先写下一个最小行动。"});
      });
    }
  };
  const sending = page.sendChat();
  assert.equal(page.data.chatMessages.at(-1).text,"先写下一个最小行动。");
  page.stopChatGeneration();
  await sending;
  assert.equal(posts,1);
  assert.equal(page.pendingChat,null);
  assert.equal(page.data.chatBusy,false);
  assert.equal(page.data.chatMessages.at(-1).streaming,false);
  assert.match(page.data.chatStatus,/已停止生成/);
});

test("recovered analysis accepts the owner research decision, persists its receipt and resumes only with the same grant", async t => {
  const original = {wx:globalThis.wx,getApp:globalThis.getApp,setTimeout:globalThis.setTimeout,clearTimeout:globalThis.clearTimeout};
  t.after(() => Object.assign(globalThis,original));
  const storage = new Map();
  globalThis.wx = { getStorageSync: () => "token-a", setStorageSync: (key,value) => storage.set(key,structuredClone(value)) };
  globalThis.getApp = () => ({globalData:{apiBase:"https://stepmark.xin"}});
  globalThis.setTimeout = callback => { queueMicrotask(callback); return 1; };
  globalThis.clearTimeout = () => {};
  const grantAt = "2026-12-07T00:00:00.000Z";
  const queued = {decisionId:"decision-a",outcomes:[{status:"queued",jobStatus:"PENDING"}]};
  const completed = {decisionId:"decision-a",outcomes:[{status:"completed",jobStatus:"DONE"}]};
  let reads = 0;
  const createPage = () => ({...assistantHandlers,
    data:{chatConsent:true,researchConsent:true,chatConsentUser:"owner-a",chatInput:"",chatMessages:[]},
    researchGrantAt:grantAt,pendingAnalysis:[{requestId:"analysis-a",sourceId:null}],
    setData(update) { Object.assign(this.data,update); },
    async api() {
      reads += 1;
      return reads === 1 ? {userId:"owner-a",receipt:{reply:"已保存"},decision:queued}
        : {userId:"owner-a",decision:completed};
    }
  });
  const page = createPage();
  await page.pollGrowthAnalysis(page.pendingAnalysis[0]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.data.researchDecision.outcomes[0].jobStatus,"DONE");
  const saved = [...storage.values()].at(-1).researchReceipt;
  assert.deepEqual(saved,{requestId:"analysis-a",grantAt});
  const restored = createPage();
  await restored.restoreResearchReceipt(saved);
  assert.equal(restored.data.researchDecision.decisionId,"decision-a");
  const count = reads;
  restored.data.researchConsent = false;
  await restored.restoreResearchReceipt(saved);
  restored.data.researchConsent = true;
  restored.researchGrantAt = "2026-12-07T01:00:00.000Z";
  await restored.restoreResearchReceipt(saved);
  assert.equal(reads,count,"disabled or replaced grants never load a prior research receipt");
});
