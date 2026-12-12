import assert from "node:assert/strict";
import test from "node:test";
import { formContextDesign, describeTaskCoverage } from "../src/ability-context-design.ts";
import type { AbilityWeeklyEvidenceDay } from "../src/ability-weekly-comparison.ts";

const cell = (form: number, context: string, localDate = "2026-12-12"): AbilityWeeklyEvidenceDay => ({
  localDate, taskForm: form ? "multi_source_analysis" : "short_answer",
  taskContext: context, evidenceTier: "inspectable_artifact", score: 50, tasks: 1
});

// Independent reference by elimination on the oriented design matrix.
// Columns for unobserved vertices are zero and do not change the rank.
function matrixRank(matrix: number[][]) {
  let r = 0;
  for (let j = 0; j < 6; j++) {
    const pivot = matrix.findIndex((row, i) => i >= r && row[j] !== 0);
    if (pivot < 0) continue;
    [matrix[r], matrix[pivot]] = [matrix[pivot]!, matrix[r]!];
    const base = matrix[r]!;
    for (let i = r + 1; i < matrix.length; i++) {
      const row = matrix[i]!;
      const factor = row[j]! / base[j]!;
      matrix[i] = row.map((x, k) => x - factor * base[k]!);
    }
    r++;
  }
  return r;
}

test("all 256 two-form, four-context designs agree with direct matrix elimination", () => {
  for (let mask = 0; mask < 256; mask++) {
    const rows = [];
    const matrix = [];
    for (let bit = 0; bit < 8; bit++) {
      if (!(mask & (1 << bit))) continue;
      const f = bit % 2, c = Math.floor(bit / 2);
      const line = Array<number>(6).fill(0);
      line[f] = 1;
      line[c + 2] = -1;
      matrix.push(line);
      rows.push(cell(f, String(c)));
    }
    const design = formContextDesign(rows);
    assert.equal(design.rank, matrixRank(matrix));
    assert.equal(design.edges, rows.length);
    assert.equal(design.cycles, rows.length - design.rank);
    assert.deepEqual(formContextDesign([...rows, ...rows].reverse()), design);
    const withUnknown = [...rows, cell(0, " unknown "), cell(1, "LEGACY")];
    assert.deepEqual(formContextDesign(withUnknown), design);
  }
});

test("independent sources, future reports and old reports cannot provide the missing edge", () => {
  const describe = (days: AbilityWeeklyEvidenceDay[]) => describeTaskCoverage("准确性", days, "2026-12-12");
  const pair = [cell(0, "writing"), cell(1, "analysis")];
  const bridge = cell(0, "analysis");
  assert.match(describe([...pair, { ...bridge, evidenceTier: "traceable_process" },
    cell(0, "analysis", "2026-11-28"), cell(0, "analysis", "2026-12-13")]), /难以分开/);
  assert.match(describe([...pair, bridge]), /缺少多源材料分析/);
  assert.match(describe([...pair, cell(1, "writing")]), /缺少短答题/);
  assert.match(describe([...pair, bridge, cell(1, "writing")]), /2 个情境.*确认任务是否练过/);
  assert.equal(describe([pair[0]!, { ...pair[1]!, evidenceTier: "traceable_process" }]), "");
  assert.equal(describe([pair[0]!, cell(1, "writing")]), "");
});
