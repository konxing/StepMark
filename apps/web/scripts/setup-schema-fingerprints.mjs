import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const web = resolve(import.meta.dirname, "..");
const setup = resolve(web, "../../deploy/windows/setup");
const migrations = resolve(web, "prisma/migrations");
const source = process.env.DATABASE_URL;
const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
if (!source || source !== process.env.DIRECT_URL || !scratch) {
  throw new Error("Run only via with-isolated-postgres.mjs without --migrate.");
}
const client = new pg.Client({ connectionString: source, connectionTimeoutMillis: 4000, query_timeout: 15000 });
const schemaQuery = await readFile(resolve(setup, "database-schema.sql"), "utf8");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
try {
  await client.connect();
  const { rows: [identity] } = await client.query(
    "SELECT current_database() AS database, host(inet_server_addr()) AS address, " +
      "inet_server_port() AS port, current_setting('data_directory') AS directory"
  );
  if (identity.database !== "postgres" || identity.address !== "127.0.0.1" ||
      identity.port !== Number(new URL(source).port) || resolve(identity.directory) !== resolve(scratch, "data")) {
    throw new Error("Refusing to write: isolated PostgreSQL identity mismatch.");
  }
  await client.query("SET search_path TO public");
  const fingerprint = async () => sha256((await client.query({ text: schemaQuery, rowMode: "array" })).rows[0][0]);
  const output = { version: 1, empty: await fingerprint(), migrations: {} };
  if (output.empty !== sha256("[]")) throw new Error("Expected an empty database before applying migration fixture.");
  const entries = (await readdir(migrations, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  for (const name of entries) {
    const sql = (await readFile(resolve(migrations, name, "migration.sql"), "utf8")).replaceAll("\r\n", "\n");
    await client.query(sql);
    output.migrations[name] = { sqlSha256: sha256(sql), schemaSha256: await fingerprint() };
  }
  const rendered = JSON.stringify(output, null, 2) + "\n";
  const destination = resolve(setup, "database-schema.json");
  if (process.argv[2] === "--check") {
    if ((await readFile(destination, "utf8")).replaceAll("\r\n", "\n") !== rendered) {
      throw new Error("Database schema fingerprints changed. Regenerate against the isolated database.");
    }
  } else if (process.argv.length === 2) {
    await writeFile(destination, rendered);
  } else {
    throw new Error("Use --check to verify an existing migration baseline.");
  }
  console.log(`Verified ${entries.length} migration prefix fingerprints against isolated PostgreSQL.`);
} finally {
  await client.end();
}
