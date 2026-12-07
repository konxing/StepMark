import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { z } from "zod";
import type { AssistantRequest } from "./assistant-request";
import { groundedComBHypotheses } from "./com-b-grounding";
import { readPersonalModelAiConsent, type PersonalModelAiConsent } from "./personal-model-ai-consent";
import { canGroundWorkEvidence, groundedWorkSource, workDomains } from "./work-evidence";
import { growthEvidenceFence, growthEvidencePromptView, growthSearchDates, readGrowthEvidencePool, searchPastGrowthEvidence } from "./work-evidence-candidates";
import { groundGrowthPlan } from "./work-evidence-proposal";

type AssistantGrowthTopics = { goals: readonly { id: string; title: string }[]; habits: readonly { id: string; title: string }[] };

export async function prepareAssistantGrowth(
  db: Prisma.TransactionClient & Partial<Pick<PrismaClient, "$transaction">>, userId: string, body: AssistantRequest, currentGrant?: PersonalModelAiConsent,
  topics?: AssistantGrowthTopics
) {
  const requested = body.recordGrowthEvidence === true;
  const groundable = requested && canGroundWorkEvidence(body.message);
  const shareHistory = body.growthEvidenceScope === "history-v1";
  const goal = topics?.goals.find(({ id }) => id === body.selectedGoalId);
  const [pool, contextConsent, links] = await Promise.all([
    groundable ? readGrowthEvidencePool(db, userId) : [],
    groundable && shareHistory && body.consentToResearch ? currentGrant ?? readPersonalModelAiConsent(db, userId) : undefined,
    groundable && shareHistory && goal ? db.goalLink.findMany({
      where: { goalId: goal.id, goal: { userId }, targetType: { in: ["habit", "task", "ability", "work_evidence"] } },
      select: { targetId: true, targetType: true }, orderBy: { id: "asc" }, take: 16
    }) : []
  ]);
  const contextGrantAt = contextConsent?.granted ? contextConsent.grantedAt?.getTime() : undefined;
  const dates = growthSearchDates(body.message, body.localDate, body.timeZone !== undefined || body.timezoneOffsetMinutes !== undefined);
  const linkedHabits = new Set(links.filter(({ targetType }) => targetType === "habit").map(({ targetId }) => targetId));
  const namedHabits = topics?.habits.filter(({ id, title }) => linkedHabits.has(id) || body.message.includes(title)).slice(0, 3) ?? [];
  const target = body.growthEvidenceTarget && { ...body.growthEvidenceTarget, id: body.growthEvidenceTarget.id.toLowerCase() };
  const scope = {
    ...(dates ? { dates } : {}), selected: target,
    topic: [goal?.title, ...namedHabits.map(({ title }) => title)].filter(Boolean).join(" "),
    taskIds: links.filter(({ targetType }) => targetType === "task").map(({ targetId }) => targetId),
    evidenceIds: links.filter(({ targetType, targetId }) => targetType === "work_evidence" && z.uuid().safeParse(targetId).success)
      .map(({ targetId }) => targetId),
    abilityCodes: links.filter(({ targetType, targetId }) => targetType === "ability" && Object.hasOwn(workDomains, targetId))
      .map(({ targetId }) => targetId)
  };
  let history = shareHistory ? pool : [];
  let historyUnavailable = false;
  if (history.length === 64) {
    try {
      history = db.$transaction ? await db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '450ms'`;
        return searchPastGrowthEvidence(tx, userId, pool, scope);
      }, { maxWait: 500, timeout: 1300 }) : await searchPastGrowthEvidence(db, userId, pool, scope);
    } catch {
      historyUnavailable = true;
    }
  }
  const ranked = growthEvidencePromptView(history, body.message, scope);
  const candidates = target ? ranked.filter(({ id, revision }) => id === target.id && revision === target.revision) : ranked;
  const recentIds = new Set(pool.map(({ id }) => id));
  const olderCandidates = candidates.filter(({ id }) => !recentIds.has(id)).map(({ id, revision }) => ({ id, revision }));
  const report = { reportDay: body.localDate, timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes };
  return {
    groundable,
    candidates,
    prompt: groundable && shareHistory ? { report, candidates, contextAllowed: contextGrantAt !== undefined } : undefined,
    ground(proposal: { growthEvidence: unknown; comB: unknown }) {
      const proposed = groundGrowthPlan(proposal.growthEvidence, body.message, report, candidates, contextGrantAt !== undefined);
      const selectionConflict = target && (!candidates.length || proposed.changes.some(({ op }) => op === "create"));
      const plan = selectionConflict || (historyUnavailable && proposed.changes.length) || (!shareHistory && pool.length && proposed.changes.length)
        ? { changes: [], duplicate: false, needsConfirmation: true }
        : proposed;
      const reviewResubmission = !plan.needsConfirmation && plan.duplicate && proposed.duplicateReferences?.find(({ id }) => {
        const source = candidates.find((candidate) => candidate.id === id);
        return source && (target?.id === id || groundedWorkSource(body.message, source.actionQuote, "action"));
      });
      return {
        ...(requested ? {
          growthEvidence: {
            ...plan,
            ...(reviewResubmission ? { reviewResubmission } : {}),
            fence: growthEvidenceFence(pool),
            ...(olderCandidates.length ? { olderCandidates } : {}),
            ...(contextGrantAt !== undefined ? { contextGrantAt } : {})
          }
        } : {}),
        comB: groundable ? groundedComBHypotheses(proposal.comB, body.message) : []
      };
    }
  };
}
