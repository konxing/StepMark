import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

test("habit-ability API is authenticated, owner-scoped, read-only and worker-independent", () => {
  const routePath = join(root, "src/app/api/v1/research/habit-ability/route.ts");
  assert.ok(existsSync(routePath));
  const route = readFileSync(routePath, "utf8");
  assert.ok(route.includes("export async function GET"));
  assert.ok(!route.includes("export async function POST"));
  assert.ok(!route.includes("export async function PUT"));
  assert.ok(!route.includes("export async function DELETE"));
  assert.ok(route.includes("principalFromRequest"));
  assert.ok(route.includes("readLatestHabitAbilityResearch"));
  assert.ok(route.includes("userId: principal.userId"));
  assert.ok(!route.includes("RustResearchAdapter"));
  assert.ok(!route.includes("runHabitAbilityResearch"));
  for (const forbidden of ["requestText", "responseText", "inputRevisionText"]) {
    assert.ok(!route.includes(forbidden), `route must not return or handle ${forbidden}`);
  }

  const reader = readFileSync(
    join(root, "src/server/research/habit-ability-research-read.ts"),
    "utf8"
  );
  assert.ok(reader.includes('status: "DONE"'));
  assert.ok(reader.includes("userId: input.userId"));
  assert.ok(reader.includes('HABIT_ABILITY_MODEL_CODE'));
  assert.ok(reader.includes('selected.value.stage !== "select"'));
  assert.ok(reader.includes('score.value.stage !== "score"'));
  assert.ok(reader.includes("evidenceRevisionHash: inputRevisionHash"));
});

test("one factual lagged research panel follows measurement evidence without another trigger", () => {
  const panelPath = join(root, "src/app/dashboard/habit-ability-research-panel.tsx");
  assert.ok(existsSync(panelPath), "B10 panel must exist");
  const panel = readFileSync(panelPath, "utf8");
  assert.ok(panel.includes("习惯与后续能力表现的研究关联"));
  assert.ok(panel.includes("不代表因果，也不改变正式能力等级"));
  assert.ok(panel.includes("/api/v1/research/habit-ability"));
  assert.equal((panel.match(/fetch\(/g) ?? []).length, 1);
  assert.ok(!panel.includes('method: "POST"'));
  assert.ok(!panel.includes("<button"));
  assert.ok(!panel.includes("<input"));
  assert.ok(!panel.includes("<select"));
  assert.ok(!panel.includes("stepmark-work-evidence-changed"));
  for (const metric of [
    "baselineRmse", "enhancedRmse", "improvement", "improvementInterval95",
    "pairedTargets", "pairedParticipants", "lagDays", "windowDays", "calibration", "trace"
  ]) assert.ok(panel.includes(metric), `panel must display actual ${metric}`);
  assert.ok(panel.includes("证据不足"));
  assert.ok(panel.includes("95% 区间跨过 0，改善方向不明确"));
  assert.ok(panel.includes("本次改善值为负：加入习惯信息后误差更高"));

  const dashboard = readFileSync(join(root, "src/app/dashboard/dashboard-client.tsx"), "utf8");
  assert.ok(dashboard.includes('import HabitAbilityResearchPanel from "./habit-ability-research-panel";'));
  // JSX callback props contain =>. Only the self-closing tag ends the panel.
  const measurement = dashboard.match(/<MeasurementEvidencePanel\b[\s\S]*?\/>/u);
  const habitAbility = dashboard.indexOf("<HabitAbilityResearchPanel />");
  assert.ok(measurement && habitAbility > measurement.index);
  assert.match(
    dashboard.slice(measurement.index + measurement[0].length, habitAbility).trim(),
    /^<details className="ability-research-detail">\s*<summary>研究关联与自主练习<\/summary>$/u,
    "Research must be the first panel in the disclosure immediately after measurement evidence"
  );
  assert.equal((dashboard.match(/<HabitAbilityResearchPanel \/>/g) ?? []).length, 1);
});
