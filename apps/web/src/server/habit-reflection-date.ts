import { z } from "zod";

const localDate = z.iso.date();

/** Event identity wins over a separate diary date. Unknown legacy days remain unknown here. */
export function habitRatingLocalDate(opportunityKey: string | null | undefined, observedLocalDate?: string | null) {
  const candidate = opportunityKey
    ? /^(?:daily|session):(\d{4}-\d{2}-\d{2})(?::|$)/u.exec(opportunityKey)?.[1]
    : observedLocalDate;
  return localDate.safeParse(candidate).data;
}

type DateInput = { observedAt?: string | null | undefined; observedLocalDate?: string | null | undefined; timePrecision?: string | undefined };
type PreviousDate = { observedAt: Date | null; observedLocalDate?: string | null | undefined; timePrecision: string };

/** Preserve the occurrence day, never the day a note is edited or confirmed. */
export function reflectionObservedLocalDate(input: DateInput, previous?: PreviousDate): string | null {
  if (input.observedAt === null || input.observedLocalDate === null) return null;
  if (input.observedLocalDate !== undefined) return localDate.safeParse(input.observedLocalDate).data ?? null;
  if (input.observedAt === undefined) return previous?.observedLocalDate ?? null;
  if (previous?.observedAt?.getTime() === Date.parse(input.observedAt)) return previous.observedLocalDate ?? null;
  if (!["day", "exact"].includes(input.timePrecision ?? previous?.timePrecision ?? "unknown")) return null;
  // A nonzero original offset preserves its stated calendar day. A Z timestamp
  // alone cannot tell us which local day the person experienced.
  const offset = /[+-](\d{2}):(\d{2})$/u.exec(input.observedAt);
  return offset && Number(offset[1]) + Number(offset[2]) > 0
    ? localDate.safeParse(input.observedAt.slice(0, 10)).data ?? null : null;
}
