import type { PrismaClient } from "@/generated/prisma/client";
import { authorizeAssistantCommand, readAcceptedHabitProposal, readDisplayedHabitProposal, recentHabitContext,
  type OwnedHabit, type ParsedAssistantCommand } from "./assistant-command";
import { assistantRequestSchema, type AssistantRequest } from "./assistant-request";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_DEFERRED } from "./assistant-conversation";

/** A dependent feedback turn waits without consuming a provider retry attempt. */
export class PendingHabitCreation extends Error {
  constructor(readonly retryAt: Date) {
    super("ASSISTANT_HABIT_CREATION_PENDING");
  }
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
  return waiting.flatMap(({ inputPayload, notBefore, status, result }) => {
    const parsed = assistantRequestSchema.safeParse((inputPayload as { body?: unknown } | null)?.body);
    if (!parsed.success || parsed.data.requestId === body.requestId) return [];
    // Creation's authorization and recovery read the same persisted foreground
    // history, including when the provider failed before interpreting assent.
    const displayed = readDisplayedHabitProposal(parsed.data.history ?? []);
    if (!displayed) return [];
    const change = result && typeof result === "object" && !Array.isArray(result) ? result.change : null;
    const createdHabit = change && typeof change === "object" && !Array.isArray(change) && change.kind === "habit_created"
      ? habits.find(habit => habit.id === change.habitId && habit.title === displayed.title && change.habitTitle === displayed.title)
      : undefined;
    if (status === "DONE" && !createdHabit) return [];
    const accepted = Boolean(createdHabit || readAcceptedHabitProposal(parsed.data.message, parsed.data.history ?? []));
    return [{ title: displayed.title, action: displayed.action, ...(displayed.cue === undefined ? {} : { cue: displayed.cue }),
      requestId: parsed.data.requestId, notBefore, response: parsed.data.message,
      acceptance: accepted ? "accepted" as const : "awaiting_interpretation" as const,
      ...(createdHabit ? { createdHabit } : {}) }];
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
