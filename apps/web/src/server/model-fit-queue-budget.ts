import type { Prisma } from "@/generated/prisma/client";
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
  await lockModelFitQueue(db);
  const depth = await db.modelFitJob.count({ where: { status: { in: ["PENDING", "CLAIMED"] } } });
  if (depth >= maxQueueDepth) throw new ModelFitQueueFullError();
}
