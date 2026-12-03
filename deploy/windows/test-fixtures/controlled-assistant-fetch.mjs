const originalFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  if (String(input) !== "https://api.openai.com/v1/chat/completions") {
    return originalFetch(input, init);
  }
  const request = JSON.parse(String(init?.body));
  const prompt = JSON.parse(request.messages[1].content);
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
          comB: [],
          actions
        })
      }
    }]
  });
};
