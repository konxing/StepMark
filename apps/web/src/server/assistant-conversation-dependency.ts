import type { PrismaClient } from "@/generated/prisma/client";
import { authorizeAssistantCommand, readAcceptedHabitProposal, type OwnedHabit, type ParsedAssistantCommand } from "./assistant-command";
import { assistantRequestSchema, type AssistantRequest } from "./assistant-request";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_DEFERRED } from "./assistant-conversation";

/** A dependent feedback turn waits without consuming a provider retry attempt. */
export class PendingHabitCreation extends Error {
  constructor(readonly retryAt: Date) {
    super("ASSISTANT_HABIT_CREATION_PENDING");
  }
}

type QueuedCreation = { requestId: string; title: string; action: string; cue?: string; notBefore: Date | null };

async function readQueuedHabitCreations(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[]): Promise<QueuedCreation[]> {
  if (body.responseMode !== "conversation") return [];
  const current = await db.modelFitJob.findFirst({ where: { userId, jobType: CONVERSATION_ANALYSIS_JOB,
    inputPayload: { path: ["body", "requestId"], equals: body.requestId } }, select: { createdAt: true } });
  // Only queued feedback can be deferred; direct legacy executions keep their contract.
  if (!current) return [];
  const waiting = await db.modelFitJob.findMany({ where: { userId, jobType: CONVERSATION_ANALYSIS_JOB,
    createdAt: { lt: current.createdAt },
    OR: [{ status: { in: ["PENDING", "CLAIMED"] } }, { status: "SKIPPED", lastError: CONVERSATION_DEFERRED }] },
    orderBy: { createdAt: "desc" }, take: 8, select: { inputPayload: true, notBefore: true } });
  return waiting.flatMap(({ inputPayload, notBefore }) => {
    const parsed = assistantRequestSchema.safeParse((inputPayload as { body?: unknown } | null)?.body);
    if (!parsed.success || parsed.data.requestId === body.requestId) return [];
    const accepted = readAcceptedHabitProposal(parsed.data.message, parsed.data.history ?? []);
    return accepted && !habits.some(({ title }) => title === accepted.title)
      ? [{ title: accepted.title, action: accepted.action, ...(accepted.cue === undefined ? {} : { cue: accepted.cue }),
        requestId: parsed.data.requestId, notBefore }] : [];
  });
}

/** Pending plans inform interpretation, but are never exposed as owned habit IDs. */
export async function readPendingHabitCreationContext(db: PrismaClient, userId: string, body: AssistantRequest,
  habits: readonly OwnedHabit[]) {
  return (await readQueuedHabitCreations(db, userId, body, habits))
    .map(({ notBefore: _notBefore, ...plan }) => plan);
}

export async function waitForPendingHabitCreation(
  db: PrismaClient, userId: string, body: AssistantRequest, proposal: ParsedAssistantCommand,
  habits: readonly OwnedHabit[], now = new Date()
) {
  if (proposal.intent !== "record_opportunity" && proposal.intent !== "record_reflection") return;
  // A concrete owned target is independent; an unowned model ID is never rebound.
  if (proposal.habitId || habits.some(({ title }) => body.message.includes(title))) return;
  const waiting = await readQueuedHabitCreations(db, userId, body, habits);
  const history = body.history ?? [];
  let previousUser = -1;
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index]?.role === "user") { previousUser = index; break; }
  }
  const recentAcceptance = previousUser >= 0
    ? readAcceptedHabitProposal(history[previousUser]!.text, history.slice(0, previousUser)) : null;
  const recentReply = history.filter(({ role }) => role === "assistant").at(-1)?.text ?? "";
  const dependencies = waiting.flatMap(accepted => {
    const referenced = body.message.includes(accepted.title) || recentReply.includes(accepted.title) ||
      recentAcceptance?.title === accepted.title;
    if (!referenced) return [];
    // Reuse the regular factual/date/ownership-shaped validation without writing
    // anything. The temporary ID is only a reference to this owner's creation turn.
    const target = { id: accepted.requestId, title: accepted.title };
    const grounded = authorizeAssistantCommand({ ...proposal, habitId: target.id }, body.message, [target], history);
    return grounded.intent === proposal.intent ? [accepted] : [];
  });
  if (dependencies.length !== 1) return;
  const retryAt = dependencies[0]!.notBefore;
  throw new PendingHabitCreation(retryAt && retryAt > now ? retryAt : new Date(now.getTime() + 2_000));
}
