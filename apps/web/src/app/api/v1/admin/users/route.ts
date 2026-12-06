import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { isAccountAdministrator } from "@/server/account-administrator";
import { getDb } from "@/server/db";
import {
  ApiError, boundedJson, enforceRateLimit, errorResponse, hashPassword, normalizedEmail,
  principalFromRequest, requireSameOrigin,
} from "@/server/security";

export const runtime = "nodejs";

const input = z.object({
  email: z.string().transform(normalizedEmail).pipe(z.email().max(254)),
  password: z.string().min(12).max(128),
}).strict();

export async function POST(request: NextRequest) {
  try {
    requireSameOrigin(request);
    const principal = await principalFromRequest(request);
    if (!isAccountAdministrator(principal)) throw new ApiError(403, "ADMIN_REQUIRED");

    const { email, password } = await boundedJson(request, input);
    await enforceRateLimit("admin-create-account", principal.userId, 20, 60 * 60 * 1000);
    const passwordHash = await hashPassword(password);
    const verifiedAt = new Date();

    await getDb().$transaction(async tx => {
      const existing = await tx.credential.findUnique({ where: { email }, select: { id: true, userId: true } });
      let userId: string;
      if (existing) {
        // Only finish an unused legacy registration and discard its old sign-up secret.
        const updated = await tx.credential.updateMany({
          where: {
            id: existing.id, verifiedAt: null,
            user: { deletedAt: null, identities: { none: {} }, sessions: { none: {} } },
          },
          data: { passwordHash, verifiedAt },
        });
        if (updated.count !== 1) throw new ApiError(409, "ACCOUNT_EXISTS");
        await tx.verificationToken.deleteMany({ where: { credentialId: existing.id } });
        userId = existing.userId;
      } else {
        const user = await tx.user.create({
          data: { credential: { create: { email, passwordHash, verifiedAt } } },
          select: { id: true },
        });
        userId = user.id;
      }
      await tx.auditLog.create({ data: { userId: principal.userId, action: "ADMIN_CREATE_ACCOUNT", subject: userId } });
    });

    return NextResponse.json({ ok: true }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
      ? new ApiError(409, "ACCOUNT_EXISTS") : error);
  }
}
