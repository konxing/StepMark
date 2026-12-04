import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canGroundWorkEvidence } from "../src/server/work-evidence";
import { growthEvidencePromptView } from "../src/server/work-evidence-candidates";
import type { GrowthCandidate } from "../src/server/work-evidence-proposal";

type SourceSession = { session_id: string; user_id: string; session_index: number; timestamp: string;
  messages: { role: string; content: string }[] };
type Probe = { probe_id: string; user_id: string; split: string; query: string;
  visible_history_scope: { user_id: string; max_session_index: number } };
type Gold = { probe_id: string; user_id: string; gold_evidence_session_ids: string[] };
type Row = Parameters<typeof growthEvidencePromptView>[0][number];

const directory = process.argv[2];
assert.ok(directory, "Usage: node --import tsx scripts/validate-v370-retrieval.ts <local-data-dir>");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const hashes: Record<string, string> = {};
function load<T>(name: string, expected: string): T[] {
  const path = join(directory!, name);
  assert.ok(statSync(path).size <= 16 * 1024 * 1024, "unexpected source size");
  const bytes = readFileSync(path);
  hashes[name] = sha(bytes);
  assert.equal(hashes[name], expected, name);
  return bytes.toString("utf8").trim().split(/\r?\n/u).map((line) => {
    assert.ok(line.length <= 200_000, "unexpected source row size");
    return JSON.parse(line) as T;
  });
}

const histories = new Map<string, (Row & { index: number })[]>();
for (const session of load<SourceSession>("m1-food-lifelines.jsonl", "a4d85487ad1e0749406f8ec46a1389cb7d6a231679bd674f78aceabc6ffb29b6")) {
  const createdAt = new Date(session.timestamp);
  const actionQuote = session.messages.filter(({ role }) => role === "user").map(({ content }) => content.trim()).join(" ").slice(0, 180);
  if (!actionQuote || !canGroundWorkEvidence(actionQuote)) continue;
  const row = { id: session.session_id, index: session.session_index, revision: 0, domain: "observation", actionQuote,
    outcomeQuote: null, createdAt, observedOn: null, reportDay: createdAt.toISOString().slice(0, 10),
    modelId: "offline-habit-bench", abilityCode: null, taskId: null };
  const history = histories.get(session.user_id) ?? [];
  history.push(row);
  histories.set(session.user_id, history);
}
for (const history of histories.values()) {
  history.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id, "en"));
}
const probes = load<Probe>("m1-food-probes.jsonl", "4c3abe796a55bd8b9230a3fa020c26265e430010ef798d9d4629043ac5ea381a");
const gold = new Map(load<Gold>("m1-food-gold.jsonl", "47586c562fb0286424804e1e6350c194656a8e999f46edfda3cb07c70493ba9f")
  .map((row) => [row.probe_id, row]));
const seed = "stepmark-v370-food-test-96-v1";
const questions = probes.filter(({ split }) => split === "test").flatMap((probe) => {
  const label = gold.get(probe.probe_id);
  const history = histories.get(probe.user_id)?.filter(({ index }) => index <= probe.visible_history_scope.max_session_index) ?? [];
  if (label?.user_id !== probe.user_id || probe.visible_history_scope.user_id !== probe.user_id ||
      !label.gold_evidence_session_ids.length || !label.gold_evidence_session_ids.every((id) => history.some((row) => row.id === id))) return [];
  return [{ probe, history, support: new Set(label.gold_evidence_session_ids), order: sha(seed + ":" + probe.probe_id) }];
}).sort((a, b) => a.order.localeCompare(b.order, "en"));
const picked = questions.slice(0, 96);
assert.equal(picked.length, 96, "requires 96 independently labeled test probes");

// Reproduce the base revision's ordering and prompt view on exactly the same projected rows.
function legacy(pool: Row[], message: string): GrowthCandidate[] {
  const terms = [...new Set([...new Intl.Segmenter("zh", { granularity: "word" }).segment(message.toLowerCase())]
    .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2).map(({ segment }) => segment))].slice(0, 32);
  const ranked = pool.slice(4).map((row, index) => ({ row, index,
    count: terms.filter((term) => row.actionQuote.toLowerCase().includes(term)).length }))
    .sort((a, b) => b.count - a.count || a.index - b.index);
  return [...pool.slice(0, 4), ...ranked.map(({ row }) => row)].filter(({ actionQuote }) => canGroundWorkEvidence(actionQuote))
    .slice(0, 12).map((row) => ({
      id: row.id, revision: row.revision, domain: row.domain, actionQuote: row.actionQuote, outcomeRecorded: false,
      observedOn: null, reportDay: row.reportDay, createdAt: row.createdAt.toISOString(), modelId: row.modelId, source: "user_report"
    }));
}
const modes = {
  baseline: (rows: Row[], query: string) => legacy(rows.slice(0, 64), query),
  current: (rows: Row[], query: string) => growthEvidencePromptView(rows.slice(0, 1024), query)
};
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]!;
const searchStats = (run: (typeof modes)["baseline"]) => {
  const samples = picked.map(({ probe, history, support }) => {
    const start = performance.now();
    const candidates = run(history, probe.query);
    const elapsed = performance.now() - start;
    const index = candidates.findIndex(({ id }) => support.has(id));
    const hits = candidates.filter(({ id }) => support.has(id)).length;
    return { elapsed, hit: Number(index >= 0), rr: index < 0 ? 0 : 1 / (index + 1),
      coverage: hits / support.size, bytes: Buffer.byteLength(JSON.stringify(candidates), "utf8"), candidates: candidates.length };
  });
  const avg = (key: keyof typeof samples[number]) => samples.reduce((sum, sample) => sum + sample[key], 0) / samples.length;
  return { samples, metrics: { recallAt12: avg("hit"), mrr: avg("rr"), supportCoverageAt12: avg("coverage"),
    p50RankMs: percentile(samples.map(({ elapsed }) => elapsed), .5), p95RankMs: percentile(samples.map(({ elapsed }) => elapsed), .95),
    meanBytes: avg("bytes"), p95Bytes: percentile(samples.map(({ bytes }) => bytes), .95),
    maxBytes: Math.max(...samples.map(({ bytes }) => bytes)), maxCandidates: Math.max(...samples.map(({ candidates }) => candidates)) } };
};

function userClusterIntervals(legacy: ReturnType<typeof searchStats>, updated: ReturnType<typeof searchStats>) {
  const grouped = new Map<string, { hit: number; rr: number; count: number }>();
  for (const [index, { probe }] of picked.entries()) {
    const sums = grouped.get(probe.user_id) ?? { hit: 0, rr: 0, count: 0 };
    sums.hit += updated.samples[index]!.hit - legacy.samples[index]!.hit;
    sums.rr += updated.samples[index]!.rr - legacy.samples[index]!.rr;
    sums.count++;
    grouped.set(probe.user_id, sums);
  }
  const users = [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b, "en")).map(([, sums]) => sums);
  const hitDiffs: number[] = [];
  const rrDiffs: number[] = [];
  for (let iteration = 0; iteration < 1000; iteration++) {
    let hit = 0;
    let rr = 0;
    let count = 0;
    for (let draw = 0; draw < users.length; draw++) {
      const index = Number.parseInt(sha(`${seed}:interval:${iteration}:${draw}`).slice(0, 8), 16) % users.length;
      const user = users[index]!;
      hit += user.hit;
      rr += user.rr;
      count += user.count;
    }
    hitDiffs.push(hit / count);
    rrDiffs.push(rr / count);
  }
  return { resamples: 1000, recallAt12: [percentile(hitDiffs, .025), percentile(hitDiffs, .975)],
    mrr: [percentile(rrDiffs, .025), percentile(rrDiffs, .975)] };
}

for (const { probe, history } of picked.slice(0, 8)) {
  modes.baseline(history, probe.query);
  modes.current(history, probe.query);
}
const memoryBefore = process.memoryUsage();
const baseline = searchStats(modes.baseline);
const current = searchStats(modes.current);
const memoryAfter = process.memoryUsage();
assert.ok(current.metrics.maxBytes <= 8192 && current.metrics.maxCandidates <= 12);
console.log(JSON.stringify({
  source: "HABIT-Bench Food", seed, hashes, cut: "upstream test and visible_history_scope; all gold IDs visible",
  sourceTestProbes: probes.filter(({ split }) => split === "test").length, eligibleProbes: questions.length, selected: picked.length,
  personGroups: new Set(picked.map(({ probe }) => probe.user_id)).size, selectedSha256: sha(picked.map(({ probe }) => probe.probe_id).join("\n")),
  historyMin: Math.min(...picked.map(({ history }) => history.length)), historyMax: Math.max(...picked.map(({ history }) => history.length)),
  samplesWithSupportOutside64: picked.filter(({ history, support }) => history.slice(64).some(({ id }) => support.has(id))).length,
  baseline: baseline.metrics, current: current.metrics, currentMinusBaselineUserClusterCI95: userClusterIntervals(baseline, current),
  memoryBefore, memoryAfter, node: process.version, apiCalls: 0
}, null, 2));
