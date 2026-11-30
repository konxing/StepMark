import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release, arch, totalmem } from "node:os";
import { dirname, resolve } from "node:path";
import { fitHabitStateGrid } from "../src/habit-state-space.ts";

const DAY = 86_400_000;
const levels = [1, 3, 2, 4, 2, 3, 4, 1];
const transitions = ["reinforcement", "decline", "recovery", "none", "reinforcement", "none"];
const prior = {
  alpha: 0.1,
  beta: 0.08,
  rho: 0.12,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5]
};
const output = resolve(
  process.cwd(),
  process.argv.find((v) => v.startsWith("--output="))?.slice(9) ??
    "docs/validation/evidence/habit-fit-resource.json"
);
const observations = Array.from({ length: 500 }, (_, index) => ({
  atMs: index * DAY,
  level: levels[index % levels.length],
  transition: transitions[index % transitions.length]
}));

const cpuBefore = process.resourceUsage();
const samples = [];
for (const fineGrid of [false, true]) {
  for (let iteration = 0; iteration < 3; iteration++) {
    const started = process.hrtime.bigint();
    fitHabitStateGrid(observations, prior, prior, { fineGrid });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const memory = process.memoryUsage();
    samples.push({
      grid: fineGrid ? "fine" : "coarse",
      iteration,
      elapsedMs: Math.round(elapsedMs),
      rssMb: Math.round(memory.rss / 1048576),
      heapUsedMb: Math.round(memory.heapUsed / 1048576),
      externalMb: Math.round(memory.external / 1048576)
    });
  }
}
const cpuAfter = process.resourceUsage();
const peak = samples.reduce((best, row) => (row.rssMb > best.rssMb ? row : best), samples[0]);
const first = samples[0];
const last = samples.at(-1);
const report = {
  synthetic: true,
  note: "In-process resource measurement for the pure fitter only. Worker service start/stop and RSS caps are not verified; a long fit blocks its own event loop and must stay in a separate process.",
  generatedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? null,
    totalMemMb: Math.round(totalmem() / 1048576),
    maxRssFromResourceUsageMb: Math.round(process.resourceUsage().maxRSS / 1024)
  },
  workload: { observations: observations.length, repeatsPerGrid: 3 },
  samples,
  summary: {
    peakRssMb: peak.rssMb,
    rssGrowthMbFirstToLast: last.rssMb - first.rssMb,
    heapGrowthMbFirstToLast: last.heapUsedMb - first.heapUsedMb,
    maxInProcessBlockingMs: Math.max(...samples.map((row) => row.elapsedMs)),
    cpuUserSeconds: Number(((cpuAfter.userCPUTime - cpuBefore.userCPUTime) / 1e6).toFixed(2)),
    cpuSystemSeconds: Number(((cpuAfter.systemCPUTime - cpuBefore.systemCPUTime) / 1e6).toFixed(2))
  }
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report.summary, null, 2));
