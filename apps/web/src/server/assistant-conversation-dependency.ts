import type { PrismaClient } from "@/generated/prisma/client";
import { authorizeAssistantCommand, readAcceptedHabitProposal, readDisplayedHabitProposal, recentHabitContext,
  type OwnedHabit, type ParsedAssistantCommand } from "./assistant-command";
import { assistantRequestSchema, type AssistantRequest } from "./assistant-request";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_DEFERRED } from "./assistant-conversation";
import { currentOwnHabitInitiationStatement, groundedHabitInitiationQuote } from "./habit-annotation-grounding";

/** A dependent feedback turn waits without consuming a provider retry attempt. */
export class PendingConversationDependency extends Error {
  constructor(readonly retryAt: Date, code: string) {
    super(code);
  }
}

export class PendingHabitCreation extends PendingConversationDependency {
  constructor(retryAt: Date) {
    super(retryAt, "ASSISTANT_HABIT_CREATION_PENDING");
  }
}

export class PendingHabitFeedback extends PendingHabitCreation {
  constructor(retryAt: Date) {
    super(retryAt);
    this.message = "ASSISTANT_HABIT_FEEDBACK_PENDING";
  }
}

/** Never wait on an unrelated job or a terminal failure. A committed receipt
 * must still be looked up again and reauthorized when the worker resumes. */
export async function waitForPreviousGoal(db: Pick<PrismaClient, "modelFitJob">, userId: string,
  conversationId: string, analysisId: string, now = new Date()) {
  const previous = await db.modelFitJob.findFirst({
    where: { userId, subjectType: "conversation", subjectId: conversationId, jobType: CONVERSATION_ANALYSIS_JOB,
      inputPayload: { path: ["body", "requestId"], equals: analysisId } },
    select: { status: true, lastError: true, notBefore: true }
  });
  if (!previous || (previous.status !== "PENDING" && previous.status !== "CLAIMED" &&
      !(previous.status === "SKIPPED" && previous.lastError === CONVERSATION_DEFERRED))) return;
  throw new PendingConversationDependency(previous.notBefore && previous.notBefore > now
    ? previous.notBefore : new Date(now.getTime() + 2_000), "ASSISTANT_GOAL_PROGRESS_PENDING");
}

export type PendingHabitPlanContext = { requestId: string; title: string; action: string; cue?: string;
  acceptance: "accepted" | "awaiting_interpretation"; response: string };
type QueuedCreation = PendingHabitPlanContext & { notBefore: Date | null; createdHabit?: OwnedHabit };

async function readQueuedHabitCreations(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[]): Promise<QueuedCreation[]> {
  if (body.responseMode !== "conversation") return [];
  const current = await db.modelFitJob.findFirst({ where: { userId, jobType: CONVERSATION_ANALYSIS_JOB,
    inputPayload: { path: ["body", "requestId"], equals: body.requestId } }, select: { createdAt: true } });
  if (!current) return [];
  const waiting = await db.modelFitJob.findMany({ where: { userId, jobType: CONVERSATION_ANALYSIS_JOB,
    createdAt: { lt: current.createdAt },
    OR: [{ status: { in: ["PENDING", "CLAIMED", "DONE"] } }, { status: "SKIPPED", lastError: CONVERSATION_DEFERRED }] },
    orderBy: { createdAt: "desc" }, take: 8, select: { inputPayload: true, notBefore: true, status: true, result: true } });
  const queued: QueuedCreation[] = [];
  for (const { inputPayload, notBefore, status, result } of waiting) {
    const parsed = assistantRequestSchema.safeParse((inputPayload as { body?: unknown } | null)?.body);
    if (!parsed.success || parsed.data.requestId === body.requestId) continue;
    // Creation's authorization and recovery read the same persisted foreground
    // history, including when the provider failed before interpreting assent.
    const displayed = readDisplayedHabitProposal(parsed.data.history ?? []);
    if (!displayed) continue;
    const change = result && typeof result === "object" && !Array.isArray(result) ? result.change : null;
    const createdHabit = change && typeof change === "object" && !Array.isArray(change) && change.kind === "habit_created"
      ? habits.find(habit => habit.id === change.habitId && habit.title === displayed.title && change.habitTitle === displayed.title)
      : undefined;
    const accepted = Boolean(createdHabit || readAcceptedHabitProposal(parsed.data.message, parsed.data.history ?? []));
    const candidate: QueuedCreation = { title: displayed.title, action: displayed.action, ...(displayed.cue === undefined ? {} : { cue: displayed.cue }),
      requestId: parsed.data.requestId, notBefore, response: parsed.data.message,
      acceptance: accepted ? "accepted" as const : "awaiting_interpretation" as const,
      ...(createdHabit ? { createdHabit } : {}) };
    if (status === "DONE" && !createdHabit) {
      // Creation may commit after this analysis captured its owned-habit list.
      // Verify only this exact conversation's new active habit, then refresh the
      // entire analysis on its normal deferred retry instead of merging snapshots.
      if (change && typeof change === "object" && !Array.isArray(change) && change.kind === "habit_created" &&
          typeof change.habitId === "string" && change.habitTitle === displayed.title && referencesCreation(body, candidate) &&
          await db.habit.findFirst({ where: { id: change.habitId, userId, title: displayed.title, archivedAt: null }, select: { id: true } }))
        throw new PendingHabitCreation(new Date(Date.now() + 2_000));
      continue;
    }
    queued.push(candidate);
  }
  const routines = new Map<string, QueuedCreation[]>();
  for (const plan of queued.filter(plan => referencesCreation(body, plan))) {
    const identity = JSON.stringify([plan.title, plan.action]);
    routines.set(identity, [...(routines.get(identity) ?? []), plan]);
  }
  return [...routines.values()].flatMap(plans => {
    const createdIds = new Set(plans.flatMap(plan => plan.createdHabit ? [plan.createdHabit.id] : []));
    // Repeated foreground acknowledgements may restate the same routine. They
    // are not new creations: prefer its committed identity, or its oldest
    // referenced pending parent. Different real identities remain ambiguous.
    if (createdIds.size > 1) return plans;
    return [createdIds.size === 1 ? plans.find(plan => plan.createdHabit)! : plans.at(-1)!];
  });
}

function referencesCreation(body: AssistantRequest, plan: QueuedCreation) {
  const history = body.history ?? [];
  // A same-named plan elsewhere in this account is not this conversation's
  // dependency: the saved proposal and its actual response must both be here.
  const hasAnchor = history.some((turn, index) => {
    if (turn.role !== "user" || turn.text !== plan.response) return false;
    const displayed = readDisplayedHabitProposal(history.slice(0, index));
    return displayed?.title === plan.title && displayed.action === plan.action;
  });
  if (!hasAnchor) return false;
  if (body.message.includes(plan.title)) return true;
  if (recentHabitContext(history, [{ id: plan.requestId, title: plan.title }]).length === 1) return true;
  let previousUser = history.length - 1;
  while (previousUser >= 0 && history[previousUser]?.role !== "user") previousUser--;
  if (previousUser < 0 || history[previousUser]!.text !== plan.response) return false;
  const displayed = readDisplayedHabitProposal(history.slice(0, previousUser));
  return displayed?.title === plan.title && displayed.action === plan.action;
}

/** Pending proposals can await interpretation; neither state is an owned habit. */
export async function readPendingHabitCreationContext(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[]) {
  return (await readQueuedHabitCreations(db, userId, body, habits))
    .filter(plan => !plan.createdHabit && referencesCreation(body, plan))
    .map(({ notBefore: _notBefore, createdHabit: _createdHabit, ...plan }) => plan);
}

/** A feedback retry retains its original chat snapshot. Recover only the real
 * owned creation receipt it references, so an unnamed reply resolves correctly. */
export async function recoverHabitCreationHistory(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[]) {
  const history = body.history ?? [];
  const related = (await readQueuedHabitCreations(db, userId, body, habits))
    .filter(plan => plan.createdHabit && referencesCreation(body, plan));
  if (related.length !== 1 || habits.some(habit => body.message.includes(habit.title) && habit.id !== related[0]!.createdHabit!.id)) return history;
  return [...history, { role: "assistant" as const, text: `已建立「${related[0]!.createdHabit!.title}」。` }];
}

/** Wait for the exact preceding completion, never synthesize its event or feeling. */
export async function waitForPreviousHabitFeedback(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[], previousConversationRequestId: string | undefined, now = new Date()) {
  if (body.responseMode !== "conversation" || !previousConversationRequestId ||
      /\d{4}-\d{2}-\d{2}|今天|昨天|前天|明天|后天|今早|昨晚|刚才|刚刚|上午|下午|早上|晚上|中午|今晚|星期|周[一二三四五六日天]|\d+[月日号]/u.test(body.message)) return;
  const history = body.history ?? [];
  const target = recentHabitContext(history, habits);
  if (target.length !== 1 || habits.some(habit => habit.id !== target[0]!.id && body.message.includes(habit.title))) return;
  const noRecord = /(?:不要|别|不用|无需|不许|不想|不希望)(?:(?:帮|为|给)我)?(?:记录|记下|保存|存档)/u;
  if (noRecord.test(body.message) || !currentOwnHabitInitiationStatement(body.message)) return;
  const quote = body.message.match(/[^。！？!?；;\r\n]+[。！？!?；;]?/gu)?.find(sentence => sentence.length <= 180 &&
    [0, 1, 2, 3, 4].some(level => groundedHabitInitiationQuote(body.message, sentence, level)));
  if (!quote) return;
  const probe: ParsedAssistantCommand = { intent: "record_reflection", habitId: target[0]!.id,
    title: null, action: null, cue: null, status: null, when: null, initiationLevel: null,
    confidence: 1, quote, reply: "", requestRefit: false };
  // This high-confidence probe decides only whether to WAIT. Its command and
  // provisional feeling are never executed, persisted or supplied as evidence.
  if (authorizeAssistantCommand(probe, body.message, habits, history).intent !== "record_reflection") return;
  const previousMessage = history.filter(turn => turn.role === "user").at(-1)?.text;
  if (!previousMessage || noRecord.test(previousMessage)) return;
  const previous = await db.modelFitJob.findFirst({ where: {
    userId, subjectType: "conversation", subjectId: previousConversationRequestId, jobType: CONVERSATION_ANALYSIS_JOB
  }, select: { inputPayload: true, status: true, lastError: true, notBefore: true } });
  if (!previous || (previous.status !== "PENDING" && previous.status !== "CLAIMED" &&
      !(previous.status === "SKIPPED" && previous.lastError === CONVERSATION_DEFERRED))) return;
  const parsed = assistantRequestSchema.safeParse((previous.inputPayload as { body?: unknown } | null)?.body);
  if (!parsed.success || parsed.data.message !== previousMessage || parsed.data.responseMode !== "conversation") return;
  const date = /\d{4}-\d{2}-\d{2}/u.exec(previousMessage)?.[0];
  const when = previousMessage.includes("昨天") ? "yesterday" : /今天|刚才|刚刚|上午|下午|早上|中午|晚上|今晚/u.test(previousMessage) ? "today" : null;
  if (!date && !when) return;
  const completion = authorizeAssistantCommand({ ...probe, intent: "record_opportunity", status: "done", when,
    occurredOn: date ?? null, quote: null }, previousMessage, habits, history);
  if (completion.intent !== "record_opportunity" || completion.target?.id !== target[0]!.id) return;
  throw new PendingHabitFeedback(previous.notBefore && previous.notBefore > now
    ? previous.notBefore : new Date(now.getTime() + 2_000));
}

export async function waitForPendingHabitCreation(
  db: PrismaClient, userId: string, body: AssistantRequest, modelProposal: ParsedAssistantCommand | null,
  habits: readonly OwnedHabit[], now = new Date()
) {
  if (modelProposal && modelProposal.intent !== "record_opportunity" && modelProposal.intent !== "record_reflection") return;
  const proposal: ParsedAssistantCommand = modelProposal ?? { intent: "chat", habitId: null, title: null, action: null,
    cue: null, status: null, when: null, initiationLevel: null, confidence: 0, quote: null, reply: "", requestRefit: false };
  // An explicitly named owned target is independent. A model-selected ID alone
  // cannot override this conversation's accepted, still-pending proposal.
  if (habits.some(({ title }) => body.message.includes(title))) return;
  const waiting = (await readQueuedHabitCreations(db, userId, body, habits)).filter(plan => !plan.createdHabit);
  const history = body.history ?? [];
  const dependencies = waiting.flatMap(plan => {
    if (proposal.title && proposal.title !== plan.title) return [];
    if (!referencesCreation(body, plan)) return [];
    // This temporary reference only checks factuality before waiting. It is
    // never executed or offered to the provider as an owned habit.
    const target = { id: plan.requestId, title: plan.title };
    const context = [...history, { role: "assistant" as const, text: `待处理的习惯提案：${target.title}` }];
    // This rejects nonfactual/unrelated text only to decide whether to WAIT.
    // A stale model classification or quote must not save a dependent reply
    // against another owned habit. After creation a fresh normal proposal is
    // still required; these temporary commands are never executed.
    const candidates = [proposal,
      { ...proposal, intent: "record_opportunity" as const, status: "done" as const, when: null,
        occurredOn: null, quote: null, initiationLevel: null, confidence: 1 },
      { ...proposal, intent: "record_reflection" as const, when: null, occurredOn: null,
        quote: body.message, initiationLevel: null, confidence: 1 }];
    const factual = candidates.some(candidate => {
      const grounded = authorizeAssistantCommand({ ...candidate, habitId: target.id }, body.message, [target], context);
      return grounded.intent === "record_opportunity" || grounded.intent === "record_reflection";
    });
    return factual ? [plan] : [];
  });
  if (dependencies.length !== 1) return;
  const retryAt = dependencies[0]!.notBefore;
  throw new PendingHabitCreation(retryAt && retryAt > now ? retryAt : new Date(now.getTime() + 2_000));
}
