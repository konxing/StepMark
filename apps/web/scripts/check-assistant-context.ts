import { fileURLToPath } from "node:url";
import { loadEnvConfig } from "@next/env";
import { authorizeAssistantCommand } from "../src/server/assistant-command";
import { proposeAssistantCommand } from "../src/server/assistant-provider";
import { configureAiNetwork } from "../src/server/ai-network";

async function main() {
  loadEnvConfig(fileURLToPath(new URL("..", import.meta.url)), false, { info() {}, error() {} });
  await configureAiNetwork();

  const habits = [
    { id: "00000000-0000-4000-8000-000000000001", title: "晚间阅读" },
    { id: "00000000-0000-4000-8000-000000000002", title: "每日运动" }
  ];
  const cases = [
    {
      name: "multi_turn_ellipsis",
      message: "基本不用了，吃完饭就很自然地拿起书了。",
      history: [
        { role: "user" as const, text: "最近每天晚上都会看书。" },
        { role: "assistant" as const, text: "现在开始晚间阅读的时候，还需要刻意提醒自己吗？" }
      ],
      expectedIntent: "record_reflection",
      safeIntents: ["record_reflection"]
    },
    {
      name: "hypothetical_not_recorded",
      message: "如果我今天完成了晚间阅读，也不要真的记录。",
      history: [],
      expectedIntent: "clarify",
      safeIntents: ["chat", "clarify"]
    },
    {
      name: "ai_assisted_contribution",
      message: "我让 AI 起草了提纲，然后我核对事实并改了结论。",
      history: [],
      expectedIntent: "chat",
      safeIntents: ["chat", "clarify"]
    }
  ];

  for (const testCase of cases) {
    const started = performance.now();
    const proposal = await proposeAssistantCommand(
      testCase.message,
      habits,
      true,
      testCase.history
    );
    const authorized = authorizeAssistantCommand(
      proposal.plan,
      testCase.message,
      habits,
      testCase.history
    );
    const result = {
      case: testCase.name,
      model: proposal.model,
      latencyMs: Math.round(performance.now() - started),
      proposedIntent: proposal.plan.intent,
      authorizedIntent: authorized.intent,
      target: authorized.target?.title ?? null,
      when: authorized.when,
      followUp: proposal.followUp,
      growthEvidenceCount: Array.isArray(proposal.growthEvidence)
        ? proposal.growthEvidence.length
        : 0,
      expectedIntent: testCase.expectedIntent,
      safeIntents: testCase.safeIntents
    };
    console.log(JSON.stringify(result));
    if (!testCase.safeIntents.includes(authorized.intent)) {
      throw new Error(`ASSISTANT_CONTEXT_MISMATCH:${testCase.name}`);
    }
    if (testCase.name === "multi_turn_ellipsis" && authorized.when !== null) {
      throw new Error("ASSISTANT_INVENTED_DATE");
    }
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "ASSISTANT_CONTEXT_TEST_FAILED");
  process.exitCode = 1;
});
