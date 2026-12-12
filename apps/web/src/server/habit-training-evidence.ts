import { Prisma } from "@/generated/prisma/client";
import { abilityCatalog, abilityCodes, abilityGrowthRubricVersion, type AbilityGrowthPractice } from "@stepmark/core";
import { z } from "zod";
import { enqueueAbilityGrowthUpdates } from "./ability-growth-enqueue";
import { getDb } from "./db";
import { ApiError } from "./security";
import { canonicalJsonText } from "./evidence-trace";
import { workEvidenceAssessmentRevision } from "./work-evidence-assessment-revision";
import { naturalWorkEpisodeKey } from "./work-evidence-identity";

export const logicTrainingConstruct = "reasoning.logic";

export const habitAbilityLinkSchema = z.strictObject({
  abilityCode: z.enum(abilityCodes),
  subdimension: z.string().trim().min(1).max(80),
  referenceScope: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(200)
}).refine(({ abilityCode, subdimension, referenceScope }) => {
  const ability = abilityCatalog[abilityCode];
  return ability.subdimensions.some(({ code }) => code === subdimension) &&
    ability.referenceScopes.some(({ code }) => code === referenceScope);
});
export const habitAbilityLinksSchema = z.array(habitAbilityLinkSchema).max(2).refine((links) =>
  new Set(links.map(({ abilityCode, subdimension }) => `${abilityCode}:${subdimension}`)).size === links.length
);
type HabitAbilityLink = z.output<typeof habitAbilityLinkSchema>;
const associationContext = z.strictObject({
  formatVersion: z.literal(1),
  source: z.literal("user_selected"),
  plan: z.object({ minimumAction: z.string(), frequency: z.string(), feedback: z.string(), adjustment: z.string() }).optional(),
  targets: z.array(z.strictObject({
    subdimension: z.string(),
    referenceScope: z.string(),
    reason: z.string(),
    weight: z.number().positive().max(1)
  })).min(1).max(2)
});
const associationRef = z.strictObject({
  constructCode: z.string(),
  revision: z.int().nonnegative(),
  updatedAt: z.iso.datetime(),
  subdimension: z.string(),
  referenceScope: z.string(),
  assessmentProtocolId: z.string().optional()
});
// A scored practice shares the habit event's JSON column. Retain the original
// record and identity aliases without copying arbitrary model fields.
const eventHistory = z.object({
  sourceQuote: z.string().optional(),
  timingAmendmentQuote: z.string().optional(),
  opportunityAliases: z.array(z.string()).optional()
});
export function practiceEventHistory(value: unknown) {
  return eventHistory.safeParse(value).data ?? {};
}

const practiceContext = z.strictObject({
  ...eventHistory.shape,
  kind: z.literal("ability_practice"),
  formatVersion: z.literal(1),
  source: z.literal("chat_coded"),
  modelId: z.string(),
  promptVersion: z.string(),
  assessmentProtocolId: z.string().optional(),
  sourceRef: z.strictObject({ evidenceId: z.uuid(), revision: z.int().nonnegative() }),
  episodeKey: z.string().max(100),
  localDate: z.iso.date(),
  timeZone: z.string().max(80).optional(),
  timezoneOffsetMinutes: z.int().min(-840).max(840).optional(),
  availableAt: z.iso.datetime(),
  eventRevision: z.int().nonnegative(),
  difficulty: z.enum(["easy", "moderate", "hard"]),
  assistance: z.enum(["independent", "tool_assisted", "ai_assisted"]),
  quality: z.enum(["concrete", "feedback", "reviewed_revision"]),
  action: z.string().min(1).max(180),
  feedback: z.string().max(180).nullable(),
  revisionExcerpt: z.string().max(180).nullable(),
  taskFit: z.string().max(180).nullable(),
  targets: z.array(associationRef).min(1).max(2)
});

export type HabitPracticeContext = z.output<typeof practiceContext>;
export function readHabitPracticeContext(value: unknown): HabitPracticeContext | null {
  const parsed = practiceContext.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const associationSelect = { constructCode: true, revision: true, updatedAt: true, context: true } as const;
type HabitAssociationRow = Prisma.HabitAssociationGetPayload<{ select: typeof associationSelect }>;

export function abilityLinksFromAssociations(rows: readonly HabitAssociationRow[]) {
  return rows.flatMap((row) => {
    const abilityCode = abilityCodes.find((code) => abilityCatalog[code].constructCode === row.constructCode);
    const parsed = associationContext.safeParse(row.context);
    if (!abilityCode || !parsed.success) return [];
    return parsed.data.targets.flatMap((target) => {
      const valid = habitAbilityLinkSchema.safeParse({
        abilityCode, subdimension: target.subdimension, referenceScope: target.referenceScope, reason: target.reason
      });
      return valid.success ? [{ ...valid.data, plan: parsed.data.plan ?? null, weight: target.weight, revision: row.revision,
        constructCode: row.constructCode, updatedAt: row.updatedAt.toISOString() }] : [];
    });
  });
}

type AbilityLinkReader = Pick<Prisma.TransactionClient, "habitAssociation">;
export async function readHabitAbilityLinks(db: AbilityLinkReader, userId: string, habitId: string) {
  const rows = await db.habitAssociation.findMany({
    where: { habitId, habit: { userId } },
    select: associationSelect,
    orderBy: { constructCode: "asc" }
  });
  return abilityLinksFromAssociations(rows);
}

export async function readOwnerPracticeAbilityCodes(db: AbilityLinkReader, userId: string) {
  const rows = await db.habitAssociation.findMany({
    where: { habit: { userId }, context: { not: Prisma.DbNull } }, select: associationSelect
  });
  return [...new Set(abilityLinksFromAssociations(rows).map(({ abilityCode }) => abilityCode))];
}

export async function replaceHabitAbilityLinks(
  tx: Prisma.TransactionClient, userId: string, habitId: string, links: readonly HabitAbilityLink[]
) {
  const habit = await tx.habit.findFirst({ where: { id: habitId, userId, archivedAt: null }, select: { id: true } });
  if (!habit) throw new ApiError(404, "NOT_FOUND");
  const constructs = abilityCodes.map((code) => abilityCatalog[code].constructCode);
  const previous = await tx.habitAssociation.findMany({
    where: { habitId, constructCode: { in: constructs } }, select: associationSelect
  });
  const changedCodes: string[] = [];
  for (const abilityCode of abilityCodes) {
    const constructCode = abilityCatalog[abilityCode].constructCode;
    const existing = previous.find((row) => row.constructCode === constructCode);
    const targets = links.filter((link) => link.abilityCode === abilityCode)
      .map(({ subdimension, referenceScope, reason }) => ({ subdimension, referenceScope, reason, weight: 1 / links.length }))
      .sort((left, right) => left.subdimension.localeCompare(right.subdimension));
    if (!targets.length) {
      if (!existing) continue;
      await tx.habitAssociation.delete({ where: { habitId_constructCode: { habitId, constructCode } } });
      changedCodes.push(abilityCode);
      continue;
    }
    const context = { formatVersion: 1, source: "user_selected", targets };
    if (existing && canonicalJsonText(existing.context) === canonicalJsonText(context)) continue;
    const construct = await tx.construct.findUnique({ where: { code: constructCode }, select: { code: true } });
    if (!construct) throw new ApiError(409, "TRAINING_TARGET_UNAVAILABLE");
    const data = { hypothesis: targets.map(({ reason }) => reason).join("；"), evidenceLevel: "user_selected", context };
    await tx.habitAssociation.upsert({
      where: { habitId_constructCode: { habitId, constructCode } },
      create: { habitId, constructCode, ...data },
      update: { ...data, revision: { increment: 1 } }
    });
    changedCodes.push(abilityCode);
  }
  if (changedCodes.length) await enqueueAbilityGrowthUpdates(tx, { userId,
    abilityCodes: [...changedCodes, ...await readOwnerPracticeAbilityCodes(tx, userId)], source: "correction" });
  return readHabitAbilityLinks(tx, userId, habitId);
}

type PracticeReader = Pick<Prisma.TransactionClient, "habitEvent" | "workEvidence">;
export type AbilityPracticeSource = AbilityGrowthPractice & {
  id: string;
  revision: number;
  availableAtMs: number;
  sourceRef: HabitPracticeContext["sourceRef"];
  associationRevisions: HabitPracticeContext["targets"];
  action: string;
  feedback: string | null;
  habitTitle: string;
  timeZone?: string;
  timezoneOffsetMinutes?: number;
};

export async function readAbilityPracticeSources(db: PracticeReader, userId: string, habitId?: string): Promise<AbilityPracticeSource[]> {
  const rows = await db.habitEvent.findMany({
    where: { habit: { userId }, ...(habitId ? { habitId } : {}), eligible: true, completed: true,
      outcomeState: "DONE", context: { not: Prisma.DbNull } },
    select: { id: true, habitId: true, revision: true, opportunityKey: true, context: true,
      habit: { select: { title: true, associations: { select: associationSelect } } } },
    orderBy: [{ occurredAt: "desc" }, { id: "asc" }]
  });
  const parsed = rows.flatMap((row) => {
    const activity = readHabitPracticeContext(row.context);
    const matchesDate = activity && (row.opportunityKey === `daily:${activity.localDate}` || row.opportunityKey.startsWith(`session:${activity.localDate}:`));
    if (!activity || activity.eventRevision !== row.revision || !matchesDate) return [];
    return [{ ...row, activity }];
  });
  if (!parsed.length) return [];
  const sources = await db.workEvidence.findMany({
    where: { userId, id: { in: [...new Set(parsed.map(({ activity }) => activity.sourceRef.evidenceId))] },
      reviewStatus: { not: "rejected" } },
    select: { id: true, revision: true, assessmentRevision: true, observedOn: true, taskId: true }
  });
  const sourceById = new Map(sources.map((row) => [row.id, row]));
  return parsed.flatMap(({ activity, id, habitId: rowHabitId, revision, habit }) => {
    const source = sourceById.get(activity.sourceRef.evidenceId);
    if (!source || workEvidenceAssessmentRevision(source) !== activity.sourceRef.revision ||
        source.observedOn?.toISOString().slice(0, 10) !== activity.localDate) return [];
    const targets = abilityLinksFromAssociations(habit.associations).flatMap((link) => {
      const target = activity.targets.find((target) => target.constructCode === link.constructCode &&
        target.subdimension === link.subdimension && target.referenceScope === link.referenceScope &&
        target.revision === link.revision && target.updatedAt === link.updatedAt);
      if (!target) return [];
      const assessmentProtocolId = target.assessmentProtocolId ?? activity.assessmentProtocolId;
      return [{
        abilityCode: link.abilityCode, subdimension: link.subdimension, referenceScope: link.referenceScope,
        ...(assessmentProtocolId ? { assessmentProtocolId } : {}),
        weight: link.weight, rubricVersion: abilityGrowthRubricVersion, difficulty: activity.difficulty, assistance: activity.assistance
      }];
    });
    if (!targets.length) return [];
    return [{ id, revision, localDate: activity.localDate, episodeKey: naturalWorkEpisodeKey(source),
      habitId: rowHabitId, availableAtMs: Date.parse(activity.availableAt), dose: 1, quality: activity.quality,
      targets, sourceRef: activity.sourceRef, associationRevisions: activity.targets,
      action: activity.action, feedback: activity.feedback, habitTitle: habit.title,
      ...(activity.timeZone !== undefined ? { timeZone: activity.timeZone } : {}),
      ...(activity.timezoneOffsetMinutes !== undefined ? { timezoneOffsetMinutes: activity.timezoneOffsetMinutes } : {}) }];
  });
}

export async function refreshHabitAbilityPractice(
  tx: Prisma.TransactionClient, userId: string, habitId: string
) {
  const links = await readHabitAbilityLinks(tx, userId, habitId);
  if (links.length) {
    const abilityCodes = await readOwnerPracticeAbilityCodes(tx, userId);
    await enqueueAbilityGrowthUpdates(tx, { userId, abilityCodes, source: "correction" });
  }
}

/** Count completed opportunities from the later of the baseline and habit link, up to retest start. */
export async function readLogicTrainingCounts(
  habitIds: readonly string[],
  baselineAt: string | null,
  endAt: Date
): Promise<Map<string, number>> {
  if (!habitIds.length || !baselineAt) return new Map();
  const ids = Prisma.join(habitIds.map((id) => Prisma.sql`${id}::uuid`));
  const baseline = new Date(baselineAt);
  const rows = await getDb().$queryRaw<{ habitId: string; completed: number }[]>`
    SELECT association."habitId", COUNT(event.id)::int AS completed
    FROM "HabitAssociation" AS association
    LEFT JOIN "HabitEvent" AS event
      ON event."habitId" = association."habitId"
      AND event.eligible AND event.completed
      AND event."occurredAt" > GREATEST(association."updatedAt", ${baseline})
      AND event."occurredAt" < ${endAt}
    WHERE association."habitId" IN (${ids})
      AND association."constructCode" = ${logicTrainingConstruct}
      AND GREATEST(association."updatedAt", ${baseline}) < ${endAt}
    GROUP BY association."habitId"
  `;
  return new Map(rows.map(({ habitId, completed }) => [habitId, completed]));
}
