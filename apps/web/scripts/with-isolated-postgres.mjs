import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "pg";

const args = process.argv.slice(2);
const options = new Set();
while (args[0] === "--migrate" || args[0] === "--seed") options.add(args.shift());
const migrate = options.has("--migrate");
const seed = options.has("--seed");
const command = args;
if (command.length === 0) {
  console.error("Usage: node scripts/with-isolated-postgres.mjs [--migrate] [--seed] <command...>");
  process.exit(2);
}

const pgBin = process.env.PG_BIN ?? (process.platform === "win32" ? "C:\\Program Files\\PostgreSQL\\17\\bin" : "");
const require = createRequire(import.meta.url);
const webRoot = resolve(import.meta.dirname, "..");
const prismaCli = require.resolve("prisma/build/index.js");
const executable = (name) => pgBin ? resolve(pgBin, process.platform === "win32" ? `${name}.exe` : name) : name;
const directory = mkdtempSync(join(tmpdir(), "stepmark-v32-pg-"));
const dataDirectory = join(directory, "data");
const logPath = join(directory, "postgres.log");
let child;
let started = false;

function runTool(name, args) {
  const result = spawnSync(executable(name), args, { stdio: "ignore", windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`${name} failed with status ${result.status}: ${result.error?.message ?? "see isolated PostgreSQL log"}`);
  }
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("ISOLATED_POSTGRES_PORT_UNAVAILABLE");
  const port = address.port;
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

function stopServer() {
  if (!started) return;
  const result = spawnSync(executable("pg_ctl"), ["-D", dataDirectory, "-m", "fast", "-w", "stop"], {
    stdio: "ignore",
    windowsHide: true
  });
  started = false;
  if (result.error || result.status !== 0) {
    console.error(`Failed to stop isolated PostgreSQL at ${dataDirectory}: ${result.error?.message ?? `status ${result.status}`}`);
    process.exitCode = 1;
  }
}

async function runCommand() {
  return new Promise((resolveRun, reject) => {
    child = spawn(command[0], command.slice(1), {
      stdio: "inherit",
      shell: false,
      windowsHide: true,
      env: process.env
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) {
        console.error(`Isolated test command terminated by ${signal}`);
        resolveRun(1);
      } else {
        resolveRun(code ?? 1);
      }
    });
  });
}

async function verifyIsolatedTarget(name, databaseUrl, port) {
  const connectionString = process.env[name];
  if (connectionString !== databaseUrl) throw new Error(`ISOLATED_POSTGRES_TARGET_MISMATCH: ${name}`);
  const client = new Client({ connectionString, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const { rows: [identity] } = await client.query(
      "SELECT current_database() AS database, host(inet_server_addr()) AS address, " +
      "inet_server_port() AS port, current_setting('data_directory') AS directory"
    );
    if (identity.database !== "postgres" || identity.address !== "127.0.0.1" ||
        identity.port !== port || resolve(identity.directory) !== resolve(dataDirectory)) {
      throw new Error("ISOLATED_POSTGRES_IDENTITY_MISMATCH");
    }
  } catch {
    throw new Error(`ISOLATED_POSTGRES_TARGET_UNVERIFIED: ${name}`);
  } finally {
    await client.end();
  }
}

const forwardSignal = (signal) => {
  if (child && child.exitCode === null && !child.killed) child.kill(signal);
};
const onSigint = () => forwardSignal("SIGINT");
const onSigterm = () => forwardSignal("SIGTERM");
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);

try {
  const port = await freePort();
  const password = randomBytes(24).toString("base64url");
  const passwordFile = join(directory, "pg-password");
  writeFileSync(passwordFile, password, { mode: 0o600 });
  runTool("initdb", [
    "--auth=scram-sha-256",
    "--no-locale",
    "--encoding=UTF8",
    "--username=stepmark",
    `--pwfile=${passwordFile}`,
    `--pgdata=${dataDirectory}`
  ]);
  rmSync(passwordFile, { force: true });
  appendFileSync(join(dataDirectory, "postgresql.conf"), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\nmax_connections = 40\ntimezone = 'UTC'\n`);
  runTool("pg_ctl", ["-D", dataDirectory, "-l", logPath, "-w", "start"]);
  started = true;
  const databaseUrl = `postgresql://stepmark:${encodeURIComponent(password)}@127.0.0.1:${port}/postgres`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.DIRECT_URL = databaseUrl;
  await verifyIsolatedTarget("DATABASE_URL", databaseUrl, port);
  await verifyIsolatedTarget("DIRECT_URL", databaseUrl, port);
  process.env.STEPMARK_ISOLATED_SCRATCH_ROOT = directory;
  // Per-run synthetic secrets exercise the real security checks without reading local credentials.
  process.env.RATE_LIMIT_SECRET = randomBytes(32).toString("base64url");
  process.env.AI_ASSISTANT_DIGEST_SECRET = randomBytes(32).toString("base64url");
  process.env.APP_ORIGIN ??= "http://localhost:3000";
  console.log(`[isolated-postgres] host=127.0.0.1 port=${port} database=postgres verified=DATABASE_URL,DIRECT_URL`);
  if (migrate) {
    const deployed = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
      cwd: webRoot,
      env: process.env,
      stdio: "inherit",
      windowsHide: true
    });
    if (deployed.error || deployed.status !== 0) {
      throw new Error(`isolated Prisma migration failed: ${deployed.error?.message ?? `status ${deployed.status}`}`);
    }
  }
  if (seed) {
    const seeded = spawnSync(process.execPath, ["--import", "tsx", "prisma/seed.ts"], {
      cwd: webRoot,
      env: process.env,
      stdio: "inherit",
      windowsHide: true
    });
    if (seeded.error || seeded.status !== 0) {
      throw new Error(`isolated public fixture seed failed: ${seeded.error?.message ?? `status ${seeded.status}`}`);
    }
  }
  process.exitCode = await runCommand();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  stopServer();
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
