/** First run at startup. A failed run gets its own retry interval. */
export function periodicMaintenance({ run, intervalMs, retryMs = intervalMs, onError, now = Date.now }) {
  let nextRunAt = 0;
  return async () => {
    if (now() < nextRunAt) return;
    try {
      const result = await run();
      nextRunAt = now() + intervalMs;
      return result;
    } catch (error) {
      nextRunAt = now() + retryMs;
      onError(error);
    }
  };
}
