import test from "node:test";
import assert from "node:assert/strict";
import {
  authorizeConversationalGoalAction,
  authorizeGoalAction,
  goalActionSchema
} from "../src/server/assistant-goal-command.ts";

const GOAL_ID = "550e8400-e29b-41d4-a716-446655440000";
const OTHER_ID = "660e8400-e29b-41d4-a716-446655440001";
const goals = [
  { id: GOAL_ID, title: "学习 Linux 内核", status: "ACTIVE" },
  { id: OTHER_ID, title: "读完《心理学导论》", status: "ACTIVE" }
];

test("an explicit addition to the goal list is creation consent without a magic recording phrase", () => {
  const proposal = raw({ op: "create_goal", title: "整理一篇读书笔记", goalType: "simple", progressMode: "open" });
  for (const text of [
    "请把“整理一篇读书笔记”添加到我的目标列表。完成标准是整理出一篇能回看来源的笔记，先不创建习惯，不设完成日期。",
    "请添加目标：整理一篇读书笔记，先不创建习惯。",
    "创建目标“整理一篇读书笔记”。"
  ]) assert.equal(authorizeGoalAction(proposal, text, []).op, "create_goal");
  for (const text of [
    "不要把“整理一篇读书笔记”添加到目标列表。",
    "先别添加目标“整理一篇读书笔记”。",
    "请把“整理一篇读书笔记”添加到目标列表，先别保存。",
    "如果添加目标“整理一篇读书笔记”。",
    "同事想整理一篇读书笔记，请添加到目标列表。",
    "能把“整理一篇读书笔记”添加到目标列表吗？",
    "聊聊整理一篇读书笔记这个想法。"
  ]) assert.equal(authorizeGoalAction(proposal, text, []).op, "none");
});

test("goal status changes and quantities require matching affirmative facts", () => {
  for (const text of [
    "学习 Linux 内核的目标还没完成。",
    "如果我明天完成学习 Linux 内核这个目标。"
  ]) {
    assert.equal(
      authorizeGoalAction(
        raw({ op: "change_status", goalId: GOAL_ID, status: "COMPLETED" }),
        text,
        goals
      ).op,
      "none"
    );
  }
  for (const [progressValue, progressKind] of [
    [200, "delta"],
    [20, "absolute"]
  ]) {
    const text = "《心理学导论》今天又读了20页。";
    assert.equal(
      authorizeGoalAction(
        raw({
          op: "record_progress",
          goalId: OTHER_ID,
          quote: "又读了20页",
          kind: "completed_content",
          progressValue,
          progressKind
        }),
        text,
        goals
      ).op,
      "none"
    );
  }
});

test("DeepSeek may leave optional stage estimates unknown", () => {
  const plan = raw({
    op: "create_goal",
    stages: [
      {
        stageKey: "a",
        title: "阅读",
        completionCriterion: "列出两个问题",
        weight: null,
        estimatedMinutes: null
      }
    ]
  });
  assert.deepEqual(goalActionSchema.parse(plan).stages?.[0], {
    stageKey: "a",
    title: "阅读",
    completionCriterion: "列出两个问题"
  });
  assert.equal(
    goalActionSchema.safeParse({
      ...plan,
      stages: [{ stageKey: "a", title: "阅读", completionCriterion: null }]
    }).success,
    false
  );
});

test("the user's understanding claim bounds the model's proposed mastery category", () => {
  const action = raw({
    op: "record_progress",
    goalId: GOAL_ID,
    kind: "understanding",
    quote: "已经理解时间片",
    understandingLevel: 2
  });
  const safe = authorizeGoalAction(action, "学习 Linux 内核时，我已经理解时间片。", goals);
  assert.equal(safe.op, "record_progress");
  assert.equal(safe.understandingLevel, 1);
});

function raw(fields: Record<string, unknown>) {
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
    reply: "好的",
    ...fields
  };
}

test("explicit record request creates a goal with pending status", () => {
  const text = "我想读完《心理学导论》这本书，帮我记下来。";
  const action = authorizeGoalAction(
    raw({
      op: "create_goal",
      title: "读完《心理学导论》",
      goalType: "simple",
      progressMode: "open"
    }),
    text,
    [],
    []
  );
  assert.equal(action.op, "create_goal");
  assert.equal(action.status, "PENDING");
});

test("an explicit goal can be recorded even when the model proposes no action", () => {
  const result = authorizeConversationalGoalAction(
    null,
    "我想系统学习 Linux 内核，帮我记下来。",
    []
  );
  assert.equal(result?.op, "create_goal");
  assert.equal(result?.title, "系统学习 Linux 内核");
  assert.equal(result?.status, "PENDING");
  assert.equal(authorizeConversationalGoalAction(null, "我想系统学习 Linux 内核。", []), null);
  assert.equal(
    authorizeConversationalGoalAction(null, "假如我想学习 Linux 内核，帮我记下来。", []),
    null
  );
});

test("interest without a record request stays a pending goal only when phrased as a goal statement", () => {
  const recorded = authorizeGoalAction(
    raw({
      op: "create_goal",
      title: "研究心理学",
      goalType: "learning",
      progressMode: "open"
    }),
    "以后有时间，我想研究一下心理学。",
    [],
    []
  );
  assert.equal(recorded.op, "create_goal");
  const question = authorizeGoalAction(
    raw({
      op: "create_goal",
      title: "研究心理学",
      goalType: "learning",
      progressMode: "open"
    }),
    "如果我要不要学心理学呢？",
    [],
    []
  );
  assert.equal(question.op, "none");
});

test("hypothetical, future and third-party text never creates goals or progress", () => {
  for (const text of [
    "假如我想开发个人网站会怎么样",
    "朋友想让我帮他记录他的目标",
    "明天我打算开始读那本书"
  ]) {
    const action = authorizeGoalAction(
      raw({
        op: "create_goal",
        title: "开发个人网站",
        goalType: "project",
        progressMode: "open"
      }),
      text,
      [],
      []
    );
    assert.equal(action.op, "none", text);
  }
  const future = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: GOAL_ID,
      kind: "completed_content",
      quote: "明天开始学习调度",
      content: "学习调度"
    }),
    "明天开始学习 Linux 内核的调度部分。",
    goals,
    []
  );
  assert.equal(future.op, "none");
});

test("progress binds to the named goal and distinguishes absolute from delta", () => {
  const absolute = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: OTHER_ID,
      kind: "completed_content",
      quote: "已经看到第210页",
      progressValue: 210,
      progressKind: "absolute"
    }),
    "《心理学导论》已经看到第210页了。",
    goals,
    []
  );
  assert.equal(absolute.op, "record_progress");
  assert.equal(absolute.progressKind, "absolute");

  const mislabeled = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: OTHER_ID,
      kind: "completed_content",
      quote: "已经看到第210页",
      progressValue: 210,
      progressKind: "delta"
    }),
    "《心理学导论》已经看到第210页了。",
    goals,
    []
  );
  assert.equal(mislabeled.op, "none");

  const delta = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: OTHER_ID,
      kind: "completed_content",
      quote: "今天又看了20页",
      progressValue: 20,
      progressKind: "delta"
    }),
    "《心理学导论》今天又看了20页。",
    goals,
    []
  );
  assert.equal(delta.op, "record_progress");
  assert.equal(delta.progressKind, "delta");
});

test("ellipsis answers bind only to the goal named in the assistant follow-up", () => {
  const history = [
    { role: "user" as const, text: "我想读完《心理学导论》，帮我记下来。" },
    { role: "assistant" as const, text: "《心理学导论》现在看到哪里了？" }
  ];
  const action = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: OTHER_ID,
      kind: "completed_content",
      quote: "已经看到第三章了",
      content: "看到第三章"
    }),
    "已经看到第三章了。",
    goals,
    history
  );
  assert.equal(action.op, "record_progress");
  assert.equal(action.goalId, OTHER_ID);
  assert.equal(
    authorizeGoalAction(
      raw({
        op: "record_progress",
        goalId: OTHER_ID,
        kind: "completed_content",
        quote: "看到第三章"
      }),
      "看到第三章。",
      goals,
      [...history, { role: "user", text: "换个话题。" }]
    ).op,
    "none"
  );

  const ambiguous = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: GOAL_ID,
      kind: "completed_content",
      quote: "学了一节",
      content: "学了一节"
    }),
    "学了一节。",
    goals,
    []
  );
  assert.equal(ambiguous.op, "none");
});

test("unknown dates stay null and ungrounded quotes are rejected", () => {
  const noDate = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: GOAL_ID,
      kind: "learning_progress",
      quote: "学习了 Linux 内核的进程调度",
      content: "学习进程调度",
      occurredAt: "2026-11-29T10:00:00.000Z"
    }),
    "学习了 Linux 内核的进程调度。",
    goals,
    []
  );
  assert.equal(noDate.op, "record_progress");
  assert.equal(noDate.occurredAt, null);

  const fakeQuote = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: GOAL_ID,
      kind: "learning_progress",
      quote: "我彻底掌握了调度",
      content: "掌握调度"
    }),
    "学习了 Linux 内核的进程调度。",
    goals,
    []
  );
  assert.equal(fakeQuote.op, "none");
});

test("explicit today or yesterday is grounded to the validated client local date", () => {
  const action = raw({
    op: "record_progress",
    goalId: GOAL_ID,
    kind: "learning_progress",
    quote: "今天学习了 Linux 内核的调度"
  });
  const today = authorizeGoalAction(
    action,
    "今天学习了 Linux 内核的调度。",
    goals,
    [],
    "2026-11-29"
  );
  assert.equal(today.occurredAt, "2026-11-29T12:00:00.000Z");
  assert.equal(today.timePrecision, "day");
  const yesterday = authorizeGoalAction(
    raw({ ...action, quote: "昨天学习了 Linux 内核的调度" }),
    "昨天学习了 Linux 内核的调度。",
    goals,
    [],
    "2026-11-29"
  );
  assert.equal(yesterday.occurredAt, "2026-11-28T12:00:00.000Z");
});

test("goal id must belong to the user and low confidence actions are refused", () => {
  const foreign = authorizeGoalAction(
    raw({
      op: "record_progress",
      goalId: "770e8400-e29b-41d4-a716-446655440002",
      kind: "completed_content",
      quote: "看了一页"
    }),
    "学习 Linux 内核，看了一页。",
    goals,
    []
  );
  assert.equal(foreign.op, "none");
  const weak = authorizeGoalAction(
    raw({
      op: "change_status",
      goalId: GOAL_ID,
      status: "PAUSED",
      confidence: 0.5
    }),
    "学习 Linux 内核先暂停一下。",
    goals,
    []
  );
  assert.equal(weak.op, "none");
});

test("status changes need explicit user intent and cancel needs strong wording", () => {
  const paused = authorizeGoalAction(
    raw({
      op: "change_status",
      goalId: GOAL_ID,
      status: "PAUSED"
    }),
    "学习 Linux 内核先暂停一段时间。",
    goals,
    []
  );
  assert.equal(paused.op, "change_status");
  const weakCancel = authorizeGoalAction(
    raw({
      op: "change_status",
      goalId: GOAL_ID,
      status: "CANCELLED"
    }),
    "学习 Linux 内核最近有点难。",
    goals,
    []
  );
  assert.equal(weakCancel.op, "none");
  const cancel = authorizeGoalAction(
    raw({
      op: "change_status",
      goalId: GOAL_ID,
      status: "CANCELLED"
    }),
    "我决定不再继续学习 Linux 内核这个目标，取消吧。",
    goals,
    []
  );
  assert.equal(cancel.op, "change_status");
});

test("plan updates require a reason and must not delete stages that have evidence", () => {
  const noReason = authorizeGoalAction(
    raw({
      op: "update_plan",
      goalId: GOAL_ID,
      stages: [{ stageKey: "basics", title: "基础" }]
    }),
    "把学习 Linux 内核的计划调整一下。",
    goals,
    []
  );
  assert.equal(noReason.op, "none");
  const ok = authorizeGoalAction(
    raw({
      op: "update_plan",
      goalId: GOAL_ID,
      expectedRevision: 0,
      planReason: "调度阶段太难，先补进程基础",
      stages: [
        { stageKey: "basics", title: "进程基础", completionCriterion: "能解释进程与线程" },
        {
          stageKey: "sched",
          title: "调度",
          completionCriterion: "能说明时间片调度",
          dependsOn: ["basics"]
        }
      ]
    }),
    "把学习 Linux 内核的计划调整一下，先补进程基础再学调度。",
    goals,
    []
  );
  assert.equal(ok.op, "update_plan");
  const stale = authorizeGoalAction(
    raw({
      op: "update_plan",
      goalId: GOAL_ID,
      expectedRevision: 9,
      planReason: "调整阶段",
      stages: [{ stageKey: "basics", title: "进程基础", completionCriterion: "能解释进程与线程" }]
    }),
    "调整学习 Linux 内核的计划。",
    goals,
    []
  );
  assert.equal(stale.op, "none");
});

test("finishing one chapter does not complete the whole goal and duplicate stage keys are rejected", () => {
  const chapter = authorizeGoalAction(
    raw({
      op: "change_status",
      goalId: GOAL_ID,
      status: "COMPLETED"
    }),
    "学习 Linux 内核已经完成第一章。",
    goals,
    []
  );
  assert.equal(chapter.op, "none");
  const duplicateStages = authorizeGoalAction(
    raw({
      op: "update_plan",
      goalId: GOAL_ID,
      planReason: "调整阶段",
      stages: [
        { stageKey: "same", title: "基础", completionCriterion: "能解释基础概念" },
        { stageKey: "same", title: "进阶", completionCriterion: "能应用进阶概念" }
      ]
    }),
    "调整学习 Linux 内核的计划。",
    goals,
    []
  );
  assert.equal(duplicateStages.op, "none");
});

test("schema rejects malformed actions", () => {
  assert.equal(goalActionSchema.safeParse({ op: "drop_table" }).success, false);
  assert.equal(
    goalActionSchema.safeParse(
      raw({ stages: Array.from({ length: 13 }, (_, i) => ({ stageKey: `s${i}`, title: "x" })) })
    ).success,
    false
  );
});
