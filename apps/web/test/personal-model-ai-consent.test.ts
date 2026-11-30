import test from "node:test";
import assert from "node:assert/strict";
import {
  PERSONAL_MODEL_AI_CONSENT_VERSION,
  resolveExecutionAiAllowed,
  readPersonalModelAiConsent,
  writePersonalModelAiConsent
} from "../src/server/personal-model-ai-consent";

function fakeUser(initial = {}) {
  let row = {
    personalModelAiConsentAt: null as Date | null,
    personalModelAiConsentVersion: null as string | null,
    personalModelAiConsentRevokedAt: null as Date | null,
    ...initial
  };
  const db = {
    user: {
      findUnique: async () => ({ ...row }),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        row = { ...row, ...data } as typeof row;
        return { id: "user-1" };
      }
    }
  };
  return { db, row: () => row };
}

test("only a grant later than the last revocation counts as continuous consent", async () => {
  const past = new Date("2026-01-01T00:00:00Z");
  const later = new Date("2026-02-01T00:00:00Z");

  assert.equal(
    (
      await readPersonalModelAiConsent(
        fakeUser({ personalModelAiConsentAt: past }).db as never,
        "u"
      )
    ).granted,
    true
  );
  const revoked = await readPersonalModelAiConsent(
    fakeUser({ personalModelAiConsentAt: past, personalModelAiConsentRevokedAt: later })
      .db as never,
    "u"
  );
  assert.equal(revoked.granted, false);
  assert.equal(revoked.grantedAt?.toISOString(), past.toISOString());
  assert.equal(revoked.revokedAt?.toISOString(), later.toISOString());

  const equal = await readPersonalModelAiConsent(
    fakeUser({ personalModelAiConsentAt: later, personalModelAiConsentRevokedAt: later })
      .db as never,
    "u"
  );
  assert.equal(equal.granted, false, "a tie is not a fresh grant");

  const regrant = await readPersonalModelAiConsent(
    fakeUser({ personalModelAiConsentAt: later, personalModelAiConsentRevokedAt: past })
      .db as never,
    "u"
  );
  assert.equal(regrant.granted, true);
});

test("a missing or one-off record never implies continuous consent", async () => {
  const missing = await readPersonalModelAiConsent(
    { user: { findUnique: async () => null } } as never,
    "u"
  );
  assert.deepEqual(missing, { granted: false, version: null, grantedAt: null, revokedAt: null });

  const oneOff = await readPersonalModelAiConsent(
    fakeUser({ personalModelAiConsentAt: null, personalModelAiConsentRevokedAt: null }).db as never,
    "u"
  );
  assert.equal(oneOff.granted, false);
});

test("revocation keeps the audit trail and a new grant clears the revoked marker", async () => {
  const { db, row } = fakeUser();
  const granted = await writePersonalModelAiConsent(db as never, "u", true);
  assert.equal(granted.granted, true);
  assert.equal(granted.version, PERSONAL_MODEL_AI_CONSENT_VERSION);
  assert.equal(row().personalModelAiConsentRevokedAt, null);
  assert.ok(row().personalModelAiConsentAt instanceof Date);

  const revoked = await writePersonalModelAiConsent(db as never, "u", false);
  assert.equal(revoked.granted, false);
  assert.ok(row().personalModelAiConsentRevokedAt instanceof Date);
  assert.ok(row().personalModelAiConsentAt instanceof Date, "grant history is retained");

  const regranted = await writePersonalModelAiConsent(db as never, "u", true);
  assert.equal(regranted.granted, true);
  assert.equal(row().personalModelAiConsentRevokedAt, null);
});

test("execution allows AI only for a live persistent grant or a one-off request", () => {
  const granted = {
    granted: true,
    version: "v1",
    grantedAt: new Date("2026-01-01T00:00:00Z"),
    revokedAt: null
  };
  const revoked = { ...granted, granted: false, revokedAt: new Date("2026-02-01T00:00:00Z") };
  assert.equal(resolveExecutionAiAllowed("persistent", granted), true);
  assert.equal(
    resolveExecutionAiAllowed("persistent", revoked),
    false,
    "revocation wins at run time"
  );
  assert.equal(resolveExecutionAiAllowed("persistent", null), false);
  assert.equal(resolveExecutionAiAllowed("one_shot", revoked), true);
  assert.equal(resolveExecutionAiAllowed(null, granted), false);
});
