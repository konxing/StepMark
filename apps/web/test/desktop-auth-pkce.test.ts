import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { desktopAccessAllowed } from "../src/server/desktop-access";

import {
  DESKTOP_CODE_TTL_MS,
  desktopCodeHash,
  newDesktopCode,
  parseDesktopAuthorization,
  validateLoopbackRedirect,
  verifyDesktopCode
} from "../src/server/desktop-auth";

const previousSecret = process.env.RATE_LIMIT_SECRET;
test("workspace habit records expose only fixed read paths and preserve legacy scope", () => {
  const habit = "00000000-0000-4000-8000-000000000001";
  for (const path of ["/api/v1/observations", `/api/v1/habits/${habit}/reflections`]) {
    assert.equal(desktopAccessAllowed("workspace-v1", "GET", path), true);
    assert.equal(desktopAccessAllowed("read-only", "GET", path), false);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"])
      assert.equal(desktopAccessAllowed("workspace-v1", method, path), false);
  }
  for (const scope of ["workspace-v1", "read-only"] as const)
    for (const detail of ["progress", "training"])
      assert.equal(desktopAccessAllowed(scope, "GET", `/api/v1/habits/${habit}/${detail}`), true);
  for (const path of ["/api/v1/habits/invalid/reflections", `/api/v1/habits/${habit}/reflections/item`, "/api/v1/observations/one"])
    assert.equal(desktopAccessAllowed("workspace-v1", "GET", path), false);
});

test.before(() => {
  process.env.RATE_LIMIT_SECRET = "test-desktop-auth-secret-that-is-long-enough-0123456789";
});

function challengeFor(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

test("desktop redirects accept only the exact 127.0.0.1 callback origin", () => {
  assert.equal(
    validateLoopbackRedirect("http://127.0.0.1:34567/callback"),
    "http://127.0.0.1:34567/callback"
  );
  const rejected = [
    "https://127.0.0.1:34567/callback",
    "http://localhost:34567/callback",
    "http://127.0.0.1:80/callback",
    "http://127.0.0.1:70000/callback",
    "http://127.0.0.1:34567/callback/",
    "http://127.0.0.1:34567/callback?next=1",
    "http://127.0.0.1:34567/callback#x",
    "http://user:pass@127.0.0.1:34567/callback",
    "http://127.0.0.1:34567/Callback"
  ];
  for (const raw of rejected) {
    assert.throws(() => validateLoopbackRedirect(raw), /INVALID_DESKTOP_REDIRECT/);
  }
});

test("desktop authorization parsing rejects duplicated or malformed PKCE parameters", () => {
  const verifier = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    code_challenge: challengeFor(verifier),
    state: randomBytes(32).toString("base64url"),
    redirect_uri: "http://127.0.0.1:34567/callback"
  });
  assert.equal(parseDesktopAuthorization(params).redirectUri, "http://127.0.0.1:34567/callback");
  assert.throws(
    () =>
      parseDesktopAuthorization(new URLSearchParams([...params, ["state", params.get("state")]])),
    /INVALID_DESKTOP_AUTHORIZATION/
  );
  assert.throws(
    () =>
      parseDesktopAuthorization(
        new URLSearchParams({ ...Object.fromEntries(params), code_challenge: "short" })
      ),
    /INVALID_DESKTOP_AUTHORIZATION/
  );
});

test("a code binds the exact verifier, redirect and time window and detects tampering", () => {
  const verifier = randomBytes(32).toString("base64url");
  const redirect = "http://127.0.0.1:34567/callback";
  const { code, nonce } = newDesktopCode(challengeFor(verifier), redirect, 1_000);
  assert.equal(verifyDesktopCode(code, verifier, redirect, 1_000 + DESKTOP_CODE_TTL_MS - 1), nonce);
  assert.throws(() => verifyDesktopCode(code, verifier, redirect, 1_000 + DESKTOP_CODE_TTL_MS));
  assert.throws(() => verifyDesktopCode(code, verifier, redirect, 999));
  assert.throws(() =>
    verifyDesktopCode(code, randomBytes(32).toString("base64url"), redirect, 1_001)
  );
  assert.throws(() => verifyDesktopCode(code, verifier, "http://127.0.0.1:34568/callback", 1_001));
  const [payload, signature] = code.split(".");
  assert.throws(() => verifyDesktopCode(`${payload}x.${signature}`, verifier, redirect, 1_001));
  // Change a full data character, never replace it with itself.
  const changedSignature = (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
  assert.throws(() => verifyDesktopCode(`${payload}.${changedSignature}`, verifier, redirect, 1_001));
  assert.throws(() => verifyDesktopCode("x".repeat(3000), verifier, redirect, 1_001));
});

test("the session hash cannot be impersonated by knowing the visible nonce", () => {
  const nonce = randomBytes(32).toString("base64url");
  const stored = desktopCodeHash(nonce);
  assert.notEqual(stored, createHash("sha256").update(nonce).digest("hex"));
  assert.notEqual(
    stored,
    createHash("sha256").update("desktop-code-session-v1:").update(nonce).digest("hex"),
    "an unkeyed prefix hash would let the nonce act as a session token"
  );
  assert.equal(stored, desktopCodeHash(nonce));
});

test.after(() => {
  if (previousSecret === undefined) delete process.env.RATE_LIMIT_SECRET;
  else process.env.RATE_LIMIT_SECRET = previousSecret;
});
