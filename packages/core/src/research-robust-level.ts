/**
 * One-step diary replay only. Scalar random walk with an optional WoLF-IMQ
 * observation weight (Duran-Martin et al., ICML 2024, eq. 17).
 * Units of variance are R, so no absolute noise or interval is inferred.
 * Choose Q/R so the ordinary daily steady-state update matches EWMA(0.3).
 */
const gain = 0.3;
export const levelReplayPolicy = Object.freeze({
  version: "diary-local-level-1", initialPosterior: gain,
  processPerDay: gain ** 2 / (1 - gain), imqScale: 25
});

type DiaryPoint = Readonly<{ day: number; score: number }>;

/** Index i is the forecast immediately AFTER observing row i. Neither the
 * date nor the value of row i+1 is needed. Missing days are not outcomes. */
export function replayDiaryLevel(history: readonly DiaryPoint[]) {
  const policy = levelReplayPolicy;
  type State = { mean: number; variance: number };
  const advance = (state: State, days: number, value: number, robust: boolean) => {
    const prior = state.variance + policy.processPerDay * days;
    const residual = value - state.mean;
    // W^2 multiplies precision. In scalar form the effective R is 1/W^2.
    const noise = robust ? 1 + (residual / policy.imqScale) ** 2 : 1;
    const k = prior / (prior + noise);
    return { mean: state.mean + k * residual, variance: k * noise };
  };
  let ordinary: State;
  let robust: State;
  return history.map(({ day, score }, i) => {
    const previous = history[i - 1];
    if (!Number.isSafeInteger(day) || (previous && day <= previous.day) ||
        !Number.isFinite(score) || score < 0 || score > 100) throw new RangeError("INVALID_DIARY");
    if (!previous) {
      ordinary = robust = { mean: score, variance: policy.initialPosterior };
    } else {
      ordinary = advance(ordinary, day - previous.day, score, false);
      robust = advance(robust, day - previous.day, score, true);
    }
    return { kalman: ordinary.mean, wolf: robust.mean };
  });
}
