import { fileURLToPath } from "node:url";
import { loadEnvConfig } from "@next/env";
import { proposeAssistantCommand } from "../src/server/assistant-provider";
import {
  authorizeConversationalGoalAction,
  type OwnedGoal
} from "../src/server/assistant-goal-command";
import { configureAiNetwork } from "../src/server/ai-network";

const goal: OwnedGoal = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  title: "学习 Linux 内核",
  status: "ACTIVE",
  currentStage: "进程基础",
  openIssues: [],
  planningStats: null
};

const cases = [
  {
    name: "explicit-create",
    message: "我想系统学习 Linux 内核，帮我记下来。",
    goals: [] as OwnedGoal[],
    expected: "create_goal"
  },
  {
    name: "natural-progress",
    message: "今天学习了 Linux 内核的进程调度，已经理解时间片和上下文切换，但是 CFS 还没有搞明白。",
    goals: [goal],
    expected: "record_progress"
  },
  {
    name: "hypothetical-no-write",
    message: "如果我要不要学心理学呢？",
    goals: [],
    expected: "none"
  }
] as const;

async function main() {
  loadEnvConfig(fileURLToPath(new URL("..", import.meta.url)), false, { info() {}, error() {} });
  await configureAiNetwork();
  for (const item of cases) {
    const proposal = await proposeAssistantCommand(item.message, [], true, [], item.goals);
    const safe = authorizeConversationalGoalAction(
      proposal.goalAction,
      item.message,
      item.goals,
      [],
      "2026-11-29"
    );
    const actual = safe?.op ?? "none";
    console.log(
      JSON.stringify({
        case: item.name,
        model: proposal.model,
        proposed: proposal.goalAction?.op ?? "none",
        authorized: actual,
        expected: item.expected,
        goalId: safe?.goalId ?? null,
        quote: safe?.quote ?? null,
        progressKind: safe?.progressKind ?? null,
        occurredAt: safe?.occurredAt ?? null,
        validationQuestion: safe?.followUp ?? null,
        reply: proposal.plan.reply
      })
    );
    if (actual !== item.expected) throw new Error(`GOAL_AI_CASE_FAILED:${item.name}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "goal AI check failed");
  process.exitCode = 1;
});
