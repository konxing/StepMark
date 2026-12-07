const DAY_MS = 86_400_000;

export function predictLatentVariance(
  variance: number,
  q: number,
  stateAtMs: number | null,
  targetAtMs: number
): number {
  if (stateAtMs === null) return variance;
  if (targetAtMs < stateAtMs) throw new RangeError("state updates must follow evidence chronology");
  return variance + q * ((targetAtMs - stateAtMs) / DAY_MS);
}
