import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../src/generated/prisma/client";
import { sha256Text } from "../../src/server/evidence-trace";

const DAY = 86_400_000;

export async function seedDecisionHabit(db: PrismaClient, userId: string, habitTitle: string, start: number) {
  const habit = await db.habit.create({
    data: { userId, title: habitTitle, action: "记录启动与执行的自评" }, select: { id: true }
  });
  await db.habitReflection.createMany({
    data: Array.from({ length: 20 }, (_, index) => ({
      habitId: habit.id, initiationLevel: index % 5, executionLevel: 4 - index % 5, aiConsent: false,
      note: "private-synthetic-note", timePrecision: "day",
      observedAt: new Date(start + index * DAY + 60_000), createdAt: new Date(start + index * DAY + 120_000)
    }))
  });
  return habit.id;
}

export async function seedDecisionAbility(db: PrismaClient, userId: string, start: number) {
  const code = "decision-test-" + randomUUID().slice(0, 12);
  await db.construct.create({ data: { code, title: "独立任务夹具", version: "1", metadata: {} } });
  for (let index = 0; index < 3; index++) {
    const task = await db.task.create({
      data: {
        constructCode: code, version: String(index + 1), rubricVersion: "work-evidence-v2",
        skillCode: "logic", content: { fixture: index }
      },
      select: { id: true }
    });
    const occurred = new Date(start + index * DAY);
    await db.workEvidence.create({
      data: {
        userId, domain: "thinking", abilityCode: "thinking", stage: 2,
        actionQuote: "private-synthetic-evidence", outcomeQuote: "private-synthetic-outcome", digest: sha256Text(task.id),
        reportDay: occurred.toISOString().slice(0, 10), modelId: "phase3-test",
        rubric: "work-evidence-v2", taskId: task.id, observedOn: occurred, createdAt: occurred,
        subdimension: "logic", behaviorLevel: index + 1, independentContribution: true,
        assistanceLevel: "independent", taskDifficulty: "moderate",
        reviewStatus: "system_verified", timePrecision: "day", confidence: 1
      }
    });
  }
}
