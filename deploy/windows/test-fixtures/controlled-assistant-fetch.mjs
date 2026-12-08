import { observeLoopbackServer } from "./loopback-health.mjs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

observeLoopbackServer(8080);
const originalFetch = globalThis.fetch;
const originalSpawn = childProcess.spawn;

// The production launcher deliberately clears NODE_OPTIONS. Only this test-owned
// preload carries the same controlled provider into its exact Worker child.
childProcess.spawn = (command, args, options) => {
  if (command === process.execPath && Array.isArray(args) &&
      args.includes("scripts/run-model-fit-jobs.ts") && !args.includes(import.meta.url)) {
    console.log("STEPMARK_CONTROLLED_WORKER_PRELOAD");
    return originalSpawn(command, ["--import", import.meta.url, ...args], options);
  }
  return originalSpawn(command, args, options);
};
syncBuiltinESMExports();

globalThis.fetch = async (input, init) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  if (target.href !== "https://api.openai.com/v1/chat/completions") {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) {
      throw new Error("WINDOWS_SMOKE_EXTERNAL_FETCH_BLOCKED");
    }
    return originalFetch(input, init);
  }
  console.log("STEPMARK_CONTROLLED_PROVIDER_FETCH");
  const request = JSON.parse(init?.body !== undefined ? String(init.body) :
    input instanceof Request ? await input.clone().text() : "");
  if (request.stream === true) {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{
        delta: { content: "已收到，可查看研究状态。" }, finish_reason: null
      }] })}\n\n`));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{
        delta: {}, finish_reason: "stop"
      }] })}\n\ndata: [DONE]\n\n`));
      controller.close();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  }
  const prompt = JSON.parse(request.messages[1].content);
  const practice = prompt.practiceContext && prompt.message === "我想提高泵站故障排查的推理质量" ? {
    op: "suggest", basisQuote: prompt.message, plan: {
      dimension: "thinking", title: "泵站排障", question: prompt.message,
      nextAction: "比较两个不同的故障假设", successCriteria: "用报警日志排除一个假设"
    }
  } : undefined;
  if (practice) console.log("STEPMARK_CONTROLLED_PROVIDER_PRACTICE");
  const decision = prompt.structuredDecision;
  const candidate = decision?.candidates?.find((row) =>
    row.capabilityRef.includes("intervention-rule-v1")
  );
  const actions = candidate ? [{
    kind: "request_research",
    capabilityRef: candidate.capabilityRef,
    targetRef: candidate.targetRef,
    revision: candidate.revision,
    stage: "decide",
    reason: "goal_alignment"
  }] : [{ kind: "no_action", reason: "no_relevant_work" }];
  return Response.json({
    choices: [{
      finish_reason: "stop",
      message: {
        content: JSON.stringify({
          intent: "chat",
          habitId: null,
          title: null,
          action: null,
          cue: null,
          status: null,
          when: null,
          initiationLevel: null,
          confidence: 0.8,
          quote: null,
          reply: "已收到，可查看研究状态。",
          requestRefit: false,
          followUp: null,
          goalAction: null,
          growthEvidence: [],
          practice,
          comB: [],
          actions
        })
      }
    }]
  });
};
