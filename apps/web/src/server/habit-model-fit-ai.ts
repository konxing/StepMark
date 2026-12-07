import { z } from "zod";
import {
  clampAdaptationRequest,
  constrainRateProposal,
  type AdaptationVerdict,
  type HabitRateProposal,
  type HabitTrainingSummary
} from "@stepmark/core";
import { callAiJson, resolveAiProvider } from "./ai-gateway";

const proposalSchema = z
  .object({
    alpha: z.number().min(0.02).max(0.35).nullish(),
    beta: z.number().min(0.02).max(0.35).nullish(),
    rho: z.number().min(0.02).max(0.35).nullish()
  })
  .strict();

export function parseHabitRateProposal(raw: unknown): HabitRateProposal {
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success) throw new Error("INVALID_AI_HABIT_RATE_PROPOSAL");
  return Object.fromEntries(
    Object.entries(parsed.data).filter((entry): entry is [string, number] => {
      return typeof entry[1] === "number";
    })
  );
}

export const HABIT_ADAPTATION_PROMPT_VERSION = "habit-adaptation-v3";

const adaptationSchema = z
  .object({
    refit: z.boolean(),
    targetKeys: z.array(z.string()).max(3).optional(),
    priorLayer: z.string().optional(),
    evidenceWeight: z.string().optional(),
    searchRadius: z.number().optional(),
    strategy: z.string().optional(),
    candidateModelCode: z.string().nullable().optional(),
    rationale: z.string().max(300).optional()
  })
  .loose();

export type AdaptationFeedback = {
  recent: readonly {
    decision: string;
    reason: string;
    testThroughMs: number;
    candidateLoss: number | null;
    incumbentLoss: number | null;
    naiveLoss: number | null;
  }[];
};

/**
 * One AI call returns both bounded numeric candidates and a bounded adaptation
 * request. Every field passes through core clamping before use or storage.
 * `feedback` carries aggregated results of already-closed windows only.
 */
export async function proposeHabitModelAdaptation(input: {
  summary: HabitTrainingSummary;
  availableModels: readonly string[];
  feedback?: AdaptationFeedback;
  signal?: AbortSignal;
  admission?: import("./ai-gateway").AiAdmission;
  beforeSend?: () => Promise<void>;
}): Promise<{
  rates: HabitRateProposal;
  verdict: AdaptationVerdict;
  modelId: string;
  promptVersion: string;
  durationMs: number;
}> {
  const provider = resolveAiProvider("habit");
  const startedAt = Date.now();
  const raw = await callAiJson(provider, {
    admission: input.admission,
    beforeSend: input.beforeSend,
    timeoutMs: 10_000,
    maxTokens: 360,
    maxResponseBytes: 5_000,
    disableThinking: true,
    ...(input.signal ? { signal: input.signal } : {}),
    messages: [
      {
        role: "system",
        content: `You diagnose a personal habit model and return exactly one JSON object:
{"rates":{"alpha":number|null,"beta":number|null,"rho":number|null},"adaptation":{"refit":boolean,"targetKeys":["alpha"|"beta"|"rho"],"priorLayer":"global"|"user","evidenceWeight":"conservative"|"balanced"|"personal","searchRadius":number,"strategy":"coarse"|"fine","candidateModelCode":string|null,"rationale":string}}.
The user message contains only training counts, aggregate changes and the current and math rates.
alpha controls reinforcement; beta controls decline; rho controls recovery.
Rates must stay within 0.02..0.35 and never exceed searchRadius away from that key's math value.
Use null for unsupported keys or to let the server derive a candidate from a requested grid adjustment.
Set refit false when evidence is thin or inconsistent. targetKeys must be selected from summary.rates.
searchRadius is the maximum absolute change from the math value (0..0.05). candidateModelCode must be
one of allowedModels or null. Adaptation requests are checked, backtested and may be rejected by the
backend; they never write parameters directly. Prefer null over guessing. No markdown or prose.`
      },
      {
        role: "user",
        content: JSON.stringify({
          summary: {
            observationDays: input.summary.observationDays,
            ratingCounts: input.summary.ratingCounts,
            rates: input.summary.rates.map(
              ({ key, transition, current, math, comparableNextRatings, meanNextChange }) => ({
                key,
                transition,
                current,
                math,
                comparableNextRatings,
                meanNextChange
              })
            )
          },
          allowedModels: input.availableModels,
          // Closed-window diagnostics: no current holdout labels or raw text.
          ...(input.feedback ? { feedback: input.feedback } : {})
        })
      }
    ]
  });
  const parsed = adaptationSchema.safeParse(
    raw && typeof raw === "object" ? (raw as { adaptation?: unknown }).adaptation : undefined
  );
  if (!parsed.success) throw new Error("INVALID_AI_HABIT_ADAPTATION");
  const verdict = clampAdaptationRequest(parsed.data, {
    fittedKeys: input.summary.rates.map((row) => row.key),
    availableModels: input.availableModels
  });
  let rates: HabitRateProposal = {};
  const rawRates = (raw as { rates?: unknown }).rates;
  try {
    if (rawRates && typeof rawRates === "object") rates = parseHabitRateProposal(rawRates);
  } catch {
    rates = {};
  }
  if (!verdict.request.refit) rates = {};
  rates = constrainRateProposal(rates, {
    targetKeys: verdict.request.targetKeys,
    mathRates: Object.fromEntries(input.summary.rates.map(({ key, math }) => [key, math])),
    searchRadius: verdict.request.searchRadius
  });
  return {
    rates,
    verdict,
    modelId: provider.model,
    promptVersion: HABIT_ADAPTATION_PROMPT_VERSION,
    durationMs: Math.max(0, Date.now() - startedAt)
  };
}
