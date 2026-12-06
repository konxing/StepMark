import { ApiError, errorResponse } from "@/server/security";

export const runtime = "nodejs";

export function POST(_request: Request) {
  return errorResponse(new ApiError(403, "REGISTRATION_CLOSED"));
}
