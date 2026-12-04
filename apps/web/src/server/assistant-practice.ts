import { randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { AssistantRequest } from "./assistant-request";
import { assistantMessageDigest } from "./assistant-command";
import { titleGrounded } from "./assistant-goal-command";
import { growthPracticePlan, practicePredictionOutcome } from "./growth-practice";
import { readPracticePrediction } from "./growth-practice-store";
import { canGroundWorkEvidence, groundedWorkSource } from "./work-evidence";
import type { AssistantResearchAuthorization } from "./research/assistant-research-authorization";

const reference = z.strictObject({ id: z.uuid(), revision: z.int().min(0).max(2_147_483_646) });
const quote = z.string().trim().min(3).max(360);
const suggestion = z.strictObject({ op: z.literal("suggest"), basisQuote: quote, plan: growthPracticePlan });
const feedback = z.strictObject({
  op: z.literal("feedback"), practice: reference, quote,
  assistanceQuote: quote.optional(), reflection: z.string().trim().max(240).optional(),
  predictionResolution: practicePredictionOutcome.optional()
});
const action = z.discriminatedUnion("op", [suggestion, feedback]);

const reportAssistance = z.enum(["unknown", "independent_claimed", "ai_assisted", "tool_assisted", "delegated"]);
const proofSchema = z.strictObject({
  id: z.uuid(), expiresAt: z.int().positive(), action, assistance: reportAssistance, evidence: reference.optional(),
  researchAuthorization: z.strictObject({
    authorizedAtMs: z.int().positive(), goalRevisions: z.array(reference).max(12), persistentGrantAtMs: z.int().positive().optional()
  }).optional()
});
export type PracticeProof = z.output<typeof proofSchema>;

export const confirmPracticeRequest = z.strictObject({
  confirmPractice: z.literal(true), requestId: z.uuid(), consentUserId: z.uuid(), consentToAI: z.literal(true),
  proof: z.string().min(40).max(12000), complete: z.boolean().optional(), editedPlan: growthPracticePlan.optional()
});

const practiceSelect = { id: true, revision: true, dimension: true, title: true,
  nextAction: true, successCriteria: true, prediction: true, completedAt: true } as const;
type PracticeRow = Prisma.GrowthPracticeGetPayload<{ select: typeof practiceSelect }>;

const topicSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

export function rankPracticesForMessage<T extends { id: string; title: string }>(rows: T[], message: string): T[] {
  const text = message.toLowerCase();
  const words = [...new Set([...topicSegmenter.segment(text)]
    .filter(({ segment, isWordLike }) => isWordLike && segment.length >= 2)
    .map(({ segment }) => segment))].slice(0, 24);
  return rows.map((row) => {
    const title = row.title.toLowerCase();
    const explicitlyNamed = text.includes(row.id) || titleGrounded(title, text);
    return { row, explicitlyNamed, matches: words.filter((word) => title.includes(word)).length };
  }).filter(({ explicitlyNamed, matches }) => explicitlyNamed || matches > 0)
    // Stable sort preserves the database's updatedAt/id order when relevance ties.
    .sort((a, b) => Number(b.explicitlyNamed) - Number(a.explicitlyNamed) || b.matches - a.matches)
    .map(({ row }) => row);
}

export async function prepareAssistantPractice(
  db: Pick<Prisma.TransactionClient, "growthPractice">, userId: string, body: AssistantRequest
) {
  const selected = body.selectedPractice;
  const allowed = body.practiceScope === "conversation-v1" &&
    !/(?:不要|别|无需|拒绝)(?:再|帮我|给我)?(?:推荐|安排|分析|记录|建议|练习|实践)|\b(?:no practice|do not suggest)\b/iu.test(body.message);
  if (!allowed) return;
  let rows: PracticeRow[] = [];
  if (selected) {
    const item = await db.growthPractice.findFirst({ where: { id: selected.id, revision: selected.revision, userId }, select: practiceSelect });
    if (item) rows = [item];
  } else if (body.personalGrowthContext) {
    const recent = await db.growthPractice.findMany({ where: { userId, completedAt: null },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: 16, select: practiceSelect });
    rows = rankPracticesForMessage(recent, body.message).slice(0, 3);
  }
  const candidates = rows.map(({ id, revision, dimension, title, nextAction, successCriteria, prediction, completedAt }) => {
    const forecast = readPracticePrediction(prediction);
    return { id, revision, dimension, title: title.slice(0, 100), nextAction: nextAction.slice(0, 120),
      successCriteria: successCriteria.slice(0, 120), completed: completedAt !== null,
      prediction: forecast ? { deadline: forecast.deadline, check: forecast.check.slice(0, 100), settled: forecast.resolution !== null } : null };
  });
  const prompt = { candidates, selectionChanged: Boolean(selected && !candidates.length) };
  while (Buffer.byteLength(JSON.stringify(prompt), "utf8") > 2048) candidates.pop();
  return { candidates, selectionChanged: Boolean(selected && !candidates.length) };
}

export type PracticePrompt = NonNullable<Awaited<ReturnType<typeof prepareAssistantPractice>>>;

function assistanceFromQuote(value?: string): PracticeProof["assistance"] {
  if (!value) return "unknown";
  const affirmative = value.split(/[，,。；;]/u).filter((clause) => !/(?:没有|没|未曾|并未|不用|未用|无(?:任何)?协助|\b(?:without|no|not|never)\b)/iu.test(clause));
  if (affirmative.some((clause) => /(?:让|交给|由).{0,10}(?:AI|模型|别人).{0,7}(?:完成|代写|代做)|代写|代做/iu.test(clause))) return "delegated";
  if (affirmative.some((clause) => /(?:借助|用|通过).{0,10}(?:AI|模型)|(?:AI|模型).{0,6}(?:提示|辅助|修改|查找)/iu.test(clause))) return "ai_assisted";
  if (affirmative.some((clause) => /(?:借助|用|通过).{0,10}(?:工具|计算器|词典|脚本)/iu.test(clause))) return "tool_assisted";
  if (/无(?:任何)?(?:AI|人工)?协助|没(?:有)?(?:用|借助).{0,8}(?:AI|工具)|独立完成|全程自己/iu.test(value)) return "independent_claimed";
  return "unknown";
}

function explicitPrediction(plan: z.output<typeof growthPracticePlan>, message: string, clock?: Pick<AssistantRequest, "timeZone" | "timezoneOffsetMinutes">) {
  const prediction = plan.prediction;
  if (!prediction) return plan;
  const normalized = message.normalize("NFKC");
  const percent = [...normalized.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)].map((match) => Number(match[1]) / 100);
  const deadline = new Date(prediction.deadline);
  let date = prediction.deadline.slice(0, 10);
  let time = prediction.deadline.slice(11, 16);
  if (clock?.timeZone) {
    const parts = new Intl.DateTimeFormat("en", { timeZone: clock.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(deadline);
    const part = (kind: Intl.DateTimeFormatPartTypes) => parts.find(({ type }) => type === kind)?.value;
    date = `${part("year")}-${part("month")}-${part("day")}`;
    time = `${part("hour")}:${part("minute")}`;
  } else if (clock?.timezoneOffsetMinutes !== undefined) {
    const local = new Date(deadline.getTime() - clock.timezoneOffsetMinutes * 60_000).toISOString();
    date = local.slice(0, 10);
    time = local.slice(11, 16);
  }
  const statedTime = new RegExp(`${date}[T\\s]+(\\d{1,2}):(\\d{2})`, "u").exec(normalized);
  const timeMatches = !statedTime || `${statedTime[1]!.padStart(2, "0")}:${statedTime[2]}` === time;
  if (timeMatches && percent.length === 1 && Math.abs(percent[0]! - prediction.probability) < 1e-8 && normalized.includes(date) &&
      message.includes(prediction.event) && message.includes(prediction.check)) return plan;
  const { prediction: _unsupported, ...draft } = plan;
  return draft;
}

export function groundAssistantPractice(raw: unknown, message: string, prompt?: PracticePrompt,
  clock?: Pick<AssistantRequest, "timeZone" | "timezoneOffsetMinutes">) {
  if (!prompt || prompt.selectionChanged || !canGroundWorkEvidence(message)) return null;
  const parsed = action.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  if (item.op === "suggest") {
    // A request for practice can be a question. It is a planning anchor only.
    if (!message.includes(item.basisQuote)) return null;
    return { action: { ...item, plan: explicitPrediction(item.plan, message, clock) }, assistance: "unknown" } as const;
  }
  const candidate = prompt.candidates.find(({ id, revision }) => id === item.practice.id && revision === item.practice.revision);
  if (!candidate || !groundedWorkSource(message, item.quote, "result")) return null;
  const { assistanceQuote, predictionResolution, ...rest } = item;
  const statedAssistance = assistanceQuote && groundedWorkSource(message, assistanceQuote, "reference") ? assistanceQuote : undefined;
  const groundedResolution = predictionResolution && candidate.prediction &&
    groundedWorkSource(message, predictionResolution.evidence, "result") ? predictionResolution : undefined;
  if (predictionResolution && !groundedResolution) return null;
  return { action: { ...rest, ...(groundedResolution ? { predictionResolution: groundedResolution } : {}) },
    assistance: assistanceFromQuote(statedAssistance) };
}

function signature(payload: string, userId: string, session: string) {
  return assistantMessageDigest(JSON.stringify(["assistant-practice-v1", userId, session, payload]));
}

export function issuePracticeProof(grounded: NonNullable<ReturnType<typeof groundAssistantPractice>>, userId: string, session: string,
  evidence?: z.output<typeof reference>, researchAuthorization?: AssistantResearchAuthorization) {
  const data: PracticeProof = { ...grounded, id: randomUUID(), expiresAt: Date.now() + 86_400_000,
    ...(grounded.action.op === "feedback" && evidence ? { evidence } : {}),
    ...(researchAuthorization ? { researchAuthorization: { ...researchAuthorization, goalRevisions: [...researchAuthorization.goalRevisions] } } : {}) };
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return { ...data, proof: `${payload}.${signature(payload, userId, session)}` };
}

export function verifyPracticeProof(value: string, userId: string, session: string) {
  const [payload, mac, extra] = value.split(".");
  if (!payload || !mac || extra !== undefined || !/^[a-f\d]{64}$/u.test(mac) ||
      !timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(signature(payload, userId, session), "hex"))) return null;
  try {
    const data = proofSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
    return data.expiresAt > Date.now() ? data : null;
  } catch { return null; }
}
