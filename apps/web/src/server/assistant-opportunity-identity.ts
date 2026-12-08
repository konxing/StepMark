import { canonicalOpportunityKey, statesOpportunityDateCorrection } from "./assistant-command";

export type OpportunityIdentityCandidate = { id: string; opportunityKey: string; aliases?: readonly string[] };
export type OpportunityIdentity =
  | { kind: "new"; key: string }
  | { kind: "existing"; eventId: string; key: string; refined: boolean }
  | { kind: "clarify" };

export function refersToExistingOpportunity(message: string) {
  return isOpportunityCorrection(message) || /(?:补充|重述|换句话说|同一(?:次|件)|那一次|那次|刚才那|更正|纠正|记错|其实|实际)/u.test(message);
}
export function isOpportunityCorrection(message: string) {
  return statesOpportunityDateCorrection(message) || /(?:更正|纠正|刚才记错|之前记错|实际|其实)/u.test(message);
}
export function statesAdditionalOpportunity(message: string) {
  return /(?:又[^。！？!?，,]{0,8}一次|另一次|再一次|新的一次|单独记录)/u.test(message);
}

/** Resolve one event; a coarse daily record is never silently a new timed occurrence. */
export function resolveOpportunityIdentity(
  key: string, message: string, candidates: readonly OpportunityIdentityCandidate[],
  reference?: { eventId?: string | null; relation?: string | null }
): OpportunityIdentity {
  const distinct = statesAdditionalOpportunity(message);
  const exact = candidates.filter(candidate => [candidate.opportunityKey, ...(candidate.aliases ?? [])]
    .some(alias => canonicalOpportunityKey(alias) === key));
  if (exact.length > 1) return { kind: "clarify" };
  const oldReference = refersToExistingOpportunity(message);
  if (exact.length === 1) {
    if (distinct && !reference?.eventId) return { kind: "clarify" };
    if (oldReference && reference?.eventId && reference.eventId !== exact[0]!.id) return { kind: "clarify" };
    return { kind: "existing", eventId: exact[0]!.id, key: exact[0]!.opportunityKey, refined: false };
  }
  const [,day,period,ordinal] = key.split(":");
  const compatibleCandidates = candidates.filter(candidate => {
    const [,candidateDay,candidatePeriod,candidateOrdinal] = canonicalOpportunityKey(candidate.opportunityKey).split(":");
    return day === candidateDay && (!period || period === "day" || !candidatePeriod || candidatePeriod === "day" || period === candidatePeriod) &&
      (!ordinal || !candidateOrdinal || ordinal === candidateOrdinal);
  });
  const semanticSame = reference?.relation === "same" || reference?.relation === "enrich";
  const explicit = reference?.eventId && reference.relation !== "new" && (oldReference || semanticSame)
    ? candidates.find(candidate => candidate.id === reference.eventId &&
        ((reference.relation === "correct" && isOpportunityCorrection(message)) ||
          (compatibleCandidates.some(compatible => compatible.id === candidate.id) && (oldReference || compatibleCandidates.length === 1))))
    : undefined;
  if (reference?.eventId && (oldReference || semanticSame) && !explicit) return { kind: "clarify" };
  const coarse = compatibleCandidates.filter(candidate => candidate.opportunityKey.startsWith("daily:") || candidate.opportunityKey.split(":")[2] === "day");
  const isCoarse = !period || period === "day";
  const compatible = explicit ? [explicit] : isCoarse ? [...candidates] : coarse;
  // A reference to the same work task is not necessarily a previously saved
  // habit occurrence. The semantic proposal can identify its first habit log.
  if (!candidates.length && !reference?.eventId && reference?.relation === "new") return {kind:"new",key};
  if (!candidates.length && (reference?.eventId || ["same","enrich","correct"].includes(reference?.relation ?? "")))
    return {kind:"clarify"};
  const numbered = Number(ordinal ?? 0) > 1;
  if (reference?.relation === "new" && !reference.eventId && !isCoarse &&
      (numbered || (!coarse.length && !compatibleCandidates.length))) return {kind:"new",key};
  if (distinct && !reference?.eventId && reference?.relation !== "correct") return { kind:"new",key };
  if (oldReference || explicit) {
    if (compatible.length !== 1) return { kind: "clarify" };
    const existing = compatible[0]!;
    const corrected = Boolean(explicit && reference?.relation === "correct" && isOpportunityCorrection(message));
    const refined = ((existing.opportunityKey.startsWith("daily:") || existing.opportunityKey.split(":")[2] === "day") && !isCoarse) ||
      (corrected && existing.opportunityKey !== key);
    return { kind: "existing", eventId: existing.id, key: refined ? key : existing.opportunityKey, refined };
  }
  // Different stated periods and explicitly numbered repeats remain separate.
  if (!numbered && compatibleCandidates.some(candidate => candidate.opportunityKey !== key)) return {kind:"clarify"};
  if (!numbered && !distinct && ((isCoarse && candidates.length) || (!isCoarse && coarse.length))) return { kind: "clarify" };
  return { kind: "new", key };
}
