import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { buildAbilityEvidenceStates, readAbilityEvidenceStates } from "../src/server/ability-evidence";
import { prepareAssistantGrowth } from "../src/server/assistant-growth-application";
import { assistantRequestSchema } from "../src/server/assistant-request";
import { readGrowthEvidencePool } from "../src/server/work-evidence-candidates";
import { WORK_EVIDENCE_RUBRIC } from "../src/server/work-evidence";

const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
const connectionString = process.env.DATABASE_URL;
const url = connectionString === process.env.DIRECT_URL ? URL.parse(connectionString ?? "") : null;
assert.ok(scratch && basename(scratch).startsWith("stepmark-v32-pg-") && connectionString && url?.protocol === "postgresql:" &&
  url.hostname === "127.0.0.1" && url.port && url.pathname === "/postgres", "requires the isolated PostgreSQL wrapper");
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 3 }), log: [{ emit: "event", level: "query" }] });
let statements = 0;
db.$on("query", () => statements++);
const values = (items: number[]) => [...items].sort((a, b) => a - b);
const p = (items: number[], quantile: number) => values(items)[Math.ceil(items.length * quantile) - 1];
const sampleCount = 24;

async function compareFixture(run: () => Promise<unknown>) {
  const beforeStatements = statements;
  const before = performance.now();
  const result = await run();
  return { result, ms: performance.now() - before, statements: statements - beforeStatements };
}

async function measure(baseline: () => Promise<unknown>, current: () => Promise<unknown>) {
  await baseline();
  await current();
  const modes = [baseline, current];
  const samples: Awaited<ReturnType<typeof compareFixture>>[][] = [[], []];
  const memoryBefore = process.memoryUsage();
  for (let i = 0; i < sampleCount; i++) {
    for (const index of i % 2 === 0 ? [0, 1] : [1, 0]) {
      samples[index]!.push(await compareFixture(modes[index]!));
    }
  }
  const [older, updated] = samples.map((items) => ({
    p50Ms: p(items.map(({ ms }) => ms), .5), p95Ms: p(items.map(({ ms }) => ms), .95),
    statements: [...new Set(items.map(({ statements }) => statements))].sort(),
    finalResult: items.at(-1)!.result
  }));
  return { baseline: older, current: updated, memoryBefore, memoryAfter: process.memoryUsage() };
}

async function main() {
  const [where] = await db.$queryRaw<{ directory: string }[]>`SELECT current_setting('data_directory') AS directory`;
  assert.equal(realpathSync(where!.directory), realpathSync(join(scratch!, "data")));
  const { id: userId } = await db.user.create({ data: {}, select: { id: true } });
  const reportDay = "2026-12-04";
  const actionQuote = "我复核了离心泵运转记录并定位到异响";
  const modelId = "isolated-benchmark";
  const common = { userId, stage: 1, domain: "observation", reportDay, modelId };
  const observedOn = new Date("2024-01-01");
  try {
    const old = await db.workEvidence.create({ data: { ...common, actionQuote, observedOn, rubric: WORK_EVIDENCE_RUBRIC,
      digest: randomUUID(), createdAt: observedOn } });
    await db.workEvidence.create({ data: { ...common, actionQuote: "独立任务表现",
      observedOn, createdAt: observedOn, digest: randomUUID(), rubric: "synthetic-independent-v1",
      abilityCode: "observation", taskId: "isolated-task", taskDifficulty: "moderate", subdimension: "verification",
      assistanceLevel: "independent", independentContribution: true, reviewStatus: "system_verified", behaviorLevel: 2 } });
    await db.workEvidence.createMany({ data: Array.from({ length: 1040 }, (_, index) => ({
      ...common, createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index)), digest: randomUUID(),
      actionQuote: `我汇总了第 ${index} 批合成物资的清单`, rubric: WORK_EVIDENCE_RUBRIC
    })) });
    const body = assistantRequestSchema.parse({ requestId: randomUUID(), localDate: reportDay, consentUserId: userId,
      message: `请补充2024-01-01的记录。${actionQuote}。`, consentToAI: true, recordGrowthEvidence: true,
      growthEvidenceScope: "history-v1", timeZone: "Asia/Shanghai" });
    const counts = (await measure(async () => ({ oldRecordInPool: (await readGrowthEvidencePool(db, userId)).some(({ id }) => id === old.id) }),
      async () => {
        const { prompt } = await prepareAssistantGrowth(db, userId, body);
        const candidates = prompt?.candidates ?? [];
        return { foundOldRecord: candidates.some(({ id }) => id === old.id), candidates: candidates.length,
          promptBytes: Buffer.byteLength(JSON.stringify(candidates), "utf8") };
      }));
    const now = Date.parse(reportDay + "T12:00:00Z");
    const abilityCount = (rows: ReturnType<typeof buildAbilityEvidenceStates>) =>
      rows.find((row) => row.abilityCode === "observation")!.evidenceCount;
    const ability = await measure(async () => abilityCount(buildAbilityEvidenceStates(await db.workEvidence.findMany({
      where: { userId, reviewStatus: { not: "rejected" } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 500
    }), now)), async () => abilityCount(await readAbilityEvidenceStates(db, userId, now)));
    const baseResult = counts.baseline?.finalResult as { oldRecordInPool: boolean };
    const afterResult = counts.current?.finalResult as { foundOldRecord: boolean; candidates: number; promptBytes: number };
    assert.equal(baseResult.oldRecordInPool, false);
    assert.equal(afterResult.foundOldRecord, true);
    assert.ok(afterResult.candidates <= 12 && afterResult.promptBytes <= 8192);
    assert.equal(ability.baseline?.finalResult, 0);
    assert.equal(ability.current?.finalResult, 1);
    console.log(JSON.stringify({ sampleCount, localRows: 1042, apiCalls: 0,
      historical: counts, measurement: ability,
      notes: "Recent baseline timed at DB only; current includes date search, transaction guard and prompt projection. Rank-only timing measured separately."
    }, null, 2));
  } finally {
    await db.user.delete({ where: { id: userId } });
  }
}

void main().finally(() => db.$disconnect());
