import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function metricEntries(value, prefix = "") {
  if (typeof value === "number" && Number.isFinite(value)) return [[prefix, value]];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    metricEntries(child, prefix ? `${prefix}.${key}` : key)
  );
}

export function buildComparison(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("comparison rows are required");
  for (const row of rows) {
    if (!row.id || !["completed", "not_run", "failed"].includes(row.status)) {
      throw new Error("invalid comparison row");
    }
    if (row.decision === "ADOPT" && (!row.metrics || !row.metrics.holdout)) {
      throw new Error("ADOPT decision requires holdout metrics");
    }
  }
  const summary = {
    total: rows.length,
    completed: rows.filter((row) => row.status === "completed").length,
    notRun: rows.filter((row) => row.status === "not_run").length,
    failed: rows.filter((row) => row.status === "failed").length,
    synthetic: rows.filter((row) => row.synthetic === true).length
  };
  const lines = [
    "# StepMark 新旧模型对照报告",
    "",
    "本报告只汇总本地实际生成的 benchmark 证据；合成实验不等于真实用户验证。",
    "",
    "| 模型/实验 | 数据类型 | 状态 | 基线 | 决策 | 说明 |",
    "| --- | --- | --- | --- | --- | --- |"
  ];
  for (const row of rows) {
    const notes = [row.note, ...(row.limitations ?? []), row.reason].filter(Boolean).join("；");
    lines.push(
      `| ${row.id} | ${row.synthetic ? "synthetic" : "real/public"} | ${row.status} | ${row.baseline ?? "-"} | ${row.decision ?? "-"} | ${notes.replaceAll("|", "/")} |`
    );
  }
  const metricRows = rows.flatMap((row) =>
    metricEntries(row.metrics).map(
      ([metric, value]) => `| ${row.id} | ${metric} | ${value.toFixed(6)} |`
    )
  );
  if (metricRows.length > 0) {
    lines.push(
      "",
      "## 实际指标",
      "",
      "越低越好的指标仅在相同留出目标和相同评分规则下比较；Kappa 等其他指标需单独解释。",
      "",
      "| 实验 | 指标 | 值 |",
      "| --- | --- | ---: |",
      ...metricRows
    );
  }
  lines.push(
    "",
    "## 汇总",
    "",
    `- 已完成：${summary.completed}`,
    `- 未运行：${summary.notRun}`,
    `- 失败：${summary.failed}`,
    `- 合成实验：${summary.synthetic}`,
    ""
  );
  return { summary, markdown: lines.join("\n"), rows };
}

function load(directory, name) {
  const path = join(directory, name);
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  return { data: JSON.parse(bytes.toString("utf8")), sha256: hash(bytes) };
}

function writeGuarded(path, content, force) {
  if (existsSync(path) && !force) {
    const existing = readFileSync(path).toString("utf8");
    if (existing !== content) {
      throw new Error(
        "REPORT_OVERWRITE_BLOCKED: existing report differs; pass --force only after reviewing the evidence"
      );
    }
  }
  writeFileSync(path, content);
}

function main() {
  const directory = process.argv[2] ?? "docs/validation/evidence";
  const outputDirectory = process.argv[3] ?? "docs/validation";
  const force = process.argv.includes("--force");
  const rows = [];
  const grm = load(directory, "grm-recovery.json");
  if (grm) {
    rows.push({
      id: "GRM parameter recovery",
      synthetic: grm.data.synthetic,
      status: "completed",
      baseline: "true simulated item parameters",
      note: `${grm.data.fitPersonCount} participants fitted; ${grm.data.holdoutPersonCount} unseen participants evaluated`,
      metrics: { ...grm.data.recovery, holdout: grm.data.holdout },
      decision: "research_only",
      sourceSha256: grm.sha256,
      limitations: grm.data.limitations
    });
  }
  const stateSpace = load(directory, "state-space-benchmark.json");
  if (stateSpace) {
    rows.push({
      id: "Ordinal state-space forecast",
      synthetic: stateSpace.data.synthetic,
      status: "completed",
      baseline: "last / median / EWMA",
      note: `${stateSpace.data.calibrationPersonCount} participants selected q; ${stateSpace.data.evaluationPersonCount} unseen participants evaluated with forward-in-time holdout`,
      metrics: stateSpace.data.metrics,
      decision: "research_only",
      sourceSha256: stateSpace.sha256,
      limitations: stateSpace.data.limitations
    });
  }
  const halfLife = load(directory, "half-life-evaluation.json");
  rows.push(
    halfLife
      ? {
          id: "Half-life forgetting",
          synthetic: halfLife.data.synthetic,
          status: "completed",
          baseline: "power-law / constant",
          metrics: halfLife.data.comparison,
          decision: "research_only",
          sourceSha256: halfLife.sha256,
          limitations: halfLife.data.limitations
        }
      : {
          id: "Half-life forgetting",
          synthetic: false,
          status: "not_run",
          reason: "no licensed individual retrieval dataset supplied"
        }
  );
  const lag = load(directory, "habit-ability-lag.json");
  rows.push(
    lag
      ? {
          id: "Habit-ability lag association",
          synthetic: lag.data.synthetic,
          status: "completed",
          baseline: "within-user correlation",
          metrics: lag.data.result,
          decision: "research_only",
          sourceSha256: lag.sha256,
          limitations: lag.data.limitations
        }
      : {
          id: "Habit-ability lag association",
          synthetic: false,
          status: "not_run",
          reason: "no licensed paired longitudinal habit-ability dataset supplied"
        }
  );
  const comparison = buildComparison(rows);
  mkdirSync(outputDirectory, { recursive: true });
  writeGuarded(join(outputDirectory, "MODEL_COMPARISON_2026-11-29.md"), comparison.markdown, force);
  writeGuarded(
    join(outputDirectory, "model-comparison-2026-11-29.json"),
    JSON.stringify(comparison, null, 2) + "\n",
    force
  );
  console.log(
    JSON.stringify(
      {
        ok: true,
        summary: comparison.summary,
        files: readdirSync(outputDirectory).filter(
          (name) =>
            name.includes("model-comparison-2026-11-29") ||
            name === "MODEL_COMPARISON_2026-11-29.md"
        )
      },
      null,
      2
    )
  );
}

if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1].replaceAll("\\", "/")}`).href
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "comparison build failed");
    process.exitCode = 1;
  }
}
