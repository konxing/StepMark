import type { Prisma } from "@/generated/prisma/client";

export type AssistantResearchAuthorization = Readonly<{
  authorizedAtMs: number;
  goalRevisions: readonly { id: string; revision: number }[];
  persistentGrantAtMs?: number;
}>;

export function assistantResearchOwnerWhere(input: AssistantResearchAuthorization): Prisma.UserWhereInput {
  return {
    deletedAt: null,
    ...(input.persistentGrantAtMs === undefined ? {} : {
      personalModelAiConsentAt: new Date(input.persistentGrantAtMs),
      personalModelAiConsentRevokedAt: null
    }),
    OR: [
      { personalModelAiConsentRevokedAt: null },
      { personalModelAiConsentRevokedAt: { lt: new Date(input.authorizedAtMs) } }
    ],
    AND: [
      // A subsequent grant clears the legacy revoked timestamp. It must not
      // revive a proposal from before that authorization change.
      { OR: [
        { personalModelAiConsentAt: null },
        { personalModelAiConsentAt: { lt: new Date(input.authorizedAtMs) } }
      ] },
      ...input.goalRevisions.map(({ id, revision }): Prisma.UserWhereInput => ({
        goals: { some: { id, revision, status: { in: ["ACTIVE", "PENDING"] } } }
      }))
    ]
  };
}

export async function isAssistantResearchAuthorized(
  db: Pick<Prisma.TransactionClient, "user">,
  userId: string,
  authorization: AssistantResearchAuthorization
): Promise<boolean> {
  return !!await db.user.findFirst({
    where: { id: userId, ...assistantResearchOwnerWhere(authorization) },
    select: { id: true }
  });
}
