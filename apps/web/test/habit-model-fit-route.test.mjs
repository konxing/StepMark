import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

test("the fit button has a registered server endpoint with mutation guards", () => {
  const panel = readFileSync(join(root, "src/app/dashboard/habit-model-fit-panel.tsx"), "utf8");
  assert.ok(panel.includes("/api/v1/quant/habits/"), "panel must name the habit fit API");
  const routePath = join(root, "src/app/api/v1/quant/habits/[id]/fit/route.ts");
  assert.ok(existsSync(routePath), "the panel POST endpoint must exist");
  const route = readFileSync(routePath, "utf8");
  for (const guard of ["principalFromRequest", "requireSameOrigin", "enforceRateLimit"]) {
    assert.ok(route.includes(guard), `fit endpoint must use ${guard}`);
  }
  assert.ok(route.includes("export async function POST"), "fit endpoint must accept POST");

  // Guards must run before the fitting (and therefore AI) call is reached.
  const body = route.slice(route.indexOf("export async function POST"));
  const fitCall = body.indexOf("runHabitModelFit");
  assert.ok(fitCall > 0, "route must invoke the fit service");
  for (const guard of ["principalFromRequest", "requireSameOrigin", "enforceRateLimit"]) {
    assert.ok(body.indexOf(guard) < fitCall, `${guard} must run before runHabitModelFit`);
  }
});
