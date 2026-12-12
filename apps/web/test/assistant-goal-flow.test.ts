import test from "node:test";
import assert from "node:assert/strict";
import { parseAssistantProposalPayload } from "../src/server/assistant-provider.ts";
import { executeGoalAction } from "../src/server/goal-service.ts";
import { authorizeConversationalGoalAction, authorizeGoalAction } from "../src/server/assistant-goal-command.ts";
import { derivedProgress, makeMockTx } from "./fixtures/goal-transaction.ts";

const command = {
  intent: "chat",
  habitId: null,
  title: null,
  action: null,
  cue: null,
  status: null,
  when: null,
  initiationLevel: null,
  confidence: 0.9,
  quote: null,
  reply: "好的"
};

test("legacy payloads without goalAction stay valid and parse to null", () => {
  const proposal = parseAssistantProposalPayload({ ...command, followUp: null }, "deepseek-flash");
  assert.equal(proposal.goalAction, null);
  assert.equal(proposal.plan.intent, "chat");
});

test("a chat goal and a follow-up without a repeated title commit to one owned goal", async () => {
  const tx = makeMockTx();
  const owner = "user-1";
  const history = [{ role: "assistant" as const, text: "目标：读完《心理学导论》" }];
  const create = authorizeConversationalGoalAction(null, "把刚才的目标建起来。", [], history);
  assert.equal(create?.op, "create_goal");
  await executeGoalAction(tx, { action: create, userId: owner, model: "fixture",
    requestId: "550e8400-e29b-41d4-a716-446655440550", messageDigest: "1".repeat(64) });
  const goal = tx.state.goals[0]!;
  assert.equal(goal.userId, owner);
  assert.equal(goal.title, "读完《心理学导论》");
  const text = "今天又读了20页。";
  const parsed = parseAssistantProposalPayload({ ...command, goalAction: {
    op: "record_progress", goalId: goal.id, kind: "learning_progress", quote: "又读了20页",
    content: "又读了20页", progressValue: 20, progressKind: "delta", confidence: 0.95
  } }, "fixture");
  const owned = [{ id: goal.id, title: goal.title, status: goal.status, revision: goal.revision }];
  const action = authorizeConversationalGoalAction(parsed.goalAction, text, owned, [], "2026-12-11", goal.id);
  assert.equal(action?.op, "record_progress");
  const request = { action, userId: owner, model: "fixture",
    requestId: "550e8400-e29b-41d4-a716-446655440551", messageDigest: "2".repeat(64) };
  await executeGoalAction(tx, request);
  await executeGoalAction(tx, request);
  assert.equal(tx.state.goals.length, 1);
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(tx.state.evidence[0]?.goalId, goal.id);
  assert.equal(tx.state.evidence[0]?.progressValue, 20);
});

test("valid goalAction payloads are parsed and invalid ones are rejected", () => {
  const goalAction = {
    op: "create_goal",
    goalId: null,
    title: "读完《心理学导论》",
    description: null,
    goalType: "simple",
    progressMode: "open",
    quantityTotal: null,
    quantityUnit: null,
    completionCriterion: null,
    dueDate: null,
    status: null,
    stageKey: null,
    kind: null,
    quote: null,
    content: null,
    progressValue: null,
    progressKind: null,
    understandingLevel: null,
    issueText: null,
    occurredAt: null,
    timePrecision: null,
    stages: null,
    planReason: null,
    linkTargetType: null,
    linkTargetId: null,
    confidence: 0.9,
    reply: "记下来了"
  };
  const proposal = parseAssistantProposalPayload(
    { ...command, followUp: null, goalAction },
    "deepseek-flash"
  );
  assert.equal(proposal.goalAction?.op, "create_goal");
  assert.throws(
    () =>
      parseAssistantProposalPayload(
        { ...command, followUp: null, goalAction: { op: "drop" } },
        "deepseek-flash"
      ),
    /ASSISTANT_INVALID_PLAN/
  );
});

function goalAction(fields: Record<string, unknown>) {
  return {
    op: "none",
    goalId: null,
    title: null,
    description: null,
    goalType: null,
    progressMode: null,
    quantityTotal: null,
    quantityUnit: null,
    completionCriterion: null,
    dueDate: null,
    status: null,
    stageKey: null,
    kind: null,
    quote: null,
    content: null,
    progressValue: null,
    progressKind: null,
    understandingLevel: null,
    issueText: null,
    occurredAt: null,
    timePrecision: null,
    stages: null,
    planReason: null,
    linkTargetType: null,
    linkTargetId: null,
    confidence: 0.9,
    reply: "",
    ...fields
  } as any;
}

test("create_goal executes against the transaction and progress replay is idempotent", async () => {
  const tx = makeMockTx();
  const created = (await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440000",
    messageDigest: "a".repeat(64),
    action: goalAction({
      op: "create_goal",
      title: "读完《心理学导论》",
      goalType: "simple",
      progressMode: "open",
      status: "PENDING"
    }),
    model: "deepseek-flash"
  })) as any;
  assert.equal(tx.state.goals.length, 1);
  assert.equal(created.status, "PENDING");

  const progress = goalAction({
    op: "record_progress",
    goalId: created.goalId,
    kind: "learning_progress",
    quote: "今天学习了第一章",
    content: "学习第一章"
  });
  const args = {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440001",
    messageDigest: "b".repeat(64),
    action: progress,
    model: "deepseek-flash"
  };
  await executeGoalAction(tx, args);
  const replay = (await executeGoalAction(tx, args)) as any;
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(replay.replayed, true);
});

test("status changes and links execute only through owned goals", async () => {
  const tx = makeMockTx();
  const created = (await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440002",
    messageDigest: "c".repeat(64),
    action: goalAction({
      op: "create_goal",
      title: "学习 Linux 内核",
      goalType: "learning",
      progressMode: "open",
      status: "ACTIVE"
    }),
    model: "deepseek-flash"
  })) as any;
  const paused = (await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440003",
    messageDigest: "d".repeat(64),
    action: goalAction({
      op: "change_status",
      goalId: created.goalId,
      status: "PAUSED",
      quote: "先暂停一下"
    }),
    model: "deepseek-flash"
  })) as any;
  assert.equal(paused.status, "PAUSED");
  const completion = { userId: "user-1", model: "fixture", messageDigest: "f".repeat(64),
    action: goalAction({ op: "change_status", goalId: created.goalId, status: "COMPLETED" }) };
  const first = await executeGoalAction(tx, { ...completion, requestId: "550e8400-e29b-41d4-a716-446655440005" });
  const same = await executeGoalAction(tx, { ...completion, requestId: "550e8400-e29b-41d4-a716-446655440006" });
  assert.ok(first.op === "change_status" && !first.replayed);
  assert.ok(same.op === "change_status" && same.replayed);
  await assert.rejects(
    () =>
      executeGoalAction(tx, {
        userId: "user-2",
        requestId: "550e8400-e29b-41d4-a716-446655440004",
        messageDigest: "e".repeat(64),
        action: goalAction({ op: "change_status", goalId: created.goalId, status: "ACTIVE" }),
        model: "deepseek-flash"
      }),
    /GOAL_NOT_FOUND/
  );
});

test("assistant stageKey resolves to the current stage before evidence is saved", async () => {
  const tx = makeMockTx();
  const created = (await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440020",
    messageDigest: "2".repeat(64),
    action: goalAction({
      op: "create_goal",
      title: "学习 Linux 内核",
      goalType: "learning",
      progressMode: "staged",
      status: "ACTIVE",
      stages: [
        {
          stageKey: "basics",
          title: "进程基础",
          completionCriterion: "能解释进程与线程",
          weight: 1
        }
      ]
    }),
    model: "deepseek-flash"
  })) as any;
  await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440021",
    messageDigest: "3".repeat(64),
    action: goalAction({
      op: "record_progress",
      goalId: created.goalId,
      stageKey: "basics",
      kind: "stage_complete",
      quote: "进程基础已经掌握",
      progressValue: 1,
      progressKind: "absolute"
    }),
    model: "deepseek-flash"
  });
  const [stage] = tx.state.stages;
  assert.ok(stage);
  assert.equal(tx.state.evidence[0]?.stageId, stage.id);
  assert.equal(derivedProgress(tx.state.goals[0]).completedStages, 1);
});

test("assistant authorization output feeds execution end to end", async () => {
  const tx = makeMockTx();
  const created = (await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440005",
    messageDigest: "f".repeat(64),
    action: goalAction({
      op: "create_goal",
      title: "读完《心理学导论》",
      goalType: "simple",
      progressMode: "quantity",
      quantityTotal: 500,
      quantityUnit: "页",
      status: "ACTIVE"
    }),
    model: "deepseek-flash"
  })) as any;
  const goals = [{ id: created.goalId, title: "读完《心理学导论》", status: "ACTIVE" }];
  const text = "《心理学导论》已经看到第210页了。";
  const safe = authorizeGoalAction(
    goalAction({
      op: "record_progress",
      goalId: created.goalId,
      kind: "completed_content",
      quote: "已经看到第210页",
      progressValue: 210,
      progressKind: "absolute"
    }),
    text,
    goals,
    []
  );
  assert.equal(safe.op, "record_progress");
  await executeGoalAction(tx, {
    userId: "user-1",
    requestId: "550e8400-e29b-41d4-a716-446655440006",
    messageDigest: "0".repeat(64),
    action: safe,
    model: "deepseek-flash"
  });
  assert.equal(derivedProgress(tx.state.goals[0]).percent, 42);
});
