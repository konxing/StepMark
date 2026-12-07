import type { Prisma } from "@/generated/prisma/client";

export async function lockGrowthEvidenceOwner(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
}
