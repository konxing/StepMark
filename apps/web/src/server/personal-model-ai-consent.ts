import type { PrismaClient } from "@/generated/prisma/client";

export const PERSONAL_MODEL_AI_CONSENT_VERSION = "v1";
export type PersonalModelAiConsent = {
  granted: boolean;
  version: string | null;
  grantedAt: Date | null;
  revokedAt: Date | null;
};

type ConsentClient = Pick<PrismaClient, "user">;

/**
 * Continuous consent is opt-in and revocable. A one-off consent on a manual fit
 * is not the same grant; only a later grant than the last revocation counts.
 */
export async function readPersonalModelAiConsent(
  db: ConsentClient,
  userId: string
): Promise<PersonalModelAiConsent> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      personalModelAiConsentAt: true,
      personalModelAiConsentVersion: true,
      personalModelAiConsentRevokedAt: true
    }
  });
  const grantedAt = user?.personalModelAiConsentAt ?? null;
  const revokedAt = user?.personalModelAiConsentRevokedAt ?? null;
  const granted = grantedAt !== null && (revokedAt === null || grantedAt > revokedAt);
  return {
    granted,
    version: user?.personalModelAiConsentVersion ?? null,
    grantedAt,
    revokedAt
  };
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
  await db.user.update({
    where: { id: userId },
    data: grant
      ? {
          personalModelAiConsentAt: new Date(),
          personalModelAiConsentRevokedAt: null,
          personalModelAiConsentVersion: PERSONAL_MODEL_AI_CONSENT_VERSION
        }
      : { personalModelAiConsentRevokedAt: new Date() }
  });
  return readPersonalModelAiConsent(db, userId);
}
