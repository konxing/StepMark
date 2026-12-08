import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { calculateHabitProgress } from "@stepmark/core";
import { getDb } from "@/server/db";
import {
  readHabitOpportunityCounts,
  recentHabitSelfRatings
} from "@/server/habit-service";
import { readChatAutomaticity } from "@/server/chat-automaticity";
import { habitEstimateStageLabel, readHabitEstimateEvidence } from "@/server/habit-estimate-evidence";
import { buildHabitDynamics } from "@/server/habit-dynamics";
import { QUANT_MODELS } from "@/server/quant-models";
import { ApiError, errorResponse, principalFromRequest } from "@/server/security";
import { legacyHabitSourceIds, usableHabitSourceValue } from "@/server/habit-source-policy";
export const runtime = "nodejs";
/**
 * Owner scoping is mandatory. Direct and grounded conversation evidence are read separately,
 * with 12 distinct days retained; no LLM call
 * is made in a latency-sensitive GET. Repetition count alone has a low progress cap.
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const p = await principalFromRequest(request);
    const { id } = await ctx.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    const db = getDb();
    const habit = await db.habit.findFirst({
      where: { id, userId: p.userId, archivedAt: null },
      select: { id: true, reviewEnabled: true }
    });
    if (!habit) throw new ApiError(404, "NOT_FOUND");
    const nowMs = Date.now();
    const [counts, reflections, aiAnnotationCount, chatAutomaticity, events, legacyHabits, estimateEvidence] = await Promise.all([
      readHabitOpportunityCounts(db, [id]),
      // Fetch DIRECT user-rated evidence independently. A large number of
      // recent AI-only notes must never push historical self-ratings out of
      // the bounded evaluation window.
      db.habitReflection.findMany({
        ...recentHabitSelfRatings,
        where: { habitId: id, ...recentHabitSelfRatings.where }
      }),
      // This historical count includes eligible and ineligible interpretations;
      // the separately grounded source projection decides estimate inputs.
      db.habitReflection.count({
        where: { habitId: id, initiationLevel: null, aiStatus: "COMPLETED", aiLevel: { not: null } }
      }),
      readChatAutomaticity(db, id, nowMs),
      db.habitEvent.findMany({
        where: { habitId: id },
        orderBy: { occurredAt: "desc" },
        take: 500,
        select: {
          occurredAt: true,
          eligible: true,
          completed: true,
          outcomeState: true,
          contextTag: true
        }
      }),
      legacyHabitSourceIds(db, p.userId, [id]),
      readHabitEstimateEvidence(db, p.userId, [id], nowMs)
    ]);
    const { completed, eligible, lastCompletedAtMs, recentOpportunities } = counts.get(id)!;
    const progress = calculateHabitProgress({
      completedRepetitions: completed,
      completedOpportunities: completed,
      eligibleOpportunities: eligible,
      observations: estimateEvidence.get(id) ?? [],
      nowMs,
      lastCompletedAtMs,
      recentOpportunities,
      seed: habit.id,
      reviewEnabled: habit.reviewEnabled
    });
    const dynamics = buildHabitDynamics({
      nowMs,
      total: { eligible, completed },
      events,
      reflections: reflections.map((row) => ({
        createdAt: row.createdAt,
        occurredAt: row.event?.occurredAt ?? null,
        observedAt: row.observedAt,
        observedLocalDate: row.observedLocalDate,
        timePrecision: row.timePrecision,
        opportunityKey: row.event?.opportunityKey ?? null,
        initiationLevel: row.aiPromptVersion === "literal-self-report-v1" ? null : row.initiationLevel,
        executionLevel: row.executionLevel
      }))
    });
    const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1")!;
    const shadowModel = await db.modelVersion.findUnique({
      where: { code_version: { code: definition.code, version: definition.version } },
      select: { id: true, status: true }
    });
    const shadowSnapshot = shadowModel
      ? await db.quantStateSnapshot.findFirst({
          where: {
            userId: p.userId,
            subjectType: "habit",
            subjectId: id,
            modelVersionId: shadowModel.id,
            staleAt: null
          },
          orderBy: { calculatedAt: "desc" },
          select: { state: true, calculatedAt: true, evidenceThrough: true }
        })
      : null;
    const shadowState = shadowSnapshot?.state as Record<string, unknown> | undefined;
    return NextResponse.json(
      {
        habitId: id,
        reviewEnabled: habit.reviewEnabled,
        ...progress,
        stageLabel: habitEstimateStageLabel(progress),
        legacyProgress: progress,
        dynamics,
        activeModelVersion: "habit-evidence-baseline-v1",
        shadowState:
          shadowSnapshot && shadowModel && usableHabitSourceValue(shadowSnapshot.state, legacyHabits.has(id))
            ? {
                ...shadowState,
                // Earlier @2 snapshots were also calculated at the last evidence date.
                stateAtMs: shadowState?.stateAtMs ?? shadowSnapshot.evidenceThrough?.getTime() ?? null,
                modelVersion: `${definition.code}@${definition.version}`,
                modelStatus: shadowModel.status,
                calculatedAt: shadowSnapshot.calculatedAt
              }
            : null,
        chatAutomaticity,
        aiAnnotationCount,
        aiAnnotationCountScope: "historical_ai_interpretations"
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
