import type { Prisma, PrismaClient } from "@/generated/prisma/client";

export type ModelFitQueueWriteDb = Pick<Prisma.TransactionClient, "modelFitJob" | "$executeRaw"> &
  Partial<Pick<PrismaClient, "$transaction">>;

export class ModelFitQueueFullError extends Error {
  constructor() {
    super("MODEL_FIT_QUEUE_FULL");
  }
}

/** The transaction lock keeps the global count and subsequent enqueue atomic across owners/processes. */
export async function lockModelFitQueue(
  db: Pick<Prisma.TransactionClient, "$executeRaw">
): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(827381749272548173)`;
}

export async function requireModelFitQueueCapacity(
  db: Pick<Prisma.TransactionClient, "modelFitJob" | "$executeRaw">,
  maxQueueDepth: number
): Promise<void> {
  if (await atModelFitQueueCapacity(db, maxQueueDepth)) throw new ModelFitQueueFullError();
}

async function atModelFitQueueCapacity(db: ModelFitQueueWriteDb, maxQueueDepth: number) {
  await lockModelFitQueue(db);
  const depth = await db.modelFitJob.count({ where: { status: { in: ["PENDING", "CLAIMED"] } } });
  return depth >= maxQueueDepth;
}

/** Root-client writes must keep the lock and admission in the same transaction. */
export async function withModelFitQueueBudget<T>(
  db: ModelFitQueueWriteDb,
  maxQueueDepth: number,
  write: (tx: ModelFitQueueWriteDb, full: boolean) => Promise<T>
): Promise<T> {
  const inTransaction = async (tx: ModelFitQueueWriteDb) =>
    write(tx, await atModelFitQueueCapacity(tx, maxQueueDepth));
  return db.$transaction ? db.$transaction((tx) => inTransaction(tx)) : inTransaction(db);
}
