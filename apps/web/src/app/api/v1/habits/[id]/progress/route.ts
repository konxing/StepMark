import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { calculateHabitProgress } from "@stepmark/core";
import { getDb } from "@/server/db";
import {
  habitSelfRatingEvidence,
  readHabitOpportunityCounts,
  recentHabitSelfRatings
} from "@/server/habit-service";
import { readChatAutomaticity } from "@/server/chat-automaticity";
import { buildHabitDynamics } from "@/server/habit-dynamics";
import { QUANT_MODELS } from "@/server/quant-models";
import { ApiError, errorResponse, principalFromRequest } from "@/server/security";
import { legacyHabitSourceIds, usableHabitSourceValue } from "@/server/habit-source-policy";
export const runtime = "nodejs";
/**
 * Owner scoping is mandatory. 120 recent direct ratings evaluated, 12 distinct days retained; no LLM call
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
    const [counts, reflections, aiAnnotationCount, chatAutomaticity, events, legacyHabits] = await Promise.all([
      readHabitOpportunityCounts(db, [id]),
      // Fetch DIRECT user-rated evidence independently. A large number of
      // recent AI-only notes must never push historical self-ratings out of
      // the bounded evaluation window.
      db.habitReflection.findMany({
        ...recentHabitSelfRatings,
        where: { habitId: id, ...recentHabitSelfRatings.where }
      }),
      // AI annotations are descriptive counts only, not rating inputs.
      db.habitReflection.count({
        where: { habitId: id, initiationLevel: null, aiStatus: "COMPLETED", aiLevel: { not: null } }
      }),
      readChatAutomaticity(db, id, Date.now()),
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
      legacyHabitSourceIds(db, p.userId, [id])
    ]);
    const { completed, eligible, lastCompletedAtMs, recentOpportunities } = counts.get(id)!;
    const progress = calculateHabitProgress({
      completedRepetitions: completed,
      completedOpportunities: completed,
      eligibleOpportunities: eligible,
      observations: habitSelfRatingEvidence(reflections),
      nowMs: Date.now(),
      lastCompletedAtMs,
      recentOpportunities,
      seed: habit.id,
      reviewEnabled: habit.reviewEnabled
    });
    const dynamics = buildHabitDynamics({
      nowMs: Date.now(),
      total: { eligible, completed },
      events,
      reflections: reflections.map((row) => ({
        createdAt: row.createdAt,
        occurredAt: row.event?.occurredAt ?? null,
        observedAt: row.observedAt,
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
        aiAnnotationCountScope: "historical_unconfirmed_ai_only"
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
