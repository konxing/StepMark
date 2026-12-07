import type { Prisma, PrismaClient } from "@/generated/prisma/client";

export const PERSONAL_MODEL_AI_CONSENT_VERSION = "v1";
export type PersonalModelAiConsent = {
  granted: boolean;
  version: string | null;
  grantedAt: Date | null;
  revokedAt: Date | null;
};

type ConsentClient = Pick<PrismaClient, "user">;
export const personalModelAiConsentSelect = {
  personalModelAiConsentAt: true,
  personalModelAiConsentVersion: true,
  personalModelAiConsentRevokedAt: true
} satisfies Prisma.UserSelect;

export function projectPersonalModelAiConsent(
  user: Prisma.UserGetPayload<{ select: typeof personalModelAiConsentSelect }> | null
): PersonalModelAiConsent {
  const grantedAt = user?.personalModelAiConsentAt ?? null;
  const revokedAt = user?.personalModelAiConsentRevokedAt ?? null;
  return {
    granted: grantedAt !== null && (revokedAt === null || grantedAt > revokedAt),
    version: user?.personalModelAiConsentVersion ?? null,
    grantedAt,
    revokedAt
  };
}

/**
 * Continuous consent is opt-in and revocable. A one-off consent on a manual fit
 * is not the same grant; only a later grant than the last revocation counts.
 */
export async function readPersonalModelAiConsent(
  db: ConsentClient,
  userId: string
): Promise<PersonalModelAiConsent> {
  return projectPersonalModelAiConsent(await db.user.findUnique({
    where: { id: userId },
    select: personalModelAiConsentSelect
  }));
}

/** Execution-time decision: a live persistent grant or an explicit one-off request. */
export function resolveExecutionAiAllowed(
  scope: "persistent" | "one_shot" | null | undefined,
  consent: PersonalModelAiConsent | null
): boolean {
  return scope === "one_shot" || (scope === "persistent" && consent?.granted === true);
}

/** Grants or revokes the continuous AI grant. Revocation keeps the audit trail. */
export async function writePersonalModelAiConsent(
  db: ConsentClient,
  userId: string,
  grant: boolean
): Promise<PersonalModelAiConsent> {
  return projectPersonalModelAiConsent(await db.user.update({
    where: { id: userId },
    data: grant
      ? {
          personalModelAiConsentAt: new Date(),
          personalModelAiConsentRevokedAt: null,
          personalModelAiConsentVersion: PERSONAL_MODEL_AI_CONSENT_VERSION
        }
      : { personalModelAiConsentRevokedAt: new Date() },
    select: personalModelAiConsentSelect
  }));
}
