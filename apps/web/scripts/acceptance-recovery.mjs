import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../src/server/evidence-trace";
import { CHabitFitAdapter } from "../src/server/native/c-habit-fit-adapter";
import { enqueueHabitFitCheck, processModelFitJobs } from "../src/server/model-fit-queue";

const databaseUrl = process.env.DATABASE_URL;
const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
if (!databaseUrl || !scratch) throw new Error("ISOLATED_POSTGRES_REQUIRED");
const sourceUrl = new URL(databaseUrl);
if (sourceUrl.hostname !== "127.0.0.1" || sourceUrl.username !== "stepmark") {
  throw new Error("ISOLATED_LOOPBACK_REQUIRED");
}
if (process.env.DIRECT_URL !== databaseUrl) throw new Error("ISOLATED_DIRECT_URL_MISMATCH");

const pgBin = process.env.PG_BIN ?? (process.platform === "win32" ? "C:\\Program Files\\PostgreSQL\\17\\bin" : "");
const executable = (name) => pgBin
  ? resolve(pgBin, process.platform === "win32" ? `${name}.exe` : name)
  : name;
const webRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(webRoot, "../..");
const outputArgument = process.argv.find((value) => value.startsWith("--output="));
const output = outputArgument
  ? resolve(process.cwd(), outputArgument.slice(9))
  : resolve(repositoryRoot, "docs/validation/v3.2/recovery.json");
const coreRoot = resolve(repositoryRoot, "packages/core");
const engineVersion = "stepmark-habit-fit-c17-v1";
const binaryPath = resolve(coreRoot, "native/bin", process.platform === "win32" ? `${engineVersion}.exe` : engineVersion);
const manifest = JSON.parse(readFileSync(`${binaryPath}.manifest.json`, "utf8"));
const recoveryName = `stepmark_recovery_${process.pid}`;
const recoveryUrl = `postgresql://stepmark@127.0.0.1:${sourceUrl.port}/${recoveryName}`;
const dumpPath = resolve(scratch, "source.pg_dump");
const client = (url) => new PrismaClient({
  adapter: new PrismaPg({ connectionString: url, max: 3, connectionTimeoutMillis: 3000 })
});
const source = client(databaseUrl);
let recovery;
let admin;
let recoveryAdmin;

function runTool(name, args) {
  const result = spawnSync(executable(name), args, {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${name}_FAILED:${result.error?.message ?? result.stderr?.slice(0, 500) ?? result.status}`);
  }
}

function comparable(rows) {
  return JSON.parse(JSON.stringify(rows));
}

async function tableSnapshot(db) {
  const tables = [
    ["construct", "code"], ["task", "id"], ["user", "id"], ["habit", "id"],
    ["habitReflection", "id"], ["modelVersion", "id"], ["personalModelParameter", "id"],
    ["modelValidationRun", "id"], ["modelFitProposal", "id"], ["modelFitJob", "id"],
    ["predictionRecord", "id"]
  ];
  const snapshot = {};
  for (const [table, order] of tables) {
    const rows = comparable(await db[table].findMany({ orderBy: { [order]: "asc" } }));
    snapshot[table] = {
      count: rows.length,
      sha256: sha256Text(canonicalJsonText(rows)),
      rows
    };
  }
  return snapshot;
}

async function migrationSnapshot(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    const rows = await client.query(
      'SELECT migration_name, checksum FROM "_prisma_migrations" ORDER BY migration_name'
    );
    return rows.rows;
  } finally {
    await client.end();
  }
}

async function seedNativeResult() {
  const user = await source.user.create({ data: {}, select: { id: true } });
  const habit = await source.habit.create({
    data: { userId: user.id, title: "recovery fixture", action: "preserve the real native result" },
    select: { id: true }
  });
  const start = Date.parse("2026-10-01T12:00:00Z");
  await source.habitReflection.createMany({
    data: Array.from({ length: 40 }, (_, index) => ({
      habitId: habit.id,
      initiationLevel: [4, 3, 1, 2, 3, 4][index % 6],
      observedAt: new Date(start + index * 86_400_000),
      createdAt: new Date(start + index * 86_400_000),
      timePrecision: "day",
      aiConsent: false
    }))
  });
  const receipt = await enqueueHabitFitCheck(source, {
    userId: user.id,
    habitId: habit.id,
    source: "new_evidence",
    scope: "recovery",
    dayKey: "2026-12-01"
  });
  assert.ok(receipt);
  const summary = await processModelFitJobs(source, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: {
      native: new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 }),
      control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 128 }
    }
  });
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 0);
  const job = await source.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(job.status, "DONE");
  assert.equal(job.requestHash, sha256Text(job.requestText));
  assert.equal(job.responseHash, sha256Text(job.responseText));
  assert.equal(job.evidenceRevisionHash, sha256Text(job.inputRevisionText));
  return { userId: user.id, habitId: habit.id, jobId: job.id, engineSha256: job.engineSha256 };
}

let report = {
  generatedAt: new Date().toISOString(),
  status: "FAILED",
  isolation: { hostname: sourceUrl.hostname, sourceDatabase: sourceUrl.pathname.slice(1), recoveryDatabase: recoveryName },
  source: null,
  recovery: null,
  error: null
};
try {
  report.fixture = await seedNativeResult();
  const before = await tableSnapshot(source);
  const sourceMigrations = await migrationSnapshot(databaseUrl);
  runTool("pg_dump", [
    "--format=custom", "--no-owner", "--no-privileges", "--file", dumpPath, databaseUrl
  ]);
  assert.ok(readFileSync(dumpPath).length > 0);

  admin = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${recoveryName}`);
  runTool("pg_restore", [
    "--exit-on-error", "--no-owner", "--no-privileges", "--dbname", recoveryUrl, dumpPath
  ]);
  recovery = client(recoveryUrl);
  const after = await tableSnapshot(recovery);
  const recoveryMigrations = await migrationSnapshot(recoveryUrl);
  assert.deepEqual(after, before);
  assert.deepEqual(recoveryMigrations, sourceMigrations);
  const restoredJob = await recovery.modelFitJob.findUniqueOrThrow({ where: { id: report.fixture.jobId } });
  assert.equal(restoredJob.requestHash, sha256Text(restoredJob.requestText));
  assert.equal(restoredJob.responseHash, sha256Text(restoredJob.responseText));
  assert.equal(restoredJob.evidenceRevisionHash, sha256Text(restoredJob.inputRevisionText));

  report.status = "PASS";
  report.source = {
    migrations: sourceMigrations.length,
    tables: Object.fromEntries(Object.entries(before).map(([key, value]) => [key, { count: value.count, sha256: value.sha256 }]))
  };
  report.recovery = {
    migrations: recoveryMigrations.length,
    tables: Object.fromEntries(Object.entries(after).map(([key, value]) => [key, { count: value.count, sha256: value.sha256 }]))
  };
} catch (error) {
  report.error = error instanceof Error ? error.message.slice(0, 500) : "RECOVERY_FAILED";
  process.exitCode = 1;
} finally {
  if (recovery) await recovery.$disconnect();
  if (recoveryAdmin) await recoveryAdmin.end();
  if (admin) await admin.end();
  await source.$disconnect();
  rmSync(dumpPath, { force: true });
  report.generatedAt = new Date().toISOString();
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ status: report.status, output, error: report.error }));
}
