import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createAssistantStream } = require("../lib/assistant-stream.js");
const { requestApi } = require("../lib/api.js");
const { assistantHandlers } = require("../pages/index/assistant.js");
const { markdownBlocks } = require("../lib/chat-markdown.js");
const bytes = text => new TextEncoder().encode(text);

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
