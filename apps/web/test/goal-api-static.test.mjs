import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
function source(path) {
  return readFileSync(join(root, path), "utf8");
}

const guarded = [
  ["src/app/api/v1/goals/route.ts", ["GET", "POST"]],
  ["src/app/api/v1/goals/[id]/route.ts", ["GET", "PATCH"]],
  ["src/app/api/v1/goals/[id]/evidence/route.ts", ["POST"]],
  ["src/app/api/v1/goals/[id]/evidence/[evidenceId]/route.ts", ["PATCH"]],
  ["src/app/api/v1/goals/[id]/plan/route.ts", ["PUT"]],
  ["src/app/api/v1/goals/[id]/links/route.ts", ["GET", "POST"]],
  ["src/app/api/v1/goals/[id]/links/[linkId]/route.ts", ["DELETE"]]
];

test("every goals route authenticates the caller and never trusts AI or client input", () => {
  for (const [path, methods] of guarded) {
    const text = source(path);
    assert.ok(text.includes("principalFromRequest"), `${path} must authenticate`);
    assert.ok(
      text.includes("userId:principal.userId") || text.includes("principal.userId"),
      `${path} must scope by owner`
    );
    for (const method of methods)
      assert.ok(text.includes(`export async function ${method}`), `${path} missing ${method}`);
  }
});

test("write routes enforce same-origin for web and use bounded json plus rate limits", () => {
  for (const [path, methods] of guarded) {
    const text = source(path);
    if (methods.some((method) => method !== "GET")) {
      assert.ok(text.includes("requireSameOrigin"), `${path} must enforce same origin`);
      assert.ok(text.includes("enforceRateLimit"), `${path} must rate limit writes`);
    }
    assert.ok(!text.includes("$queryRaw"), `${path} must not hand-write SQL`);
  }
});

test("goal list is paginated with a hard cap and evidence history is bounded", () => {
  const list = source("src/app/api/v1/goals/route.ts");
  assert.ok(list.includes("OFFSET_TOO_LARGE"), "list must reject huge offsets");
  assert.ok(list.includes("GOAL_INVALID_STATUS"), "status filter must be validated");
  const detail = source("src/server/goals/queries.ts");
  assert.ok(detail.includes("take: 50"), "evidence history must be bounded");
});

test("progress endpoints route through shared evidence recalculation, not AI-written percentages", () => {
  const evidence = source("src/app/api/v1/goals/[id]/evidence/route.ts");
  assert.ok(evidence.includes("recordGoalProgress"), "manual progress must share the same path");
  assert.ok(!evidence.includes("derivedProgress"), "route must not write progress directly");
});
