import pg from "pg";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";

// Keep this pair in sync with DatabaseSetup.cs. Connection loss releases the
// advisory lock, so the owning launcher must stop both of its writers.
export async function holdWindowsServiceDatabaseLock(connectionString = process.env.DATABASE_URL) {
  const client = new pg.Client({connectionString,application_name:"stepmark-windows-service",
    connectionTimeoutMillis:4000,query_timeout:4000,keepAlive:true});
  let lost = false;
  let closed = false;
  let heartbeat;
  let stop;
  const lose = () => {
    if (closed || lost) return;
    lost = true;
    stop?.();
  };
  // A broken idle client emits an error even when there is no pending query.
  client.on("error", lose);
  client.on("end", lose);
  try {
    await client.connect();
    const {rows:[lease]} = await client.query(
      "SELECT pg_try_advisory_lock_shared(1398033744, 1397052501) AS acquired, pg_backend_pid() AS pid");
    if (!lease.acquired) throw new Error("WINDOWS_DB_MIGRATING");
    heartbeat = setInterval(() => {
      if (lost || closed) return;
      void client.query("SELECT pg_backend_pid() AS pid").then(
        ({rows:[identity]}) => { if (identity.pid !== lease.pid) lose(); }, lose);
    }, 10000);
    heartbeat.unref();
  } catch (error) {
    closed = true;
    await client.end().catch(()=>{});
    throw error;
  }
  return {
    get lost() { return lost; },
    onLost(callback) {
      stop = callback;
      if (lost) stop();
    },
    async release() {
      closed = true;
      clearInterval(heartbeat);
      await client.end().catch(()=>{});
    }
  };
}

/** A private, one-shot production DB readiness probe, never a public API. */
export async function checkDatabase(connectionString=process.env.DATABASE_URL){
  if(!connectionString)throw new Error("DATABASE_URL is missing");
  const pool=new pg.Pool({connectionString,max:1,connectionTimeoutMillis:3000,
    idleTimeoutMillis:1000,query_timeout:5000});
  try{
    // LIMIT 0 checks table existence and runtime SELECT permission without
    // reading user data or causing a full-table count/scan.
    await pool.query('SELECT 1 FROM "User" LIMIT 0');
    await pool.query('SELECT 1 FROM "HabitEvent" LIMIT 0');
    await pool.query('SELECT 1 FROM "GrowthPractice" LIMIT 0');
    await pool.query('SELECT 1 FROM "WorkEvidence" LIMIT 0');
    await pool.query('SELECT 1 FROM "RateLimitBucket" LIMIT 0');
  }finally{await pool.end();}
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  checkDatabase().then(()=>process.stdout.write("Database readiness check passed.\n"),
    ()=>{process.stderr.write("Database readiness check failed (connection, schema or privileges).\n");process.exitCode=1;});
}
