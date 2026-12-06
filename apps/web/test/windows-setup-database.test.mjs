import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import pg from "pg";
import { checkDatabase, holdWindowsServiceDatabaseLock } from "../scripts/check-database.mjs";

const source = process.env.DATABASE_URL;
const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
assert.ok(source && source === process.env.DIRECT_URL && scratch, "Run with the isolated PostgreSQL wrapper.");
const destination = new URL(source);
assert.equal(destination.hostname, "127.0.0.1");
assert.equal(destination.pathname, "/postgres");
assert.ok(destination.port && destination.port !== "5432");
const setup = resolve(import.meta.dirname, "../../../deploy/windows/setup");

test("Prisma deployment and seed match the latest Setup database baseline", async () => {
  const db = new pg.Client({ connectionString: source, connectionTimeoutMillis: 4000 });
  await db.connect();
  try {
    const { rows: [identity] } = await db.query(
      "SELECT current_database() AS database, host(inet_server_addr()) AS address, " +
        "inet_server_port() AS port, current_setting('data_directory') AS directory"
    );
    assert.equal(identity.database, "postgres");
    assert.equal(identity.address, "127.0.0.1");
    assert.equal(identity.port, Number(destination.port));
    assert.equal(resolve(identity.directory), resolve(scratch, "data"));
    await db.query("SET search_path TO public");
    const baselines = JSON.parse(await readFile(resolve(setup, "database-schema.json"), "utf8"));
    const expected = Object.entries(baselines.migrations);
    const { rows: history } = await db.query("SELECT migration_name, checksum, finished_at FROM _prisma_migrations ORDER BY started_at, id");
    assert.equal(history.length, expected.length);
    for (const [index, [name, baseline]] of expected.entries()) {
      assert.equal(history[index].migration_name, name);
      assert.ok(history[index].finished_at);
      const sql = (await readFile(resolve(import.meta.dirname, "../prisma/migrations", name, "migration.sql"), "utf8"))
        .replaceAll("\r\n", "\n");
      const crlf = createHash("sha256").update(sql.replaceAll("\n", "\r\n")).digest("hex");
      assert.ok([baseline.sqlSha256, crlf].includes(history[index].checksum));
    }
    const query = await readFile(resolve(setup, "database-schema.sql"), "utf8");
    const { rows: [[metadata]] } = await db.query({ text: query, rowMode: "array" });
    assert.equal(createHash("sha256").update(metadata).digest("hex"), expected.at(-1)[1].schemaSha256);
    const bank = JSON.parse(await readFile(resolve(import.meta.dirname, "../prisma/original-logic-bank-v1.json"), "utf8"));
    const { rows: [construct] } = await db.query(
      'SELECT code, title, version, metadata FROM "Construct" WHERE code=$1', [bank.construct.code]
    );
    assert.deepEqual(construct, bank.construct);
    // Prisma stores UTC values in TIMESTAMP(3). Compare them independently of the test client's timezone.
    const { rows: catalog } = await db.query(
      'SELECT id, "constructCode", version, "formCode", "skillCode", "formOrder", content, ' +
        '"publishedAt" AT TIME ZONE \'UTC\' AS "publishedAt" ' +
        'FROM "Task" WHERE "constructCode"=$1 ORDER BY id', [bank.construct.code]
    );
    assert.deepEqual(catalog, bank.tasks.map((task) => ({
      formCode: null, skillCode: null, formOrder: null, ...task, publishedAt: new Date(task.publishedAt)
    })).sort((left, right) => left.id.localeCompare(right.id)));
    await checkDatabase(source);
  } finally {
    await db.end();
  }
});

test("Windows Web and Worker lease blocks a concurrent database migration", async () => {
  const installer = new pg.Client({ connectionString: source, connectionTimeoutMillis: 4000 });
  await installer.connect();
  let lease;
  try {
    lease = await holdWindowsServiceDatabaseLock(source);
    const acquire = () => installer.query("SELECT pg_try_advisory_lock(1398033744, 1397052501) AS acquired")
      .then(({ rows: [row] }) => row.acquired);
    assert.equal(await acquire(), false);
    await lease.release();
    lease = undefined;
    assert.equal(await acquire(), true);
    await assert.rejects(holdWindowsServiceDatabaseLock(source), { message: "WINDOWS_DB_MIGRATING" });
  } finally {
    await lease?.release();
    await installer.end();
  }
});
