import { Client } from "pg";

const LOCK_KEY = "827381749272548174";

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
    query_timeout: 3000
  });
  let released = false;
  let lost = false;
  let lostHandler: (() => void) | undefined;
  const markLost = () => {
    if (released || lost) return;
    lost = true;
    lostHandler?.();
  };
  client.on("error", markLost);
  client.on("end", markLost);
  try {
    await client.connect();
    const result = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS acquired", [LOCK_KEY]
    );
    if (result.rows[0]?.acquired !== true) {
      released = true;
      client.removeListener("error", markLost);
      client.removeListener("end", markLost);
      await client.end();
      return null;
    }
  } catch (error) {
    released = true;
    client.removeListener("error", markLost);
    client.removeListener("end", markLost);
    await client.end().catch(() => undefined);
    throw error;
  }
  return {
    release: async () => {
      if (released) return;
      released = true;
      client.removeListener("error", markLost);
      client.removeListener("end", markLost);
      await client.end().catch(() => undefined);
    },
    onLost: (handler) => {
      lostHandler = handler;
      if (lost) handler();
    }
  };
}
