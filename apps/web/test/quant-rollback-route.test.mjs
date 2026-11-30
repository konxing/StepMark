import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const route = read("../src/app/api/v1/quant/models/[id]/rollback/route.ts");
const security = read("../src/server/security.ts");

test("model rollback requires owner re-authentication and a confirmed request", () => {
  assert.match(route, /principal\.kind !== "WEB"/);
  assert.match(route, /requireSameOrigin\(request\)/);
  assert.match(route, /confirmation: z\.literal\("ROLLBACK"\)/);
  assert.match(route, /verifyPassword\(body\.password/);
  assert.match(route, /enforceRateLimit\("quant-model-rollback"/);
  assert.match(route, /boundedJson\(request, input, 2048\)/);
  assert.match(security, /export .*verifyPassword/);
});

test("rollback only supersedes the owner's active parameters and audits a baseline restore", () => {
  assert.match(route, /userId: principal\.userId[\s\S]*?modelVersionId: candidate\.id/);
  assert.match(route, /status: "SUPERSEDED"/);
  assert.match(route, /reason: "manual_rollback_to_baseline"/);
  assert.match(route, /decision: "ROLLBACK"/);
  assert.match(route, /rollbackModelVersionId: baseline\.id/);
  assert.match(route, /invalidateSubjectSnapshots\(/);
  assert.match(route, /"Cache-Control": "private, no-store"/);
});
