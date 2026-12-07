import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";

const webRoot = resolve(import.meta.dirname, "..");
const schemaPath = resolve(webRoot, "prisma/schema.prisma");
const migrationsPath = resolve(webRoot, "prisma/migrations");
const require = createRequire(import.meta.url);
const prismaCli = require.resolve("prisma/build/index.js");
const targetMigration = "20261128120000_quant_evidence_fields";
const migrationNames = readdirSync(migrationsPath, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
for (const migration of [
  "20261203120000_ability_context_evidence",
  "20261204120000_growth_prediction_and_evidence_search",
  "20261207120000_ability_growth_core",
  "20261207130000_natural_work_episode_identity",
  "20261207140000_natural_ability_review_lifecycle"
]) {
  assert.ok(migrationNames.includes(migration), `Missing migration ${migration}`);
}
const baseUrl = new URL(process.env.DATABASE_URL ?? "");
const isolatedRoot = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
assert.ok(isolatedRoot, "migration tests require the isolated PostgreSQL wrapper");
assert.equal(baseUrl.hostname, "127.0.0.1", "migration tests require a loopback-only isolated database");
assert.equal(baseUrl.pathname, "/postgres");
assert.equal(baseUrl.href, process.env.DIRECT_URL);
assert.ok(baseUrl.port, "the wrapper selects an explicit ephemeral port");
assert.notEqual(baseUrl.port, "5432", "migration tests must not use the default PostgreSQL port");

function databaseUrl(name: string) {
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

function runPrisma(args: string[], url: string, cwd = webRoot) {
  const result = spawnSync(process.execPath, [prismaCli, ...args], {
    cwd,
    env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}\n${result.error?.message ?? ""}`
  };
}

function createLegacySchema(directory: string) {
  const schema = join(directory, "schema.prisma");
  const migrations = join(directory, "migrations");
  mkdirSync(migrations);
  copyFileSync(schemaPath, schema);
  copyFileSync(join(migrationsPath, "migration_lock.toml"), join(migrations, "migration_lock.toml"));
  for (const name of migrationNames.slice(0, migrationNames.indexOf(targetMigration))) {
    cpSync(join(migrationsPath, name), join(migrations, name), { recursive: true });
  }
  const config = join(directory, "prisma.config.ts");
  writeFileSync(config, `export default {
  schema: ${JSON.stringify(schema)},
  migrations: { path: ${JSON.stringify(migrations)} },
  datasource: { url: process.env.DIRECT_URL! }
};
`);
  return { schema, config };
}

async function seedLegacyRows(client: pg.Client) {
  const userId = randomUUID();
  const habitId = randomUUID();
  await client.query('INSERT INTO "User" (id, "updatedAt") VALUES ($1, CURRENT_TIMESTAMP)', [userId]);
  await client.query('INSERT INTO "Habit" (id, "userId", title, action) VALUES ($1, $2, $3, $4)', [
    habitId,
    userId,
    "legacy upgrade fixture",
    "preserve state"
  ]);
  const workEvidence = {
    id: randomUUID(),
    userId,
    domain: "thinking",
    stage: 2,
    actionQuote: "synthetic historical action",
    outcomeQuote: "synthetic historical outcome",
    digest: "d".repeat(64),
    reportDay: "2026-01-01",
    modelId: "migration-test",
    rubric: "work-evidence-v1"
  };
  await client.query(
    'INSERT INTO "WorkEvidence" (id, "userId", domain, stage, "actionQuote", "outcomeQuote", digest, "reportDay", "modelId", rubric) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [workEvidence.id, userId, workEvidence.domain, workEvidence.stage, workEvidence.actionQuote,
      workEvidence.outcomeQuote, workEvidence.digest, workEvidence.reportDay, workEvidence.modelId, workEvidence.rubric]
  );
  const practiceId = randomUUID();
  await client.query(
    'INSERT INTO "GrowthPractice" (id, "userId", "requestId", dimension, title, question, "nextAction", "successCriteria", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)',
    [practiceId, userId, randomUUID(), "prediction", "Historical practice", "What can be independently checked?", "Check one outcome", "Retain earlier observations"]
  );
  const states = [
    { key: "1-done", eligible: true, completed: true },
    { key: "2-missed", eligible: true, completed: false },
    { key: "3-no-cue", eligible: false, completed: false },
    { key: "4-unknown", eligible: false, completed: true }
  ];
  const eventIds = [];
  const correctionIds = [];
  for (const [index, state] of states.entries()) {
    const eventId = randomUUID();
    eventIds.push(eventId);
    await client.query(
      'INSERT INTO "HabitEvent" (id, "habitId", "opportunityKey", eligible, completed, "occurredAt", source) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [eventId, habitId, state.key, state.eligible, state.completed, new Date(1_700_000_000_000 + index * 1000), "migration-test"]
    );
    const correctionId = randomUUID();
    correctionIds.push(correctionId);
    const previous = [
      { eligible: true, completed: true },
      { eligible: true, completed: false },
      { eligible: false, completed: false },
      { eligible: true, completed: true }
    ][index]!;
    const updated = [
      { eligible: true, completed: false },
      { eligible: false, completed: false },
      { eligible: true, completed: true },
      { eligible: true, completed: false }
    ][index]!;
    await client.query(
      'INSERT INTO "HabitEventCorrection" (id, "eventId", revision, "previousEligible", "previousCompleted", "updatedEligible", "updatedCompleted", source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [correctionId, eventId, 1, previous.eligible, previous.completed, updated.eligible, updated.completed, "migration-test"]
    );
  }
  return { eventIds: eventIds.sort(), correctionIds: correctionIds.sort(), workEvidence, practiceId };
}

test("all migrations deploy and legacy IDs, states and text predictions survive", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const emptyName = `stepmark_empty_${suffix}`;
  const legacyName = `stepmark_legacy_${suffix}`;
  const admin = new pg.Client({ connectionString: baseUrl.toString() });
  const scratch = mkdtempSync(join(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT ?? tmpdir(), "stepmark-v32-migrations-"));
  await admin.connect();
  try {
    const identity = await admin.query<{ directory: string }>(
      "SELECT current_setting('data_directory') AS directory"
    );
    assert.equal(resolve(identity.rows[0]!.directory), resolve(isolatedRoot, "data"));
    await admin.query(`CREATE DATABASE "${emptyName}"`);
    await admin.query(`CREATE DATABASE "${legacyName}"`);
    const emptyUrl = databaseUrl(emptyName);
    const legacyUrl = databaseUrl(legacyName);

    const emptyDeploy = runPrisma(["migrate", "deploy", "--schema", schemaPath], emptyUrl);
    assert.equal(emptyDeploy.status, 0, `empty migration deploy failed:\n${emptyDeploy.output}`);

    const empty = new pg.Client({ connectionString: emptyUrl });
    await empty.connect();
    try {
      const applied = await empty.query<{ migration_name: string }>(
        'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name'
      );
      assert.deepEqual(applied.rows.map((row) => row.migration_name), migrationNames);
      console.log(`[migration-upgrade] applied=${applied.rows.length}`);
      const idColumn = await empty.query<{ data_type: string; udt_name: string }>(
        "SELECT data_type, udt_name FROM information_schema.columns WHERE table_name = 'PredictionRecord' AND column_name = 'id'"
      );
      assert.deepEqual(idColumn.rows, [{ data_type: "text", udt_name: "text" }]);
      const indexes = await empty.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'PredictionRecord'"
      );
      assert.ok(
        indexes.rows.some((row) => row.indexname === "PredictionRecord_pkey" && row.indexdef.includes("(id)")),
        `PredictionRecord primary key must use id: ${JSON.stringify(indexes.rows)}`
      );
      assert.ok(indexes.rows.some((row) => row.indexname === "PredictionRecord_status_targetThrough_idx"));
      const inputPayload = await empty.query<{ data_type: string; is_nullable: string }>(
        "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'ModelFitJob' AND column_name = 'inputPayload'"
      );
      assert.deepEqual(inputPayload.rows, [{ data_type: "jsonb", is_nullable: "YES" }]);
      const context = await empty.query(
        "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'WorkEvidence' AND column_name = 'context'"
      );
      assert.deepEqual(context.rows, [{ data_type: "jsonb", is_nullable: "YES" }]);
      const practicePrediction = await empty.query(
        "SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'GrowthPractice' AND column_name = 'prediction'"
      );
      assert.deepEqual(practicePrediction.rows, [{ data_type: "jsonb", is_nullable: "YES", column_default: null }]);
      const searchIndex = await empty.query(
        "SELECT indexdef FROM pg_indexes WHERE tablename = 'WorkEvidence' AND indexname = 'WorkEvidence_user_observed_order_idx'"
      );
      assert.equal(searchIndex.rows.length, 1);
      assert.match(searchIndex.rows[0].indexdef, /\("userId", "observedOn", "createdAt", id\)/u);
    } finally {
      await empty.end();
    }

    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: emptyUrl, max: 2 }) });
    try {
      const owner = await prisma.user.create({ data: {}, select: { id: true } });
      const inputId = randomUUID();
      await prisma.predictionRecord.create({
        data: {
          id: inputId,
          userId: owner.id,
          subjectType: "habit",
          subjectId: randomUUID(),
          targetDefinition: "habit.next_day.v1",
          modelCode: "habit-state-space-v1",
          parameterVersion: "migration-test-v1",
          targetFrom: new Date("2026-12-02T00:00:00.000Z"),
          targetThrough: new Date("2026-12-02T23:59:59.999Z"),
          distribution: [0.1, 0.2, 0.4, 0.2, 0.1]
        }
      });
      const settled = await prisma.predictionRecord.updateMany({
        where: { id: inputId, userId: owner.id, status: "PENDING" },
        data: { status: "SCORED", realizedLevel: 2, ordinalLogLoss: -Math.log(0.4) }
      });
      assert.equal(settled.count, 1);
      const stored = await prisma.predictionRecord.findFirst({ where: { id: inputId, userId: owner.id } });
      assert.equal(stored?.id, inputId);
      assert.equal(stored?.status, "SCORED");
      const researchJob = await prisma.modelFitJob.create({
        data: {
          userId: owner.id,
          subjectType: "habit",
          subjectId: randomUUID(),
          modelCode: "habit-dual-v1",
          requestSource: "new_evidence",
          jobType: "dual_habit_research",
          dedupeKey: `migration:${randomUUID()}`,
          inputPayload: { schemaVersion: 1 }
        },
        select: { id: true, inputPayload: true }
      });
      assert.deepEqual(researchJob.inputPayload, { schemaVersion: 1 });
      const legacyFit = await prisma.modelFitJob.create({
        data: {
          userId: owner.id,
          subjectType: "habit",
          subjectId: randomUUID(),
          modelCode: "habit-state-space-v1",
          requestSource: "new_evidence",
          jobType: "habit_fit",
          dedupeKey: `migration:${randomUUID()}`
        },
        select: { inputPayload: true }
      });
      assert.equal(legacyFit.inputPayload, null);
    } finally {
      await prisma.$disconnect();
    }

    const schemaDiff = runPrisma([
      "migrate",
      "diff",
      "--exit-code",
      "--from-config-datasource",
      "--to-schema",
      schemaPath
    ], emptyUrl);
    assert.equal(schemaDiff.status, 0, `migrated database differs from Prisma schema:\n${schemaDiff.output}`);

    const legacySchema = createLegacySchema(scratch);
    const preDeploy = runPrisma(
      ["migrate", "deploy", "--schema", legacySchema.schema, "--config", legacySchema.config],
      legacyUrl,
      scratch
    );
    assert.equal(preDeploy.status, 0, `legacy pre-migration fixture failed:\n${preDeploy.output}`);
    const legacy = new pg.Client({ connectionString: legacyUrl });
    await legacy.connect();
    let ids;
    try {
      ids = await seedLegacyRows(legacy);
      const before = await legacy.query('SELECT (SELECT count(*) FROM "HabitEvent")::int AS events, (SELECT count(*) FROM "HabitEventCorrection")::int AS corrections');
      assert.deepEqual(before.rows, [{ events: 4, corrections: 4 }]);
    } finally {
      await legacy.end();
    }

    const upgraded = runPrisma(["migrate", "deploy", "--schema", schemaPath], legacyUrl);
    assert.equal(upgraded.status, 0, `legacy migration upgrade failed:\n${upgraded.output}`);
    const after = new pg.Client({ connectionString: legacyUrl });
    await after.connect();
    try {
      const events = await after.query<{ id: string; outcomeState: string }>(
        'SELECT id, "outcomeState" FROM "HabitEvent" ORDER BY "opportunityKey"'
      );
      assert.deepEqual(events.rows.map((row) => row.outcomeState), ["DONE", "MISSED", "NO_CUE", "UNKNOWN"]);
      assert.deepEqual(events.rows.map((row) => row.id).sort(), ids.eventIds);
      const corrections = await after.query<{ id: string; previousOutcomeState: string; updatedOutcomeState: string }>(
        'SELECT c.id, c."previousOutcomeState", c."updatedOutcomeState" FROM "HabitEventCorrection" c JOIN "HabitEvent" e ON e.id = c."eventId" ORDER BY e."opportunityKey", c.revision'
      );
      assert.equal(corrections.rows.length, 4);
      assert.deepEqual(corrections.rows.map((row) => row.id).sort(), ids.correctionIds);
      assert.deepEqual(corrections.rows.map((row) => row.previousOutcomeState), ["DONE", "MISSED", "NO_CUE", "DONE"]);
      assert.deepEqual(corrections.rows.map((row) => row.updatedOutcomeState), ["MISSED", "NO_CUE", "DONE", "MISSED"]);
    } finally {
      await after.end();
    }
    const upgradedPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: legacyUrl, max: 1 }) });
    try {
      const evidence = await upgradedPrisma.workEvidence.findUniqueOrThrow({
        where: { id: ids.workEvidence.id },
        select: {
          id: true, userId: true, domain: true, stage: true, actionQuote: true, outcomeQuote: true,
          digest: true, reportDay: true, modelId: true, rubric: true, context: true
        }
      });
      assert.deepEqual(evidence, { ...ids.workEvidence, context: null });
      const previousPractice = await upgradedPrisma.growthPractice.findUniqueOrThrow({
        where: { id: ids.practiceId }, select: { userId: true, title: true, prediction: true, revision: true }
      });
      assert.deepEqual(previousPractice, { userId: ids.workEvidence.userId, title: "Historical practice", prediction: null, revision: 0 });
    } finally {
      await upgradedPrisma.$disconnect();
    }
  } finally {
    await admin.end();
  }
});
