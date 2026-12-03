import { Client } from "pg";

const LOCK_KEY = "827381749272548174";
const LOCK_CHECK_MS = 5_000;

export type ModelFitWorkerSingleton = Readonly<{
  release: () => Promise<void>;
  onLost: (handler: () => void) => void;
}>;

export async function acquireModelFitWorkerSingleton(
  connectionString: string
): Promise<ModelFitWorkerSingleton | null> {
  const client = new Client({
    connectionString,
    application_name: "stepmark-model-fit-worker",
    connectionTimeoutMillis: 3000,
    query_timeout: 3000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 3000
  });
  let released = false;
  let lost = false;
  let lostHandler: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const markLost = () => {
    if (released || lost) return;
    lost = true;
    clearTimeout(timer);
    lostHandler?.();
  };
  client.on("error", markLost);
  client.on("end", markLost);
  const release = async () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    lostHandler = undefined;
    try {
      await client.end().catch(() => undefined);
    } finally {
      client.removeListener("error", markLost);
      client.removeListener("end", markLost);
    }
  };
  try {
    await client.connect();
    const result = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS acquired", [LOCK_KEY]
    );
    if (result.rows[0]?.acquired !== true) {
      await release();
      return null;
    }
  } catch (error) {
    await release();
    throw error;
  }
  function scheduleLockCheck() {
    if (released || lost) return;
    timer = setTimeout(async () => {
      try {
        const result = await client.query<{ held: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE pid = pg_backend_pid() AND locktype = 'advisory'
              AND classid = ($1::bigint >> 32)::oid
              AND objid = ($1::bigint & 4294967295)::oid
              AND objsubid = 1 AND mode = 'ExclusiveLock' AND granted
          ) AS held`, [LOCK_KEY]);
        if (result.rows[0]?.held !== true) markLost();
      } catch {
        markLost();
      }
      scheduleLockCheck();
    }, LOCK_CHECK_MS);
    timer.unref();
  }
  scheduleLockCheck();
  return {
    release,
    onLost: (handler) => {
      lostHandler = handler;
      if (lost) handler();
    }
  };
}
