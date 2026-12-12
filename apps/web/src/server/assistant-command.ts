import { createHmac } from "node:crypto";
import { z } from "zod";
import { goalStageInputSchema, type AssistantHistory } from "@stepmark/contracts";
import { abilityCatalog, abilityCodes } from "@stepmark/core";
import { currentOwnHabitInitiationStatement, groundedHabitInitiationQuote } from "./habit-annotation-grounding";

export const conversationalHabitPlanSchema = z.object({
  abilityCode: z.enum(abilityCodes), subdimension: z.string().min(1).max(80), referenceScope: z.string().min(1).max(80),
  minimumAction: z.string().min(2).max(180), mechanism: z.string().min(4).max(250),
  frequency: z.string().min(2).max(120), feedback: z.string().min(2).max(180),
  adjustment: z.string().min(2).max(180), goalTitle: z.string().min(2).max(180),
  stages: z.array(goalStageInputSchema).max(12).nullable().optional()
}).strict().refine((plan) => abilityCatalog[plan.abilityCode].subdimensions.some(({ code }) => code === plan.subdimension) &&
  abilityCatalog[plan.abilityCode].referenceScopes.some(({ code }) => code === plan.referenceScope));

export type OwnedHabit = { id: string; title: string };
const proposalResponseSchema = z.object({
  decision: z.enum(["accept", "reject", "defer"]), quote: z.string().trim().min(1).max(500)
}).strict();
export const commandSchema = z
  .object({
    intent: z.enum([
      "create_habit",
      "record_opportunity",
      "record_reflection",
      "check_progress",
      "chat",
      "clarify"
    ]),
    habitId: z.string().uuid().nullable(),
    title: z.string().max(180).nullable(),
    action: z.string().max(500).nullable(),
    cue: z.string().max(250).nullable(),
    status: z.enum(["done", "missed", "no_cue"]).nullable(),
    when: z.enum(["today", "yesterday"]).nullable(),
    initiationLevel: z.number().int().min(0).max(4).nullable(),
    confidence: z.number().min(0).max(1),
    quote: z.string().max(180).nullable(),
    reply: z.string().max(24000),
    /** AI may only request a refit review; it can never supply parameter values. */
    requestRefit: z.boolean().default(false),
    habitPlan: conversationalHabitPlanSchema.nullable().optional(),
    occurredOn: z.iso.date().nullable().optional(),
    eventId: z.uuid().nullable().optional(),
    opportunityRelation: z.enum(["new", "same", "enrich", "correct"]).nullable().optional(),
    proposalResponse: proposalResponseSchema.nullable().optional()
  })
  .strict();
export type ParsedAssistantCommand = z.infer<typeof commandSchema>;
export type SafeAssistantCommand = ParsedAssistantCommand & { target: OwnedHabit | null;
  /** Set by the server, never accepted from a provider response. */
  allowLinkedGoal?: boolean;
  /** Server-verified completion from the immediately preceding conversation turn. */
  reflectionEvent?: { id: string; day: string };
  /** Internal proof. A date-only correction must preserve this event and time slot. */
  dateCorrection?: { id: string; key: string; revision: number } };
const question = /[?？]|(?:是不是|能不能|怎么做|如何|为什么|要不要)/u;
const createWords = /(创建|添加|建立|养成|培养|开始坚持|帮我制定|我想每天|我打算每天|我想每周)/u;
function goalOnlyRequest(text: string) {
  return text.includes("目标") && (/(?:别|不要|不用|先不|暂不|不想|不必).{0,10}(?:建|加|保存|设|养成).{0,8}习惯/u.test(text) ||
    (!text.includes("习惯") && /(?:建|定|加|添加|建立|制定|规划|加入|加到)(?:一?个|我的|新|成长|学习){0,3}目标|把.{0,8}目标建起来/u.test(text)));
}
const deferHabitCreation = /(?:不要|别|不用|不必|先别|暂不)(?:现在|立即|马上)?(?:创建|建立|添加|保存)|(?:确认|同意)(?:之后|以后|后)?再(?:创建|建立|添加|保存)|(?:先|只)(?:给|列出?|展示|重述|说说|整理).{0,12}(?:提案|建议|方案)/u;
const assentClause = /^(?:好(?:的|啊|呀)?|行|嗯|可以(?:的)?|同意|没问题|就这样|就按这个(?:来|做)?|按这个做|帮我(?:建起来|建立|创建|保存)(?:这个(?:习惯|方案))?)$/u;

function acceptsDisplayedProposal(text: string) {
  if (deferHabitCreation.test(text) || /[?？]|(?:先不|暂缓|以后再|等等|还没同意|不同意)/u.test(text)) return false;
  const clauses = text.trim().split(/[，,。.!！；;\s]+/u).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => assentClause.test(clause));
}

type ProposalResponse = z.infer<typeof proposalResponseSchema>;

function priorHabitProposal(text: string, plan: Pick<ParsedAssistantCommand, "title" | "action"> &
  { proposalResponse?: ProposalResponse | null | undefined }, history: AssistantHistory) {
  // Semantics identifies acceptance; the server still checks its full current
  // quote and binds only the one displayed plan. Legacy short replies remain valid.
  if (plan.proposalResponse && plan.proposalResponse.decision !== "accept") return null;
  const semanticAcceptance = plan.proposalResponse?.decision === "accept" &&
    plan.proposalResponse.quote === text.trim() && !deferHabitCreation.test(text) &&
    !/[?？]|(?:不同意|先不|先别|暂缓|以后再|还没同意|不要|别建)/u.test(text);
  if (!semanticAcceptance && !acceptsDisplayedProposal(text)) return null;
  return readDisplayedHabitProposal(history, plan);
}

/** A displayed proposal is a reference, not permission to create it. The queue
 * retains this same history even when the first semantic analysis fails. */
export function readDisplayedHabitProposal(history: AssistantHistory,
  plan: Pick<ParsedAssistantCommand, "title" | "action"> = { title: null, action: null }) {
  // Background save receipts can follow the actual conversational proposal.
  // They do not supersede the one proposal made since the preceding user turn.
  let previousUser = -1;
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index]?.role === "user") { previousUser = index; break; }
  }
  const replies = history.slice(previousUser + 1).filter(({ role }) => role === "assistant").map(({ text }) => text);
  const previous = replies.join("\n");
  const labeledProposals = new Set([...previous.matchAll(/方案([一二三123])/gu)].map((match) => match[1]));
  if (labeledProposals.size > 1 || /(?:另一个习惯|或者.{0,30}习惯|(?:两个|两种|多个|几个)(?:习惯|方案|选择)[^。！？!?\n]{0,12}(?:可选|任选|选一个|选择其一|二选一))/u.test(previous)) return null;
  const plainBlock = previous.replace(/\*\*/gu, "");
  const labeledTitles = [...plainBlock.matchAll(/^\s*(?:[-*]\s*)?(?:习惯)?名称\s*[:：]/gmu)];
  const labeledActions = [...plainBlock.matchAll(/^\s*(?:[-*]\s*)?具体行为\s*[:：]/gmu)];
  if (labeledActions.length > 1) return null;
  const fields = replies.flatMap((reply) => reply.split(/(?=^\s{0,3}#{1,6}\s+)/mu).map(section => {
    // A goal can have its own name. Pair only a habit's name and concrete
    // behavior within one section, while retaining the full accepted plan.
    const plain = section.replace(/\*\*/gu, "");
    const titles = [...plain.matchAll(/^\s*(?:[-*]\s*)?(?:习惯)?名称\s*[:：]\s*([^\n]+)$/gmu)];
    const actions = [...plain.matchAll(/^\s*(?:[-*]\s*)?具体行为\s*[:：]\s*([^\n]+)$/gmu)];
    if (titles.length !== 1 || actions.length !== 1) return null;
    const title = titles[0]![1]!.trim().replace(/^[「“]|[」”]$/gu, "");
    const action = actions[0]![1]!.trim();
    const cue = /^\s*(?:[-*]\s*)?触发(?:情境)?\s*[:：]\s*([^\n]+)$/mu.exec(plain)?.[1]?.trim();
    return title.length >= 2 && title.length <= 180 && action.length >= 2 && action.length <= 500
      ? { title, action, cue, sourceText: reply } : null;
  })).filter((proposal) => proposal !== null);
  if (fields.length === 1) return fields[0]!;
  if (fields.length > 1 || labeledTitles.length || labeledActions.length || !plan.title || !plan.action) return null;
  const matchingReplies = replies.filter((reply) => reply.includes(plan.title!) && reply.includes(plan.action!));
  return matchingReplies.length === 1
    ? { title: plan.title, action: plan.action, cue: undefined, sourceText: matchingReplies[0]! } : null;
}

function habitGoalStagesMatchSource(plan: NonNullable<ParsedAssistantCommand["habitPlan"]>, source: string) {
  const plain = source.replace(/\*\*/gu, "");
  const blocks: string[][] = [];
  let block: string[] = [];
  let level: { indent: number; heading: number } | undefined;
  const finish = () => {
    if (block.length) blocks.push(block);
    block = [];
    level = undefined;
  };
  for (const line of plain.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const heading = /^\s{0,3}(#{1,6})\s+(.+)$/u.exec(line);
    const indent = /^\s*/u.exec(line)![0].length;
    const content = (heading?.[2] ?? line.trim()).replace(/^[-+*]\s+/u, "");
    const numbered = /^(?:\d+[.、)）]|[一二三四五六七八九十]+[、.])\s*(\S.*)$/u.exec(content);
    const stage = /^(?:第[一二三四五六七八九十\d]+阶段|阶段[一二三四五六七八九十\d]+)/u.test(numbered?.[1] ?? content);
    const headingLevel = heading?.[1]?.length ?? 0;
    // A stage owns its following paragraphs and nested details, but not the
    // next peer stage or a new goal/habit section. Markdown is presentation,
    // not permission to omit an advertised part of the accepted plan.
    const peer = !level || (headingLevel ? headingLevel <= level.heading || !level.heading
      : !level.heading && indent <= level.indent);
    const boundary = headingLevel && (!level?.heading || headingLevel <= level.heading) ||
      /^(?:习惯)?(?:名称|具体行为|触发情境|成长目标|学习目标)\s*[:：]/u.test(content);
    if ((stage || numbered) && peer) {
      if (level && (headingLevel !== level.heading || indent !== level.indent)) finish();
      level ??= { indent, heading: headingLevel };
      block.push(line.trim());
    } else if (boundary) {
      finish();
    } else if (block.length) {
      block[block.length - 1] += `\n${line.trim()}`;
    }
  }
  finish();
  const stages = plan.stages ?? [];
  const matchingBlocks = stages.length ? blocks.filter(lines =>
    stages.every(stage => lines.some(line => line.includes(stage.title)))) : [];
  if (matchingBlocks.length > 1) return false;
  const listed = matchingBlocks[0] ?? (stages.length && blocks.length === 1 ? blocks[0] : undefined);
  if (listed && listed.length !== stages.length) return false;
  if (!stages.length && blocks.length && /阶段|成长路径|学习路线/u.test(plain)) return false;
  const previous = new Set<string>();
  let lastPosition = -1;
  return stages.every((stage, index) => {
    const scope = listed?.[index] ?? plain;
    const position = plain.indexOf(stage.title, lastPosition + 1);
    if (position < 0 || previous.has(stage.stageKey) ||
        ![stage.title, stage.content, stage.objective, stage.completionCriterion]
          .filter((value): value is string => Boolean(value)).every(value => scope.includes(value)) ||
        stage.dependsOn?.some(key => !previous.has(key)) ||
        stage.estimatedMinutes !== undefined || stage.weight !== undefined) return false;
    previous.add(stage.stageKey);
    lastPosition = position;
    return true;
  });
}

export function acceptsPriorHabitProposal(text: string, plan: Pick<ParsedAssistantCommand, "title" | "action">, history: AssistantHistory) {
  return priorHabitProposal(text, plan, history) !== null;
}

/** The accepted object is the latest one actually shown, never an older plan guessed by the model. */
export function readAcceptedHabitProposal(text: string, history: AssistantHistory, proposalResponse?: ProposalResponse | null) {
  return priorHabitProposal(text, { title: null, action: null, ...(proposalResponse ? {proposalResponse} : {}) }, history);
}

/** A request for advice alone is not an instruction to save a habit. */
export function requestsHabitCreation(text: string, plan: ParsedAssistantCommand, history: AssistantHistory) {
  return plan.proposalResponse?.decision !== "reject" && plan.proposalResponse?.decision !== "defer" &&
    !deferHabitCreation.test(text) && !goalOnlyRequest(text) && !question.test(text) &&
    (createWords.test(text) || priorHabitProposal(text, plan, history) !== null);
}

export function recentHabitContext(history: AssistantHistory, habits: readonly OwnedHabit[]) {
  for (let index = history.length - 1; index >= 0; index--) {
    const turn = history[index]!;
    const matches = habits.filter(habit => turn.text.includes(habit.title));
    if (matches.length) return matches;
    // A question naming one owned habit can carry a short direct answer. Do
    // not keep searching older topics once the latest user has changed topic.
    if (turn.role === "user") {
      const accepted = readAcceptedHabitProposal(turn.text, history.slice(0, index));
      return accepted ? habits.filter(habit => habit.title === accepted.title) : [];
    }
  }
  return [];
}

/** Distinct stated sessions share one daily scoring budget and remain separately editable. */
export function conversationalOpportunityKey(day: string, text: string) {
  const periods = [["morning", /早上|上午|清晨/u], ["afternoon", /下午|午后/u], ["evening", /晚上|傍晚|今晚/u], ["noon", /中午/u]] as const;
  const period = periods.map(([name, pattern]) => ({ name, at: pattern.exec(text)?.index ?? Infinity }))
    .sort((left, right) => left.at - right.at).find(({ at }) => Number.isFinite(at))?.name;
  const ordinal = normalizeOpportunityOrdinal(/第([零〇一二两三四五六七八九十百\d]+)次/u.exec(text)?.[1]);
  if (!period && !ordinal) return `daily:${day}`;
  return `session:${day}:${period ?? "day"}${ordinal ? `:${ordinal}` : ""}`;
}

export function normalizeOpportunityOrdinal(value: string | undefined) {
  if (!value) return undefined;
  if (/^\d+$/u.test(value)) return Number.isSafeInteger(Number(value)) ? String(Number(value)) : value;
  const digits: Record<string, number> = { 零:0, 〇:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
  if (!/[十百]/u.test(value) && [...value].every(character => digits[character] !== undefined))
    return String(Number([...value].map(character => digits[character]).join("")));
  let total = 0, digit = 0;
  for (const character of value) {
    if (character === "十" || character === "百") { total += (digit || 1) * (character === "十" ? 10 : 100); digit = 0; }
    else if (digits[character] !== undefined) digit = digits[character]!;
    else return value;
  }
  return String(total + digit);
}

export function canonicalOpportunityKey(key: string) {
  const match = /^(session:\d{4}-\d{2}-\d{2}:[a-z]+):([^:]+)$/u.exec(key);
  const ordinal = normalizeOpportunityOrdinal(match?.[2]);
  return match && ordinal !== undefined ? `${match[1]}:${ordinal}` : key;
}

export function assistantObservedDay(localDate: string, command: Pick<SafeAssistantCommand, "when" | "occurredOn">) {
  return command.occurredOn ?? observationDay(localDate, command.when);
}

export function statesOpportunityDateCorrection(text: string) {
  return /(?:日期|时间|日子)[^，,。！？!?；;]{0,8}(?:错|不对)|(?:更正|纠正|记错|写错)[^，,。！？!?；;]{0,8}(?:日期|时间|日子)/u.test(text);
}

/** A rejected date in “是昨天，不是今天” is not a second asserted day.
 * With a calendar day present, 刚才 can describe the act of correcting it. */
function statedRelativeOpportunityDay(text: string) {
  const mentions = [...text.matchAll(/今天|昨天/gu)];
  const asserted = new Set(mentions.filter(match => !/(?:不是|并非)\s*$/u.test(text.slice(0, match.index)))
    .map(match => match[0]));
  if (mentions.length) return asserted.size === 1 ? asserted.has("昨天") ? "yesterday" as const : "today" as const : undefined;
  return /刚才|刚刚/u.test(text) ? "today" as const : undefined;
}
const doneWords =
  /(做了|完成了|已完成|执行了|打卡了|读了|阅读了|跑了|练习了|坚持了|已经做|刚做完|列出了|提出了|检查了|比较了|验证了|核对了|写了|用了)/u;
const missedWords = /(没做|没完成|没有完成|未执行|没执行|没打卡|忘记|忘了|没有做)/u;
const noCueWords =
  /(没(?:有)?机会|没(?:有)?触发|(?:未遇到|没遇到|没(?:有)?出现)[^。！？!?]{0,12}(?:触发|机会|时机))/u;
const opportunityWords =
  /(有(?:过|个)?机会|本来可以|(?:遇到|等到)(?:了)?(?:预设的|约定的)?[^。！？!?，,；;]{0,12}(?:触发|机会|时机))/u;
const reflectionWords = /(感觉|感受|自然|不用思考|没想|纠结|犹豫|抗拒|费力|顺手|轻松|自然而然|提醒|不假思索)|(?:大多|通常|基本)(?:已经)?(?:会|能)?(?:自己|主动)(?:开始|启动|动手)/u;
const completionPrefix = /^(?:我\s*)?(?:(今天|昨天)\s*)?(?:已经\s*)?(?:完成了|已完成|做了)\s*$/u;
/**
 * Never let the AI's confident intent label turn a conditional example,
 * future plan, somebody else's actions, or a no-record instruction into a
 * durable habit event. This is a conservative reject-only guard, not NLP.
 */
const nonActualEventWords =
  /(如果|假如|假设\s*(?:一下|一个|你|我|自己|他|她|今天|昨天|前天|明天|现在|接下来)|假定|例如|比如|举个例子|打算|计划|想打卡|准备打卡|明天|后天|下周|下个月|将来|以后会|可能|也许|希望明天|我准备|模拟|演示|测试一下|先不要记录|别记录|不用记录|不要记)/u;
const thirdPartyActor =
  /(?:我的?朋友|我的?同事|同学|老师|别人|他|她|他们|她们)[^。！？!?]{0,24}(?:完成了|做了|执行了|阅读了|跑了|练了|练习了|没做|没完成)/u;
const thirdPartyReflection =
  /(?:我的?朋友|我的?同事|同学|老师|别人|他|她|他们|她们)[^。！？!?]{0,24}(?:感觉|感受|自然|不用思考|没想|纠结|犹豫|抗拒|费力|顺手|轻松|提醒|启动|开始)/u;
const quotationPairs = new Map([
  ["“", "”"],
  ["「", "」"],
  ["『", "』"],
  ['"', '"']
]);

function insideQuotation(text: string, quote: string): boolean {
  if (!quote) return false;
  const start = text.indexOf(quote);
  if (start < 0) return false;
  const endings: string[] = [];
  for (const character of text.slice(0, start)) {
    if (character === endings.at(-1)) {
      endings.pop();
      continue;
    }
    const ending = quotationPairs.get(character);
    if (ending) endings.push(ending);
  }
  return endings.length > 0;
}

function completionStatementDay(
  text: string,
  title: string
): "today" | "yesterday" | null | undefined {
  const statement = text
    .trim()
    .replace(/[。.!！]+$/u, "")
    .trimEnd();
  if (!statement.endsWith(title)) return undefined;
  const prefix = completionPrefix.exec(statement.slice(0, -title.length));
  if (!prefix) return undefined;
  if (prefix[1] === "今天") return "today";
  if (prefix[1] === "昨天") return "yesterday";
  return null;
}

function clarification(message: string): SafeAssistantCommand {
  return {
    intent: "clarify",
    habitId: null,
    title: null,
    action: null,
    cue: null,
    status: null,
    when: null,
    initiationLevel: null,
    confidence: 0,
    quote: null,
    reply: message,
    requestRefit: false,
    target: null
  };
}
/**
 * AI output is only a proposal. It cannot bind another user's habit, infer
 * a completion from a question, or turn weak prose into a numeric self-rating.
 */
export function authorizeAssistantCommand(
  raw: unknown,
  userText: string,
  habits: readonly OwnedHabit[],
  history: AssistantHistory = [],
  completedConversationHabitId?: string
): SafeAssistantCommand {
  const parsed = commandSchema.safeParse(raw);
  if (!parsed.success) return clarification("我没能可靠理解这条消息，能再说明一次吗？");
  let v = parsed.data;
  const historyText = history.map((message) => message.text).join("\n");
  const currentMatches = habits.filter((habit) => userText.includes(habit.title));
  const historyMatches = recentHabitContext(history, habits);
  const completionMatches = v.intent === "record_reflection" && !v.when && !v.occurredOn &&
    !currentMatches.length && !historyMatches.length
    ? habits.filter(habit => habit.id === completedConversationHabitId) : [];
  const all = v.habitId
    ? habits.filter((x) => x.id === v.habitId)
    : currentMatches.length
      ? currentMatches
      : historyMatches.length ? historyMatches : completionMatches;
  const target = all.length === 1 ? all[0]! : null;
  if (v.intent === "chat" || v.intent === "clarify") return { ...v, target: null };
  if ((v.intent === "record_opportunity" || v.intent === "record_reflection") &&
      !/\d{4}-\d{2}-\d{2}/u.test(userText)) {
    const statedDay = statedRelativeOpportunityDay(userText);
    if (statedDay) v = { ...v, when: statedDay, occurredOn: null };
  }
  if (v.occurredOn && !userText.includes(v.occurredOn)) {
    const relativeDay = v.when === statedRelativeOpportunityDay(userText);
    if (!relativeDay || /\d{4}-\d{2}-\d{2}/u.test(userText)) {
      return clarification("请说明这条记录实际发生的日期。你可以使用 YYYY-MM-DD。");
    }
    // Resolve the user's stated relative day from the validated client calendar
    // in the executor, rather than trusting the model's calculated ISO date.
    v = { ...v, occurredOn: null };
  }
  if (v.intent === "create_habit") {
    if (goalOnlyRequest(userText)) return clarification("本轮只处理目标，没有另建习惯。");
    if (v.proposalResponse?.decision === "reject" || v.proposalResponse?.decision === "defer" || deferHabitCreation.test(userText)) {
      return clarification("本轮先讨论提案，尚未建立习惯。你明确同意后再保存。");
    }
    const acceptedProposal = priorHabitProposal(userText, v, history);
    if (acceptedProposal) {
      v = { ...v, title: acceptedProposal.title, action: acceptedProposal.action,
        cue: acceptedProposal.cue ?? v.cue };
    }
    if (
      question.test(userText) ||
      (!createWords.test(userText) && !acceptedProposal) ||
      !v.title?.trim() ||
      !v.action?.trim() ||
      v.title.trim().length < 2 ||
      v.action.trim().length < 2 ||
      v.confidence < 0.7
    )
      return clarification(
        "我可以帮你创建习惯。请明确说出要养成的行为，例如“帮我添加一个睡前阅读10页的习惯”。"
      );
    // Never invent quantitative goals: an LLM must not turn "read daily"
    // into "read 10 pages" unless the user actually stated 10.
    const userNumbers = new Set((acceptedProposal ? historyText : userText).match(/\d+(?:\.\d+)?/g) ?? []);
    const proposedNumbers =
      (v.title + " " + v.action + " " + (v.cue ?? "")).match(/\d+(?:\.\d+)?/g) ?? [];
    if (proposedNumbers.some((n) => !userNumbers.has(n)))
      return clarification("我不会替你编造次数或时长，请直接说明希望每天做多少。");
    if (v.habitPlan && !habitGoalStagesMatchSource(v.habitPlan, acceptedProposal?.sourceText ?? userText)) {
      return clarification("成长目标的阶段与本次同意的方案不一致，我没有保存。请核对各阶段及完成标准。");
    }
    return {
      ...v,
      title: v.title.trim(),
      action: v.action.trim(),
      cue: v.cue?.trim() || null,
      target: null
    };
  }
  if (!target) return clarification("请说清楚是哪一项习惯，比如直接提到它的名字。");
  const currentNamesTarget = userText.includes(target.title);
  const contextualMatches = historyMatches.length ? historyMatches : completionMatches;
  const historyNamesTarget = contextualMatches.some(habit => habit.id === target.id);
  const contextualReflection =
    v.intent === "record_reflection" &&
    historyNamesTarget &&
    !!v.quote &&
    userText.includes(v.quote) &&
    reflectionWords.test(userText);
  if (habits.length > 1) {
    // History may disambiguate a direct reflection, but it can never authorize
    // an execution write or select between multiple habits mentioned in it.
    const named = currentMatches.length
      ? currentMatches
      : contextualReflection || contextualMatches.length === 1
        ? contextualMatches
        : [];
    if (named.length !== 1 || named[0]!.id !== target.id)
      return clarification("为了避免把记录写进错误的习惯，请在这句话里直接说出完整习惯名称。");
  }
  if (v.intent === "check_progress") {
    const statedDay =
      v.status === "done" ? completionStatementDay(userText, target.title) : undefined;
    if (statedDay === undefined) return { ...v, target };
    if (statedDay === null || statedDay !== v.when)
      return clarification("请明确说出今天还是昨天完成了这项习惯。");
    // Recover a mistagged completion only for a standalone statement about the
    // selected habit. The regular ownership, date and event checks still apply.
    v = { ...v, intent: "record_opportunity", initiationLevel: null, quote: null };
  }
  const contextualAction = (v.intent === "record_opportunity" || v.intent === "record_reflection") && historyNamesTarget &&
    contextualMatches.length === 1 && currentMatches.length === 0;
  if (!currentNamesTarget && !contextualReflection && !contextualAction)
    return clarification("为了避免把消息误写到另一项习惯，请在这句话里直接说出习惯的完整名称。");
  if (nonActualEventWords.test(userText) || thirdPartyActor.test(userText))
    return clarification(
      "这段文字可能是在描述计划、假设或他人的行为，我不会自动登记为你已发生的记录。请明确说出自己今天或昨天实际做了什么。"
    );
  if (question.test(userText))
    return clarification(
      "这句看起来是在提问，我不会把它自动写成已执行记录。需要记录的话，请直接说“我今天完成了某某习惯”。"
    );
  if (
    (/(?:今天|昨天)/u.test(userText) && !statedRelativeOpportunityDay(userText)) ||
    (statedRelativeOpportunityDay(userText) && v.when !== statedRelativeOpportunityDay(userText)) ||
    (v.when === "yesterday" && !userText.includes("昨天")) ||
    (v.when === "today" && statedRelativeOpportunityDay(userText) === "yesterday")
  )
    return clarification("日期不够确定。请说明这次是今天还是昨天的记录。");
  if (v.intent === "record_opportunity") {
    const explicitDate = v.occurredOn && userText.includes(v.occurredOn);
    if (
      !explicitDate && (!v.when ||
      (v.when === "today" && !/今天|刚才|刚刚|上午|下午|早上|中午|晚上|今晚/u.test(userText)) ||
      (v.when === "yesterday" && !userText.includes("昨天")))
    )
      return clarification(
        "我不会把未说明日期的消息默认记录为今天。请明确说出今天还是昨天发生的事情。"
      );
    if (!v.status || v.confidence < 0.75)
      return clarification(
        "我不确定你是否完成了这次行动，请说清楚“已完成”“有机会未做”或“没有触发机会”。"
      );
    const datedCorrectionCompletion = v.eventId && v.opportunityRelation === "correct" && statesOpportunityDateCorrection(userText) &&
      /(?:^|[，,。；;])\s*(?:实际|其实)?是(?:在)?(?:今天|昨天)[^，,。；;]{0,12}(?:做|完成)的/u.test(userText);
    if (
      v.status === "done" &&
      ((!doneWords.test(userText) && !datedCorrectionCompletion) || missedWords.test(userText) || noCueWords.test(userText))
    )
      return clarification("我没有找到明确的“已经执行”证据，请直接告诉我是否完成了。");
    if (
      v.status === "missed" &&
      (noCueWords.test(userText) || /(?:还没|尚未|等会|待会|一会儿)/u.test(userText))
    )
      return clarification(
        "这可能是尚未执行或根本没有触发机会，不能自动算作一次有机会未做。请说明实际情况。"
      );
    if (v.status === "missed" && (!missedWords.test(userText) || !opportunityWords.test(userText)))
      return clarification("这次有机会做，但最后没做，还是没有遇到机会？");
    if (v.status === "no_cue" && (!noCueWords.test(userText) || doneWords.test(userText)))
      return clarification("请明确说出这次没有出现触发机会。");
    return { ...v, target };
  }
  if (v.intent === "record_reflection") {
    // A reflective diary can have no resolved event date. If a date is supplied
    // by the model, it must be explicitly grounded in the user's actual text.
    // Otherwise keep the note unlinked rather than silently picking today.
    if (
      (v.when === "today" && !/今天|刚才|刚刚|上午|下午|早上|中午|晚上|今晚/u.test(userText)) ||
      (v.when === "yesterday" && !userText.includes("昨天")) ||
      (v.when === null && /(?:今天|昨天)/u.test(userText))
    )
      return clarification(
        "请明确这条感受是今天、昨天，还是只想记录一般感受；没有确定日期时我不会绑定某天的行动记录。"
      );
    if (!reflectionWords.test(userText) || v.confidence < 0.7)
      return clarification("我可以记录你的感受。请描述开始行动时是自然、犹豫还是需要刻意思考。");
    if (thirdPartyReflection.test(userText) || insideQuotation(userText, v.quote ?? ""))
      return clarification("这看起来是在描述他人的感受或引用内容，我不会把它保存成本人的自评。");
    return { ...v, target };
  }
  return clarification("这项操作暂时不支持；我不会修改其他数据。");
}
function currentOwnInitiationStatement(userText: string) {
  // Preserve ambiguous notes rather than extracting one convenient substring
  // across a different person, historical contrast or negated claim.
  return !nonActualEventWords.test(userText) && currentOwnHabitInitiationStatement(userText);
}

export function verifiedInitiationEvidence(plan: SafeAssistantCommand, userText: string) {
  const q = plan.quote?.trim();
  if (
    plan.initiationLevel === null ||
    plan.confidence < 0.75 ||
    !q ||
    q.length < 3 ||
    !userText.includes(q) || !currentOwnInitiationStatement(userText) ||
    !groundedHabitInitiationQuote(userText, q, plan.initiationLevel)
  )
    return null;
  return { level: plan.initiationLevel, quote: q, confidence: plan.confidence };
}

export function validateClientLocalDate(value: string, now = new Date()): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("BAD_LOCAL_DATE");
  const d = new Date(value + "T12:00:00.000Z");
  if (
    !Number.isFinite(d.getTime()) ||
    d.toISOString().slice(0, 10) !== value ||
    Math.abs(d.getTime() - now.getTime()) > 36 * 60 * 60 * 1000
  )
    throw new Error("BAD_LOCAL_DATE");
  return value;
}
export function observationDay(localDate: string, when: "today" | "yesterday" | null) {
  const date = new Date(localDate + "T12:00:00.000Z");
  if (when === "yesterday") date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/** Keyed hash avoids offline guessing of short, predictable diary messages. */
export function assistantMessageDigest(message: string): string {
  const key = process.env.AI_ASSISTANT_DIGEST_SECRET || process.env.RATE_LIMIT_SECRET;
  if (!key || key.length < 24) throw new Error("ASSISTANT_DIGEST_SECRET_NOT_CONFIGURED");
  return createHmac("sha256", key).update(message, "utf8").digest("hex");
}
