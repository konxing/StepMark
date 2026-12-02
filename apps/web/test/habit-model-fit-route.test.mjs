import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

test("the fit endpoint enqueues work instead of fitting synchronously", () => {
  const panel = readFileSync(join(root, "src/app/dashboard/habit-model-fit-panel.tsx"), "utf8");
  assert.ok(panel.includes("/api/v1/quant/habits/"), "panel must name the habit fit API");
  const routePath = join(root, "src/app/api/v1/quant/habits/[id]/fit/route.ts");
  assert.ok(existsSync(routePath), "the panel POST endpoint must exist");
  const route = readFileSync(routePath, "utf8");
  for (const guard of ["principalFromRequest", "requireSameOrigin", "enforceRateLimit"]) {
    assert.ok(route.includes(guard), `fit endpoint must use ${guard}`);
  }
  assert.ok(route.includes("export async function POST"), "fit endpoint must accept POST");
  assert.ok(route.includes("export async function GET"), "status reads must be a GET endpoint");
  // HTTP must only enqueue: no inline fit, no AI call, no grid/bootstrap work.
  assert.ok(!route.includes("runHabitModelFit"), "route must not fit synchronously");
  assert.ok(!route.includes("proposeHabitModelAdaptation"), "route must not call the AI");
  assert.ok(route.includes("enqueueHabitFitCheck"), "route must enqueue a deferred job");
  assert.ok(route.includes("status: 202"), "route must answer 202 with a job reference");
  assert.ok(route.includes("status: true"), "status reads stay owner-scoped to one job");

  const body = route.slice(route.indexOf("export async function POST"));
  const enqueueCall = body.indexOf("enqueueHabitFitCheck");
  for (const guard of ["principalFromRequest", "requireSameOrigin", "enforceRateLimit"]) {
    assert.ok(body.indexOf(guard) < enqueueCall, `${guard} must run before enqueue`);
  }
});

test("fit and research reads stay separated and panels consume persisted job.result only", () => {
  const route = readFileSync(join(root, "src/app/api/v1/quant/habits/[id]/fit/route.ts"), "utf8");
  assert.match(route, /jobType: \{ in: \["habit_fit", "fit"\] \}/);
  assert.match(route, /researchJobs/);
  assert.match(route, /dual_habit_research/);
  assert.match(route, /prediction_fusion/);
  const growth = readFileSync(join(root, "src/app/dashboard/habit-growth-panel.tsx"), "utf8");
  const fit = readFileSync(join(root, "src/app/dashboard/habit-model-fit-panel.tsx"), "utf8");
  assert.match(growth, /researchJobs\?\.dual\?\.result/);
  assert.match(fit, /const fusionJob = researchJobs\?\.fusion;/);
  assert.match(fit, /fusionJob\?\.status === "DONE" \? fusionJob\.result : null/);
  for (const panel of [growth, fit]) {
    assert.doesNotMatch(panel, /RustResearchAdapter|runDualHabitResearch|runPredictionFusionResearch/);
  }
});
