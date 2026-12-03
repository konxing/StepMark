import test from "node:test";
import assert from "node:assert/strict";
import { proposeAssistantCommand } from "../src/server/assistant-provider.js";
import { callAiJson } from "../src/server/ai-gateway.js";

const plan = {
  intent: "clarify",
  habitId: null,
  title: null,
  action: null,
  cue: null,
  status: null,
  when: null,
  initiationLevel: null,
  confidence: 0.9,
  quote: null,
  reply: "请补充一点。",
  followUp: "昨天还是今天？"
};

test("provider receives bounded history but returns a separately validated follow-up", async () => {
  const oldFetch = globalThis.fetch;
  const old = {
    provider: process.env.AI_ASSISTANT_PROVIDER,
    key: process.env.AI_ASSISTANT_API_KEY,
    model: process.env.AI_ASSISTANT_MODEL
  };
  try {
    process.env.AI_ASSISTANT_PROVIDER = "openai";
    process.env.AI_ASSISTANT_API_KEY = "fake-test-key";
    process.env.AI_ASSISTANT_MODEL = "fake-json-model";
    let requestBody: { messages: { role: string; content: string }[] } | null = null;
    globalThis.fetch = async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[];
      };
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    };
    const result = await proposeAssistantCommand(
      "基本不用了。",
      [{ id: "00000000-0000-4000-8000-000000000001", title: "晚间阅读" }],
      false,
      [
        { role: "user", text: "最近晚上看书。" },
        { role: "assistant", text: "晚间阅读需要提醒吗？" }
      ]
    );
    assert.ok(requestBody);
    assert.match(requestBody.messages[0]!.content, /CURRENT message can authorize changes/u);
    assert.match(requestBody.messages[1]!.content, /最近晚上看书/u);
    assert.match(requestBody.messages[1]!.content, /晚间阅读需要提醒吗/u);
    assert.equal(result.plan.intent, "clarify");
    assert.equal(result.followUp, "昨天还是今天？");
  } finally {
    globalThis.fetch = oldFetch;
    if (old.provider === undefined) delete process.env.AI_ASSISTANT_PROVIDER;
    else process.env.AI_ASSISTANT_PROVIDER = old.provider;
    if (old.key === undefined) delete process.env.AI_ASSISTANT_API_KEY;
    else process.env.AI_ASSISTANT_API_KEY = old.key;
    if (old.model === undefined) delete process.env.AI_ASSISTANT_MODEL;
    else process.env.AI_ASSISTANT_MODEL = old.model;
  }
});

test("provider bodies are cancelled before settling on declared overflow and malformed UTF-8", async (t) => {
  const config = { url: "https://api.openai.com/v1/chat/completions", key: "synthetic", model: "test-model" };
  const options = { messages: [], timeoutMs: 1000, maxTokens: 50, maxResponseBytes: 16 };
  for (const headers of [{ "content-length": "32" }, {}]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(0xff)); },
      cancel() { cancelled = true; }
    });
    const fake = t.mock.method(globalThis, "fetch", async () => new Response(body, { headers }));
    try {
      const controller = new AbortController();
      await assert.rejects(callAiJson(config, { ...options, signal: controller.signal }));
      assert.equal(cancelled, true);
      assert.equal(body.locked, false);
      assert.equal(controller.signal.aborted, false);
    } finally {
      fake.mock.restore();
    }
  }
});
