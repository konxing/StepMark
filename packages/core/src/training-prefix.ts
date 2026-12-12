/** Floor 70% of the observed units. Multiplying by 0.7 rounds 90 days
 * down to 62.999… before the floor and moves a training day into the test. */
export function trainingPrefix70(count: number): number {
  if (!Number.isSafeInteger(count) || count < 0 || count > Number.MAX_SAFE_INTEGER / 7)
    throw new RangeError("invalid training population");
  return Math.floor(count * 7 / 10);
}
