import { z } from "zod";
import { callAiJson, resolveAiProvider } from "../ai-gateway";
import {
  validateResearchPlan,
  type ResearchPlan,
  type ResearchPlanInput
} from "./research-capabilities";

export const RESEARCH_AI_PROMPT_VERSION = "research-plan-v1";

const responseSchema = z
  .object({
    modelCode: z.string().min(1).max(160),
    mode: z.enum(["volatility", "measurement"]),
    stage: z.literal("select"),
    rationale: z.string().trim().min(1).max(500)
  })
  .strict();

export type AiResearchPlan = ResearchPlan &
  Readonly<{
    adoptionAllowed: false;
    providerModel: string;
    promptVersion: typeof RESEARCH_AI_PROMPT_VERSION;
    durationMs: number;
  }>;

export function parseAiResearchPlan(
  raw: unknown,
  input: ResearchPlanInput
): ResearchPlan & { adoptionAllowed: false } {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new Error("INVALID_AI_RESEARCH_PLAN");
  const selected = validateResearchPlan(parsed.data, input);
  return { ...parsed.data, adoptionAllowed: selected.adoptionAllowed };
}

export async function proposeAiResearchPlan(
  input: ResearchPlanInput,
  signal?: AbortSignal,
  admission?: import("../ai-gateway").AiAdmission
): Promise<AiResearchPlan> {
  const provider = resolveAiProvider("habit");
  const startedAt = Date.now();
  const raw = await callAiJson(provider, {
    admission,
    timeoutMs: 10_000,
    maxTokens: 240,
    maxResponseBytes: 4_000,
    disableThinking: true,
    ...(signal ? { signal } : {}),
    messages: [
      {
        role: "system",
        content: `You are StepMark's research-model planner. Return exactly one JSON object:
{"modelCode":string,"mode":"volatility"|"measurement","stage":"select","rationale":string}.
Choose only a modelCode/mode pair present in allowedCapabilities and matching the requested jobType.
Never choose pending or unadvertised models, never request adoption, and never invent parameters.
The input contains no raw user text. This is a bounded proposal; the server revalidates every field.`
      },
      {
        role: "user",
        content: JSON.stringify({
          jobType: input.jobType,
          localModelCode: input.modelCode,
          abilityCode: input.abilityCode,
          allowedCapabilities: input.capabilities.map((capability) => ({
            modelCode: capability.modelCode,
            modelVersion: capability.modelVersion,
            mode: capability.mode,
            stages: capability.stages,
            researchStatus: capability.status,
            adoptionAllowed: capability.adoptionAllowed
          }))
        })
      }
    ]
  });
  const plan = parseAiResearchPlan(raw, input);
  return {
    ...plan,
    providerModel: provider.model,
    promptVersion: RESEARCH_AI_PROMPT_VERSION,
    durationMs: Math.max(0, Date.now() - startedAt)
  };
}
