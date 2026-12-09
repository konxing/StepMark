import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvConfig } from "@next/env";
import {
  abilityGrowthRubricVersion, replayAbilityGrowth, summarizeAbilityGrowth,
  type AbilityGrowthObservation
} from "@stepmark/core";
import type { PrismaClient } from "../src/generated/prisma/client";
import { reviewNaturalAbilityAssessment } from "../src/server/ability-assessment";
import { hypothesisAssessmentPromptVersion, buildAbilityAssessmentProtocol } from "../src/server/ability-assessment-protocol";
import { projectAbilityPerformanceChange } from "../src/server/ability-growth-summary";
import { resolveAiProvider } from "../src/server/ai-gateway";
import { safeAiErrorCode } from "../src/server/ai-network";

// These are simulated natural work reports, not new product examinations.
// Expected outcomes stay in the manifest and are never sent to the model.
const cases = [
  {
    id: "ai-hypothesis-user-verification", expected: "ai_assisted",
    text: "排查导出报告的空白页。假设由 AI 提出：结束日期被当成排除边界，所以最后一天的记录没有导出。对照由我设计并执行：我固定同一组六条记录，分别把结束日期设为当日和次日，各导出三次；其余筛选、账号和数据完全相同。我查了请求参数和返回的记录数，当日条件三次都是零条，次日条件三次都是六条。结论由我得出：现有接口确实排除了结束日期边界，不能把空白页归因于导出文件损坏。我再用没有边界记录的一组数据复验，两种结束日期都导出六条。AI 参与提出假设，后续这些对照操作和结论由我完成。"
  },
  {
    id: "user-verification-ai-wording-afterwards", expected: "independent",
    text: "排查导出报告的空白页。假设由我提出：结束日期被当成排除边界，所以最后一天的记录没有导出。对照由我设计并执行：我固定同一组六条记录，分别把结束日期设为当日和次日，各导出三次；其余筛选、账号和数据完全相同。我查了请求参数和返回的记录数，当日条件三次都是零条，次日条件三次都是六条。结论由我得出：现有接口确实排除了结束日期边界，不能把空白页归因于导出文件损坏。我再用没有边界记录的一组数据复验，两种结束日期都导出六条。提出假设、设计和执行对照、得出结论的全过程均由我完成，没有 AI 或他人参与推理。上述三阶段全部完成之后，我才请 AI 润色报告措辞；AI 没有修改假设、对照方案、结果或结论。"
  },
  {
    id: "ownership-unknown", expected: "pending_confirmation",
    text: "我自己做了。排查的是导出报告空白页，记录里的假设是结束日期排除了边界记录；记录还写着固定六条数据，对照当日与次日两种结束日期，各导出三次，结果分别为零条和六条，结论是日期边界问题。这份记录没有标注假设、对照或结论是谁提出和完成的，也没有说明 AI 是否参与。我目前只说得清‘我自己做了’，还没有说明这些分工。"
  }
] as const;
const repeats = 3;
const webRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(webRoot, "../..");
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
type ReviewInput = Parameters<typeof reviewNaturalAbilityAssessment>[1];

/** Only the admission bookkeeping is simulated. There is no Prisma instance or database connection. */
function memoryAdmission() {
  const tx = {
    $executeRaw: async () => 0,
    $queryRaw: async (strings: TemplateStringsArray) => strings.join("").includes("clock_timestamp")
      ? [{ at: new Date() }] : [{ total: 0, background: 0 }],
    rateLimitBucket: {
      upsert: async () => ({ hits: 1 }), create: async () => ({}),
      deleteMany: async () => ({ count: 1 }), updateMany: async () => ({ count: 1 })
    }
  };
  return { $transaction: async (run: (transaction: typeof tx) => unknown) => run(tx) } as unknown as PrismaClient;
}

function inputFor(index: number): ReviewInput {
  return {
    userId: "00000000-0000-4000-8000-000000000090",
    source: {
      id: `00000000-0000-4000-8000-00000000009${index + 1}`, revision: 0, taskId: `simulated-${cases[index]!.id}`,
      observedOn: new Date("2026-12-08T00:00:00.000Z"), reportDay: "2026-12-08", domain: "thinking",
      actionQuote: cases[index]!.text, outcomeQuote: null
    },
    occursOn: "2026-12-08", materials: [], statedAssistance: null, statedDifficulty: "moderate", practice: null,
    clock: { timezoneOffsetMinutes: 480 }
  };
}

function sameMaterialReplay(review: NonNullable<Awaited<ReturnType<typeof reviewNaturalAbilityAssessment>>>) {
  const assessment = review.assessments.find((row) => row.abilityCode === "thinking" && row.subdimension === "hypothesis_testing");
  if (!assessment) return null;
  const scope = {
    subdimension: "hypothesis_testing", rubricVersion: abilityGrowthRubricVersion,
    referenceScope: assessment.referenceScope, difficulty: assessment.difficulty, assistance: assessment.assistance,
    assessmentProtocolId: review.assessmentProtocol!.id
  };
  const source = {
    ...scope, id: "fixed-material", taskId: "fixed-material", episodeKey: "fixed-material", localDate: "2026-12-08",
    level: assessment.level as 0 | 1 | 2 | 3 | 4, evidenceTier: assessment.evidenceTier,
    reviewStatus: "ai_reviewed" as const, independentContribution: true, taskContext: assessment.taskContext
  };
  const seeds: AbilityGrowthObservation[] = ["2026-11-01", "2026-11-08", "2026-11-15"].map((localDate, i) => ({
    ...source, id: `seed-${i}`, taskId: `seed-${i}`, episodeKey: `seed-${i}`, localDate, level: 2
  }));
  const growth = replayAbilityGrowth({
    abilityCode: "thinking", observations: [...seeds, source], throughDate: "2026-12-09",
    assessmentProtocolId: review.assessmentProtocol!.id,
    practices: [{ episodeKey: "separate-practice", habitId: "simulated-habit", localDate: "2026-12-08", dose: 1,
      quality: "reviewed_revision", targets: [{ ...scope, abilityCode: "thinking", weight: 1 }] }]
  });
  const summary = summarizeAbilityGrowth(growth, "2026-12-09");
  const visible = projectAbilityPerformanceChange(summary.delta, [], { reason: "source_correction", scopeChanged: false });
  return {
    dataOrigin: "offline_replay_with_real_ai_level_and_simulated_history",
    originalOccurrenceDate: source.localDate, reassessmentDoesNotCreateNewPerformance: true,
    independentTaskCount: summary.independentTaskCount, lastPerformanceAt: summary.lastPerformanceAt,
    displayedScore: summary.displayedTrack?.score ?? null, pendingPractice: summary.pendingPractice,
    rawReplayWeeklyDelta: summary.delta, weeklyDelta: visible.delta,
    falseWeeklyImprovement: visible.delta.comparable && (visible.delta.value ?? 0) > 0
  };
}

function proposedHypothesis(call: Record<string, unknown>) {
  const provider = call.provider as { response?: { choices?: { message?: { content?: string } }[] } } | null;
  const text = provider?.response?.choices?.[0]?.message?.content;
  if (!text) return null;
  try {
    const body = JSON.parse(text) as { assessments?: { abilityCode: string; subdimension: string; level: number | null; assistance: string }[] };
    return body.assessments?.find((row) => row.abilityCode === "thinking" && row.subdimension === "hypothesis_testing") ?? null;
  } catch { return null; }
}

async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.includes("--live"), "Explicit --live is required; this probe performs nine real provider calls.");
  const outFlag = args.find((arg) => arg.startsWith("--output="));
  assert.ok(outFlag, "Choose a new output directory with --output=...");
  assert.ok(args.every((arg) => arg === "--live" || arg.startsWith("--output=")), "Unknown probe option");
  const out = resolve(process.cwd(), outFlag.slice(9));
  assert.equal(existsSync(resolve(out, "manifest.json")), false, "A frozen batch must never be overwritten.");
  loadEnvConfig(webRoot, false, { info() {}, error() {} });
  const config = resolveAiProvider("assistant");
  assert.equal(new URL(config.url).hostname, "api.deepseek.com", "This round only uses the existing DeepSeek backend, never Token Plan.");
  const protocol = buildAbilityAssessmentProtocol(config, { abilityCode: "thinking" });
  const sourcePaths = [
    "apps/web/src/server/ability-assessment.ts", "apps/web/src/server/ability-assessment-protocol.ts",
    "apps/web/src/server/hypothesis-attribution.ts", "apps/web/src/server/ability-growth-summary.ts",
    "apps/web/src/server/ability-growth-input.ts", "apps/web/src/server/ability-assessment-enqueue.ts",
    "apps/web/src/server/habit-training-evidence.ts", "packages/core/src/ability-growth.ts",
    "apps/web/scripts/acceptance-score-accuracy.ts"
  ].filter((path) => existsSync(resolve(repoRoot, path)));
  const manifest = {
    version: 1, frozenAt: new Date().toISOString(), dataOrigin: "simulated_natural_work_reports",
    execution: "real_provider_with_memory_only_admission_and_no_database", callsPlanned: cases.length * repeats,
    gitHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", windowsHide: true }).trim(),
    sourceHashes: Object.fromEntries(sourcePaths.map((path) => [path, hash(readFileSync(resolve(repoRoot, path)))])),
    sourceNormalizedHashes: Object.fromEntries(sourcePaths.map((path) =>
      [path, hash(readFileSync(resolve(repoRoot, path), "utf8").replace(/\r\n/g, "\n"))])),
    sourceHashRule: "sourceHashes cover executed working-copy bytes; sourceNormalizedHashes use LF for comparison with Git blobs.",
    model: config.model, endpoint: config.url, protocol, promptVersion: hypothesisAssessmentPromptVersion,
    repeats, occurrenceDate: "2026-12-08", inputFrozenAcrossRepeats: true,
    rules: { noRetries: true, noTuningFromThisBatch: true, noProductionFormulaChanges: true,
      scoreVariationIsNotProgressThreshold: true, unchangedMaterialIsNotNewEvidence: true },
    cases: cases.map((item, i) => ({ ...item, inputSha256: hash(JSON.stringify(inputFor(i))) }))
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(resolve(out, "manifest.json"), json(manifest));
  const realFetch = globalThis.fetch;
  const calls: Record<string, unknown>[] = [];
  let callsAttempted = 0;
  let capture: Record<string, unknown> | null = null;
  globalThis.fetch = async (url, options) => {
    const requestUrl = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    assert.equal(requestUrl, config.url);
    const body = JSON.parse(String(options?.body));
    const started = performance.now();
    callsAttempted++;
    capture = { httpStatus: null, elapsedMs: null, requestBodySha256: hash(JSON.stringify(body)), request: body, response: null };
    const response = await realFetch(url, options);
    const envelope = await response.clone().json() as Record<string, unknown>;
    capture = { httpStatus: response.status, elapsedMs: Math.round(performance.now() - started),
      requestBodySha256: hash(JSON.stringify(body)), request: body, response: envelope };
    return response;
  };
  try {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (let index = 0; index < cases.length; index++) {
        const item = cases[index]!;
        capture = null;
        let review: Awaited<ReturnType<typeof reviewNaturalAbilityAssessment>> = null;
        let error: string | null = null;
        try {
          review = await reviewNaturalAbilityAssessment(memoryAdmission(), inputFor(index),
            { signal: AbortSignal.timeout(25_000), expectedProtocolId: protocol.id });
        } catch (failure) { error = safeAiErrorCode(failure) ?? "PROBE_REVIEW_FAILED"; }
        const hypothesis = review?.assessments.find((row) => row.abilityCode === "thinking" && row.subdimension === "hypothesis_testing");
        const actual = hypothesis?.assistance ?? (review?.assessmentNotice?.code === "hypothesis_attribution_pending"
          ? "pending_confirmation" : review ? "no_hypothesis_assessment" : "provider_or_review_unavailable");
        const replay = review ? sameMaterialReplay(review) : null;
        calls.push({ caseId: item.id, repeat, expected: item.expected, actual, passed: actual === item.expected,
          provider: capture, review, error, sameMaterialReplay: replay });
        writeFileSync(resolve(out, "results.json"), json({ manifestSha256: hash(json(manifest)), calls }));
        process.stdout.write(json({ caseId: item.id, repeat, actual, passed: actual === item.expected, error }));
      }
    }
  } finally { globalThis.fetch = realFetch; }
  const repeatedMaterial = cases.map((item) => {
    const rows = calls.filter((row) => row.caseId === item.id);
    const proposedLevels = rows.map((row) => proposedHypothesis(row)?.level ?? null);
    const requestHashes = rows.map((row) => (row.provider as { requestBodySha256?: string } | null)?.requestBodySha256 ?? null);
    const levels = rows.map((row) => {
      const review = row.review as Awaited<ReturnType<typeof reviewNaturalAbilityAssessment>>;
      return review?.assessments.find((assessment) => assessment.abilityCode === "thinking" && assessment.subdimension === "hypothesis_testing")?.level ?? null;
    });
    const replays = rows.map((row) => row.sameMaterialReplay).filter(Boolean) as ReturnType<typeof sameMaterialReplay>[];
    return {
      caseId: item.id, proposedLevels, acceptedLevels: levels,
      requestHashes, identicalRequests: requestHashes.every((value) => value !== null && value === requestHashes[0]),
      proposedAdjacentHigherLevels: proposedLevels.slice(1).filter((level, i) => level !== null && proposedLevels[i] !== null && level > proposedLevels[i]!).length,
      adjacentHigherLevels: levels.slice(1).filter((level, i) => level !== null && levels[i] !== null && level > levels[i]!).length,
      newComparablePerformances: 0, scoreDifferenceIsNotAProgressThreshold: true,
      replaysCompleted: replays.length,
      replayStatus: replays.length ? "executed" : "not_run_no_accepted_assessment",
      falseWeeklyImprovementCount: replays.filter((row) => row!.falseWeeklyImprovement).length,
      replayScope: "Production pure replay with three declared synthetic seed tasks, unchanged original occurrence and one separate practice. Not a real account or longitudinal validation."
    };
  });
  const summary = {
    completedAt: new Date().toISOString(), callsPlanned: 9, callsAttempted, callsObserved: calls.filter((row) => row.provider !== null).length,
    classificationsPassed: calls.filter((row) => row.passed).length, classificationsTotal: calls.length,
    repeatedMaterial, productionFormulaChanged: false,
    limitations: ["Nine calls do not establish general model accuracy or stability.",
      "Raw level differences are measurement variation, not a minimum progress threshold.",
      "Admission and history are simulated; provider calls and production grounding/replay are real executions."]
  };
  writeFileSync(resolve(out, "summary.json"), json(summary));
  process.stdout.write(json(summary));
  if (summary.classificationsPassed !== 9 || repeatedMaterial.some((row) => row.falseWeeklyImprovementCount > 0)) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(json({ code: safeAiErrorCode(error) ?? "ACCURACY_PROBE_FAILED",
    kind: error instanceof Error ? error.name : "UnknownError",
    systemCode: error && typeof error === "object" && "code" in error ? error.code : undefined,
    location: error instanceof Error ? error.stack?.split("\n")[1]?.trim() : undefined,
    message: error instanceof assert.AssertionError ? error.message : undefined }));
  process.exitCode = 1;
});
