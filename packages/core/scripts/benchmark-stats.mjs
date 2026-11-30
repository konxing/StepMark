export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("percentile requires a non-empty array");
  }
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new Error(`invalid percentile: ${p}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function summarizeLatencies(samplesMs) {
  if (!Array.isArray(samplesMs) || samplesMs.length === 0) {
    throw new Error("latency summary requires at least one sample");
  }
  const total = samplesMs.reduce((sum, value) => sum + value, 0);
  return {
    count: samplesMs.length,
    minMs: Math.round(Math.min(...samplesMs)),
    p50Ms: Math.round(percentile(samplesMs, 50)),
    p95Ms: Math.round(percentile(samplesMs, 95)),
    p99Ms: Math.round(percentile(samplesMs, 99)),
    maxMs: Math.round(Math.max(...samplesMs)),
    meanMs: Math.round(total / samplesMs.length),
    totalMs: Math.round(total)
  };
}
