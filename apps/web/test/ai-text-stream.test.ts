import test from "node:test";
import assert from "node:assert/strict";
import { readAiTextStream } from "../src/server/ai-gateway";
import { conversationAdvice } from "../src/server/assistant-advice";

const event = (content:string,finish_reason:string|null=null) => `data: ${JSON.stringify({choices:[{delta:{content},finish_reason}]})}\n\n`;
function response(text:string, width=7) {
  const bytes=new TextEncoder().encode(text);
  return new Response(new ReadableStream({start(controller){
    for(let index=0;index<bytes.length;index+=width) controller.enqueue(bytes.slice(index,index+width));
    controller.close();
  }}));
}

test("stream preserves split UTF-8 text and requires a successful stop marker", async () => {
  const chunks:string[]=[];
  const output=await readAiTextStream(response(event("你好🎙️")+event("完成","stop")+"data: [DONE]\n\n",1),text=>chunks.push(text));
  assert.equal(output,"你好🎙️完成");
  assert.equal(chunks.join(""),output);
  assert.equal(await readAiTextStream(response(event("完整答复")+event("","stop").trimEnd()),()=>{}),"完整答复");
});

test("token limits, filtered replies and broken connections never become completed replies", async () => {
  await assert.rejects(readAiTextStream(response(event("部分答复")+event("","length")+"data: [DONE]\n\n"),()=>{}),/AI_RESPONSE_TRUNCATED/u);
  await assert.rejects(readAiTextStream(response(event("部分答复")+event("","content_filter")+"data: [DONE]\n\n"),()=>{}),/AI_RESPONSE_INCOMPLETE/u);
  await assert.rejects(readAiTextStream(response(event("中断答复")),()=>{}),/AI_RESPONSE_INCOMPLETE/u);
  await assert.rejects(readAiTextStream(response(event("没有结束原因")+"data: [DONE]\n\n"),()=>{}),/AI_RESPONSE_INCOMPLETE/u);
});

test("provider stream size remains bounded even with unfinished SSE lines", async () => {
  await assert.rejects(readAiTextStream(response("data: "+"x".repeat(500001),65536),()=>{}),/AI_RESPONSE_TOO_LARGE/u);
});

test("a split provider promise never appears as a saved receipt, even in a partial stream", async () => {
  const chunks: string[] = [];
  const advice = conversationAdvice(text => chunks.push(text));
  await readAiTextStream(response(event("记好") + event("了。已帮你保") + event("存这次记录。") +
    event("下次可以先写两种解释。") + event("我已经记下了", "stop")), advice.write);
  assert.doesNotMatch(chunks.join(""), /记好|保存|记下/u);
  assert.equal(advice.finish(), "下次可以先写两种解释。");
  assert.equal(chunks.join(""), "下次可以先写两种解释。");
  const only = conversationAdvice(() => {});
  only.write("已经帮你记录好了！");
  assert.match(only.finish(), /回执/u);
  const plain = conversationAdvice(() => {});
  plain.write("可以先保存草稿。\n\n再核对假设。");
  assert.equal(plain.finish(), "可以先保存草稿。\n\n再核对假设。");
});

test("streaming goal claims are not receipts, while suggestions and conditional advice survive", () => {
  const chunks: string[] = [];
  const advice = conversationAdvice(text => chunks.push(text));
  advice.write("已为你添");
  advice.write("加了目标「读完认知科学」。这个目标已加入目标列表。目标创建成功！");
  advice.write("我把「阅读」加入了你的目标列表。目标进度已改为20页。");
  const suggestion = "可以添加一个目标。目标创建成功后，可以直接说读到了哪一页。";
  advice.write(suggestion);
  assert.equal(advice.finish(), suggestion);
  assert.equal(chunks.join(""), suggestion);
});

test("check-in and object-first write claims stay out of both deltas and the final reply", () => {
  const chunks: string[] = [];
  const advice = conversationAdvice(text => chunks.push(text));
  advice.write("已**打");
  advice.write("卡**！帮你把今天的完成记");
  advice.write("录下来了。打卡成功！建议先写下触发条件。已为你打卡");
  assert.deepEqual(chunks, ["建议先写下触发条件。"]);
  assert.equal(advice.finish(), "建议先写下触发条件。");
  assert.deepEqual(chunks, ["建议先写下触发条件。"]);
  const plain = conversationAdvice(() => {});
  const suggestion = "还没打卡。打卡成功后可以再补感受。可以先打卡，再把感受记录下来。";
  plain.write(suggestion);
  assert.equal(plain.finish(), suggestion);
});
