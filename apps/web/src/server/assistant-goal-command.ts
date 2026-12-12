import { correctedAmount, groundedAmount, groundedUnderstanding, mentionsGoalCorrection, observationDate } from "./goals/grounding";
import { z } from "zod";
import { goalStageInputSchema, type AssistantHistory } from "@stepmark/contracts";

export type OwnedGoal = {
  id: string;
  title: string;
  status: string;
  revision?: number;
  progressMode?: string;
  quantityUnit?: string | null;
  quantityTotal?: number | null;
  percent?: number | null;
  completed?: number | null;
  stages?: { stageKey: string; title: string; status: string }[];
  recentAmounts?: { id: string; revision: number; progressValue: number; progressKind: string; reportedUnit?: string | null }[];
  currentStage?: string | null;
  nextAction?: string | null;
  dueDate?: string | null;
  openIssues?: string[];
  planningStats?: {
    avgIntervalDays: number | null;
    avgDelta: number | null;
    topIssues: string[];
  } | null;
};

// The provider can report unknown optional fields as JSON null.
// Keep required properties and unknown keys subject to the shared strict contract.
const optionalStageFields = new Set([
  "objective",
  "content",
  "dependsOn",
  "estimatedMinutes",
  "weight"
]);
const proposedStage = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const stage = Object.fromEntries(
    Object.entries(value).filter(([key, item]) => item !== null || !optionalStageFields.has(key))
  );
  if (typeof stage.dependsOn === "string") {
    const reference = stage.dependsOn.trim();
    if (reference.startsWith("[")) {
      try { stage.dependsOn = JSON.parse(reference); } catch { return stage; }
    } else {
      stage.dependsOn = reference ? [reference] : [];
    }
  }
  return stage;
}, goalStageInputSchema);

export const goalActionSchema = z
  .object({
    op: z.enum(["create_goal", "record_progress", "update_plan", "change_status", "link", "none"]),
    goalId: z.string().uuid().nullable(),
    evidenceId: z.string().uuid().nullable().optional(),
    expectedRevision: z.number().int().min(0).nullable().optional(),
    title: z.string().trim().max(180).nullable(),
    description: z.string().trim().max(1000).nullable(),
    goalType: z.enum(["simple", "learning", "project", "exam", "open"]).nullable(),
    progressMode: z.enum(["quantity", "staged", "mastery", "open"]).nullable(),
    quantityTotal: z.number().gt(0).max(10000000).nullable(),
    quantityUnit: z.string().trim().max(40).nullable(),
    completionCriterion: z.string().trim().max(500).nullable(),
    dueDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    status: z
      .enum(["PENDING", "ACTIVE", "PAUSED", "COMPLETED", "CANCELLED", "ARCHIVED"])
      .nullable(),
    stageKey: z.string().trim().max(60).nullable(),
    kind: z
      .enum([
        "completed_content",
        "learning_progress",
        "outcome",
        "understanding",
        "open_issue",
        "difficulty",
        "time_change",
        "stage_complete",
        "plan_change",
        "status_change",
        "correction"
      ])
      .nullable(),
    quote: z.string().trim().max(600).nullable(),
    content: z.string().trim().max(800).nullable(),
    progressValue: z.number().min(0).max(10000000).nullable(),
    progressKind: z.enum(["absolute", "delta"]).nullable(),
    understandingLevel: z.number().int().min(0).max(3).nullable(),
    issueText: z.string().trim().max(500).nullable(),
    occurredAt: z.string().nullable(),
    timePrecision: z.enum(["exact", "day", "period", "unknown"]).nullable(),
    stages: z.array(proposedStage).max(12).nullable(),
    planReason: z.string().trim().max(500).nullable(),
    linkTargetType: z.enum(["habit", "ability", "work_evidence"]).nullable(),
    linkTargetId: z.string().trim().max(100).nullable(),
    confidence: z.number().min(0).max(1).default(0.7),
    reply: z.string().max(500).default("")
  })
  .strict();
export type ParsedGoalAction = z.infer<typeof goalActionSchema>;
export type SafeGoalAction = ParsedGoalAction & { followUp: string | null };

const question = /[?？]|(?:是不是|要不要|怎么样|如何|为什么)/u;
const recordWords = /(帮我记|记下来|记录一下|记住|帮我建|帮我添加|帮我定一个目标)/u;
const multipleGoals = /(?:两|二|多|几|[2-9])个目标|另一个目标|或者|还是|二选一/u;
const acceptPriorGoal = /^(?:好(?:的)?[，,]\s*)?(?:请)?(?:帮我)?把(?:刚才|上面|之前)(?:说|提到|建议)?(?:的|的?那个)目标(?:建起来|创建|建立|添加|保存|记下来|加到(?:我的)?目标列表)[。！!]?$/u;
const vagueGoal = /^(?:这|那|另一|第[一二三])个(?:目标)?$|^(?:刚才的|上述|以下|上面|几个)目标|(?:给|提).{0,6}建议|先讨论|不确定|[、]|或(?:整理|完成|做|读|看|学)/u;

function explicitGoalTitle(text: string): string | undefined {
  // Only a single imperative with a literal name can survive a missing model
  // action. Leave requests for advice and free-form plans to the normal path.
  const direct = /^(?:请|麻烦)?(?:帮我|给我)?(?:定|设定|建|新建|加|添加|创建|建立)(?:一?个)?(?:新)?目标(?:名称)?\s*(?:[：:，,]|是|为|叫做?|(?=[「“"]))\s*([^，,。！？!?；;\r\n]{2,180})[。！!]?$/u;
  const ending = /^(?:(?:请)?(?:帮我)?把|我想要?|我要|我准备|我打算)\s*([^，,。！？!?；;\r\n]{2,180}?)\s*[，,]?\s*(?:请)?(?:帮我)?(?:添加到|加入|加到|放进|存到)(?:我的)?目标(?:列表)?[。！!]?$/u;
  const title = (direct.exec(text.trim()) ?? ending.exec(text.trim()))?.[1];
  return title?.trim().replace(/^[“「"]|[”」"]$/gu, "").trim();
}

function displayedGoalTitle(history: AssistantHistory): string | undefined {
  const reply = history.at(-1);
  if (reply?.role !== "assistant" || multipleGoals.test(reply.text) || /方案[一二12]|已建立|已保存/u.test(reply.text)) return;
  const lines = reply.text.replace(/\*\*/gu, "").split(/\r?\n/u)
    .map(line => line.trim().replace(/^[-*#]+\s*/u, ""))
    .filter(line => /^(?:成长|学习)?目标(?:名称)?\s*[:：]/u.test(line));
  if (lines.length !== 1) return;
  const title = lines[0]!.replace(/^[^：:]+[:：]\s*/u, "").replace(/[。！!]$/u, "").replace(/^[“「"]|[”」"]$/gu, "").trim();
  if (title.length < 2 || title.length > 180 || vagueGoal.test(title) || /[，,；;。！？!?]|或|另一个|目标[:：]/u.test(title)) return;
  return title;
}

function requestsGoalCreation(text: string) {
  if (text.includes("习惯") && !text.includes("目标")) return false;
  if (declinesLinkedGoal(text)) return false;
  if ((text.match(/(?:添加|创建|建立|新建|加|定)(?:一?个)?目标/gu)?.length ?? 0) > 1) return false;
  if (multipleGoals.test(text) || /(?:吗|么|呢)[。！!\s]*$|(?:请)?帮(?:同事|朋友|他|她|别人)|只(?:给|提|讨论).{0,8}建议|(?:确认|同意)(?:之后|以后|后)?再(?:建|定|加|保存|记录)/u.test(text)) return false;
  const clauses = text.split(/[，,。！？!?；;\r\n]+/u);
  const creation = /(?:添加|加入|放进|放到|保存|创建|建立)[^。！？!?；;]{0,24}(?:目标|列表)|(?:目标|列表)[^。！？!?；;]{0,24}(?:添加|加入|放进|放到|保存|创建|建立)/u;
  const refusal = /(?:不要|别|不用|不想|不需要|暂不|先不|不允许|不必)(?:现在|立即|马上|再)?(?:帮我|给我)?(?:把[^，,]{1,180})?(?:添加|加|放进|放到|保存|记录|创建|建|定|设定)|(?:添加|加入|保存|创建|建立)[^，,]{0,12}(?:以后再|先等等|暂缓)/u;
  if (clauses.some(clause => refusal.test(clause) && (creation.test(clause) || !clause.includes("习惯")))) return false;
  return Boolean(explicitGoalTitle(text)) || recordWords.test(text) || goalStatement.test(text) || clauses.some(clause => creation.test(clause));
}
export function declinesLinkedGoal(text: string) {
  return /(?:(?<!特)别|不要|不用|不必|不需要|先不|暂不|不想)[^，,。！？!?；;]{0,15}目标|目标[^，,。！？!?；;]{0,8}(?:不建|不加|暂缓|以后再)|只(?:建|添加|创建|保存).{0,6}习惯/u.test(text);
}
const goalStatement =
  /(我想(要)?(?:读|学|研究|提高|完成|做|开发|掌握|练习|看完)|我要(?:读|学|做|完成|开发|掌握)|我准备(?:读|学|做|开发|开始)|我打算(?:长期)?(?:系统)?(?:学|读|研究|开发))/u;
const hypothetical =
  /(如果|假如|假设|比如|举个例子|模拟|演示|测试一下|先不要记录|别记录|不用记录|不要记)/u;
const thirdParty =
  /(我的朋友|同事|同学|老师|别人|他|她|他们|她们)[^。！？!?]{0,24}(想|要|完成|学习|读|做)/u;
const nonActualProgress =
  /(如果|假如|假设|比如|明天|后天|下周|下个月|将来|打算|计划|准备(?:开始|去)|可能|也许|希望)/u;
const pauseWords = /(暂停|暂缓|先停一?下|放一放|搁置)/u;
const resumeWords = /(继续|恢复|重新开始|接着做|捡起来)/u;
const completeWords =
  /(?:目标.{0,20}(?:已经|已)?(?:完成|达成|搞定)|(?:完成|达成|搞定).{0,20}目标|全部完成|彻底完成|全部做完|彻底做完)/u;
const cancelWords = /(不再做|取消|放弃这个目标|不做了)/u;
const archiveWords = /(归档)/u;
const planWords = /(调整|拆分|合并|换一下|换个顺序|补充|重新规划|修改计划|改一下计划)/u;

function normalize(text: string): string {
  return text.replace(/[《》「」『』\s]/gu, "");
}

export function titleGrounded(title: string, userText: string): boolean {
  const wanted = normalize(title);
  const text = normalize(userText);
  if (wanted.length >= 2 && text.includes(wanted)) return true;
  const core = wanted.replace(/^(读完|学习|研究|提高|完成|开发|掌握|练习|看完|读|学|做)/u, "");
  return core.length >= 2 && text.includes(core);
}

function none(followUp: string | null): SafeGoalAction {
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
    confidence: 0,
    reply: "",
    followUp
  };
}

export { none as clarifyGoalAction };

export function authorizeConversationalGoalAction(
  raw: ParsedGoalAction | null,
  text: string,
  goals: readonly OwnedGoal[],
  history: AssistantHistory = [],
  localDate: string | null = null,
  selectedGoalId?: string
): SafeGoalAction | null {
  if (acceptPriorGoal.test(text.trim())) {
    const prior = displayedGoalTitle(history);
    if (!prior) return none("请说一下要建立的目标名称。");
    if (goals.some(goal => titleGrounded(goal.title, prior))) return none("已有相近的目标，请确认是否继续原目标。");
    // Current consent covers the one displayed title only. No inferred
    // deadlines, quantities or stage changes can ride on a short acceptance.
    return { ...none(null), op: "create_goal", title: prior, goalType: "open", progressMode: "open", status: "PENDING", confidence: 1 };
  }
  const title = text
    .trim()
    .match(
      /^(?:我想要?|我要|我打算|我准备)\s*([^，,。！？!?；;]{2,180})[，,。；;]\s*(?:请)?(?:帮我记下来|帮我记录一下|记录一下)(?:[。！!]\s*(?:我的)?目标是[^？?\r\n]{2,300})?[。！!]?$/u
    )?.[1]
    ?.trim();
  const namedGoal = explicitGoalTitle(text) ??
    (title && /^(?:系统|长期)?(?:读|学|研究|提高|完成|做|开发|掌握|练习|看完)/u.test(title) ? title : null);
  if (namedGoal && goals.some((goal) => titleGrounded(goal.title, namedGoal)))
    return none("已有同名或相近的目标，可以继续反馈这项目标的进展。");
  const proposal = !namedGoal ? raw : raw?.op === "create_goal" ? { ...raw, title: namedGoal } : null;
  const proposed = proposal ? authorizeGoalAction(proposal, text, goals, history, localDate, selectedGoalId) : null;
  if ((proposed && proposed.op !== "none") || !namedGoal) return proposed;

  // Record the literal goal when the model did not produce a usable plan.
  const { followUp: _followUp, ...fields } = none(null);
  return authorizeGoalAction(
    {
      ...fields,
      op: "create_goal",
      title: namedGoal,
      goalType: "open",
      progressMode: "open",
      confidence: 1
    },
    text,
    goals,
    history,
    localDate
  );
}

/**
 * AI goal actions are proposals. The current user message must ground every
 * write; history may resolve a referent but never authorizes a write alone.
 */
export function authorizeGoalAction(
  raw: unknown,
  userText: string,
  goals: readonly OwnedGoal[],
  history: AssistantHistory = [],
  localDate: string | null = null,
  selectedGoalId?: string
): SafeGoalAction {
  const parsed = goalActionSchema.safeParse(raw);
  if (!parsed.success) return none("我没有可靠理解这条与目标相关的请求，能换种说法吗？");
  const action = parsed.data;
  if (action.op === "none") return { ...action, followUp: null };
  if (action.confidence < 0.7) return none("这点我不确定，能明确说一下你的想法吗？");

  if (action.op === "create_goal") {
    if (question.test(userText) || hypothetical.test(userText) || thirdParty.test(userText))
      return none("这看起来是讨论或假设，我不会建立目标。");
    if (!requestsGoalCreation(userText))
      return none("如果只是随便聊聊，我不会把它记成目标。需要记录时可以说“帮我记下来”。");
    const title = action.title?.trim() ?? "";
    if (title.length < 2 || !titleGrounded(title, userText) || vagueGoal.test(title))
      return none("请直接说出要记录的目标名称。");
    if (action.goalType === "simple" && action.stages?.length)
      return none("简单目标不需要拆分阶段。");
    if (
      action.stages &&
      new Set(action.stages.map((stage) => stage.stageKey)).size !== action.stages.length
    )
      return none("阶段标识重复，我不会保存这份计划。");
    if (
      action.quantityTotal !== null &&
      (!action.quantityUnit ||
        !userText.replace(/\s/gu, "").includes(String(action.quantityTotal) + action.quantityUnit))
    )
      return none("请说明这个数量目标的总量和单位。");
    if (action.dueDate && !userText.includes(action.dueDate))
      return none("请说明目标的实际截止日期。");
    const started = /(已经开始|正在|已经开始做)/u.test(userText);
    return {
      ...action,
      title,
      status: started ? "ACTIVE" : "PENDING",
      progressMode: action.progressMode ?? "open",
      goalType: action.goalType ?? "open",
      stages: action.stages?.length ? action.stages : null,
      followUp: null
    };
  }

  const selected = action.op === "record_progress" ? selectedGoalId : undefined;
  if (selected && action.goalId && action.goalId !== selected) return none("当前所选目标和这条进展指向不同目标，请说一下目标名称。");
  const goal = goals.find(item => item.id === (action.goalId ?? selected));
  if (!goal) return none("我找不到这条目标，请先确认它的名称。");
  const namedGoals = goals.filter((item) => titleGrounded(item.title, userText));
  const lastTurn = history.at(-1);
  const refersBack = action.op === "record_progress" && /(?:刚才|上面|之前)(?:提到|说)?的?(?:那个|这个)?目标/u.test(userText);
  const previousQuestion = lastTurn?.role === "assistant" && (question.test(lastTurn.text) || refersBack) ? lastTurn.text : "";
  const references = namedGoals.length
    ? namedGoals
    : goals.filter((item) => titleGrounded(item.title, previousQuestion));
  if (action.op === "record_progress" && !namedGoals.length && (selected || refersBack)) {
    const quote = action.quote ?? "";
    if (/(?:另|其他|其它|换|别的|第二|上一个).{0,6}目标|《[^》]+》|(?:你|他|她|同事|朋友|同学|老师|别人|助手|模型).{0,8}(?:说|读|看|完成|做|写|学|练)/u.test(userText) ||
      (action.kind !== "correction" && !/(?:读|看|学|写|练|做|跑|背|画|整理|完成|提交|交付|发布|解决|掌握|理解)(?:了|完|到|过)|(?:已经|刚|今天|昨天)(?:完成|提交|交付|理解)/u.test(quote)))
      return none("请说明是哪项目标，以及你实际完成的进展。");
    if (selected && references.length === 0) references.push(goal);
  }
  if (references.length !== 1 || references[0]!.id !== goal.id)
    return none("请说一下这条反馈属于哪个目标。");
  if (
    hypothetical.test(userText) ||
    thirdParty.test(userText) ||
    /(?:不要|别|不用|不想|不需要)(?:再)?(?:取消|归档|暂停|恢复|调整|记录|修改)|(?:暂时|先)不(?:取消|归档|暂停|调整)/u.test(
      userText
    )
  )
    return none("我会保持这项目标的现有记录。");

  if (action.op === "record_progress") {
    if (/(?:别|不要|不用|先不|暂不|不必)(?:再)?(?:帮我|给我)?(?:记|保存|写入|添加|更新|改|更正|纠正)/u.test(userText))
      return none("我会保持这项目标的现有记录。");
    if (action.expectedRevision != null && action.expectedRevision !== goal.revision)
      return none("目标已变化，请核对最新进度后再记录。");
    if (
      nonActualProgress.test(action.quote ?? userText) ||
      question.test(userText) ||
      /(?:AI|人工智能|助手|模型)(?:代替我|替我|帮我|独自|自动)(?:完成|写|做|读|生成)/iu.test(
        userText
      )
    )
      return none("计划、假设或他人的进展我不会记录为已完成。");
    if (
      !action.kind ||
      !action.quote ||
      action.quote.length < 2 ||
      !userText.includes(action.quote)
    )
      return none("我没有找到可以追溯的原文，请直接说一下实际进展。");
    // Reject a model quote that strips the negative or the future tense from its own clause.
    const quoteStart = userText.indexOf(action.quote);
    const prefix =
      userText
        .slice(0, quoteStart)
        .split(/[，。；！？,;!?]/u)
        .at(-1) ?? "";
    const correcting = mentionsGoalCorrection(userText);
    if (
      nonActualProgress.test(prefix) ||
      /(没有|没能|还没|并未|不会|尚未|还未|没)(?:能|够)?\s*$/u.test(prefix) ||
      (!correcting && /(?:没有|没能|并未|不会|尚未|还未|没|不是|并非)(?:能|够)?(?:又|再|已经|额外|多)?(?:阅读|完成|[看读做写学练背](?:完|到|了)|提交)/u.test(prefix + action.quote)) ||
      /(?:没有|没能|并未|不会|尚未|还未|没)(?:能|够)?(?:完成|[看读做写学练](?:完|到|了)|提交)/u.test(action.quote)
    )
      return none("请说一下已经发生的进展。");

    if (correcting !== (action.kind === "correction"))
      return none("请说明要更正哪一次记录，以及正确的数值。");
    if ((action.progressValue === null) !== (action.progressKind === null))
      return none("请说明这是累计到达还是新增数量。");
    if (action.kind === "correction") {
      const candidates = goal.recentAmounts ?? [];
      const target = candidates.find((item) => item.id === action.evidenceId);
      if (!target || action.progressValue === null || !action.progressKind || target.progressKind !== action.progressKind)
        return none("请指明要更正的那次进度记录。");
      const correction = correctedAmount(userText, action.quote, action.progressValue, action.progressKind,
        goal.quantityUnit ?? target.reportedUnit);
      if (!correction) return none("请说明更正后的实际数量和单位，并区分累计位置与新增数量。");
      const matches = correction.oldValue === undefined ? [] : candidates.filter(item => item.progressValue === correction.oldValue);
      if (correction.latest ? candidates[0]?.id !== target.id ||
          (correction.oldValue !== undefined && target.progressValue !== correction.oldValue)
        : matches.length !== 1 || matches[0]?.id !== target.id)
        return none("请指明要更正的那次进度记录。");
    } else if (action.progressValue !== null && action.progressKind !== null) {
      if (!groundedAmount(action.quote, action.progressValue, action.progressKind, goal.quantityUnit,
        prefix, userText.slice(quoteStart + action.quote.length)))
        return none("请说明实际到达的位置或新增的数量及单位。");
    }
    if (
      action.kind === "stage_complete" &&
      (!action.stageKey ||
        !goal.stages?.some((stage) => stage.stageKey === action.stageKey) ||
        !/(?:已(?:经)?|全部|彻底|我)(?:完成|做完|学完|达成|通过)|(?:完成|做完|学完|通过)了/u.test(
          action.quote
        ))
    )
      return none("请说明已经完成的阶段和达到的标准。");
    // Ground the category in the actual words, including when the model
    // overstates a claim of understanding as independent application.
    const isUnderstanding = action.kind === "understanding" || action.understandingLevel !== null;
    const understandingLevel = isUnderstanding
      ? ([3, 2, 1, 0].find((level) => groundedUnderstanding(action.quote!, level)) ?? null)
      : null;
    if (action.kind === "understanding" && understandingLevel === null)
      return none("请说明实际理解、独立应用或迁移的情况。");
    // Carry only a day heading directly before this clause. An unrelated
    // event in the previous clause cannot date the current observation.
    const heading = /(?:^|[。；！？;!?\n])\s*(今天|今日|今早|今晚|昨天|昨日|昨晚)[，,]\s*$/u
      .exec(userText.slice(0, quoteStart - prefix.length))?.[1] ?? "";
    const occurredAt = observationDate(heading + prefix + action.quote, localDate);
    return {
      ...action,
      goalId: goal.id,
      understandingLevel,
      occurredAt,
      issueText: action.issueText && userText.includes(action.issueText) ? action.issueText : null,
      timePrecision: occurredAt ? "day" : "unknown",
      followUp: null
    };
  }

  if (action.op === "update_plan") {
    if (question.test(userText) || !planWords.test(userText))
      return none("请明确说要调整、拆分或补充计划。");
    if (
      action.expectedRevision === undefined ||
      action.expectedRevision === null ||
      (goal.revision ?? 0) !== action.expectedRevision
    )
      return none("目标计划已变化，请刷新后再调整。");
    if (!action.planReason || action.planReason.trim().length < 2)
      return none("请说明调整计划的原因。");
    if (!action.stages?.length) return none("没有可用的新阶段内容，我不会重排计划。");
    if (new Set(action.stages.map((stage) => stage.stageKey)).size !== action.stages.length)
      return none("阶段标识重复，我不会保存这份计划。");
    return { ...action, followUp: null };
  }

  if (action.op === "change_status") {
    if (
      nonActualProgress.test(userText) ||
      /(?:还没|尚未|没有|并未|未曾|不能|不算|没)(?:有)?(?:完成|达成|取消|放弃|暂停|归档|恢复)|(?:不要|不想|别)(?:把|将)?[^，。！？]{0,24}(?:完成|取消|放弃|暂停|归档|恢复)/u.test(
        userText
      )
    )
      return none("请确认你现在想把这个目标改成什么状态。");
    const status = action.status;
    if (!status) return none("请说明要暂停、恢复、完成、取消还是归档。");
    const allowed =
      (status === "PAUSED" && pauseWords.test(userText)) ||
      (status === "ACTIVE" && resumeWords.test(userText)) ||
      (status === "COMPLETED" && completeWords.test(userText)) ||
      (status === "CANCELLED" && cancelWords.test(userText)) ||
      (status === "ARCHIVED" && archiveWords.test(userText));
    if (!allowed || question.test(userText))
      return none("我没有看到明确的状态变更意图，不会改动目标状态。");
    return { ...action, followUp: null };
  }

  if (action.op === "link") {
    if (!/(关联|联系|连接|支持|相关)/u.test(userText))
      return none("我没有看到明确的关联意图，不会自动连接其他记录。");
    if (!action.linkTargetType || !action.linkTargetId)
      return none("请说明要关联的习惯、能力或证据。");
    return { ...action, followUp: null };
  }
  return none(null);
}
