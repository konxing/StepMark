const coachingStyles = [
  { value: "", label: "不指定" },
  { value: "concise", label: "先说结论" },
  { value: "steps", label: "分步建议" },
  { value: "questions", label: "提问引导" }
];

function coachingStyleFor(value) {
  return coachingStyles.some(item => item.value === value) ? value : "";
}

function freezeChatRequest(input, now = new Date()) {
  const localDate = [
    now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")
  ].join("-");
  let timeZone;
  const historyRefs = [];
  const history = boundedChatHistory(input.history, historyRefs);
  const coachingStyle = input.personalGrowth && coachingStyleFor(input.coachingStyle);
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* Offset remains available. */ }
  return {
    requestId: input.requestId, message: input.message, localDate, responseMode: "conversation", stream: true,
    ...(timeZone ? { timeZone } : {}), timezoneOffsetMinutes: -now.getTimezoneOffset(),
    consentToAI: true, consentUserId: input.userId, includeGoalContext: true,
    ...(input.selectedGoalId ? { selectedGoalId: input.selectedGoalId } : {}),
    consentToResearch: input.researchConsent === true,
    ...(input.researchConsent && input.researchGrantAt ? { researchGrantAt: input.researchGrantAt } : {}),
    recordGrowthEvidence: input.recordGrowthEvidence === true,
    ...(input.recordGrowthEvidence ? { growthEvidenceScope: "history-v1" } : {}),
    practiceScope: "conversation-v1",
    ...(input.personalGrowth ? { personalGrowthContext: "summary-v1" } : {}),
    ...(coachingStyle ? { coachingStyle } : {}),
    ...(input.selectedPractice ? { selectedPractice: { ...input.selectedPractice } } : {}),
    history, ...(historyRefs.length ? { historyRefs } : {})
  };
}

function boundedChatHistory(messages, refs) {
  let remaining = 96000;
  const history = [];
  for (const item of messages.slice(-128).reverse()) {
    if (item.excludeFromContext || item.id?.endsWith(":receipt")) continue;
    const text = (item.modelText ?? item.text).trim().slice(0, 16000).replace(/[\uD800-\uDBFF]$/u, "");
    if (!text) continue;
    if (text.length > remaining) break;
    remaining -= text.length;
    history.unshift({ role: item.role, text });
    if (refs && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.requestId) &&
        (item.role === "user" || item.role === "assistant")) {
      refs.unshift(item.requestId + ":" + item.role);
    }
  }
  return history;
}

function permitsOriginalRequest(pending, data, researchGrantAt) {
  return !pending.receiptOnly && pending.body.consentUserId === data.chatConsentUser && data.chatConsent &&
    (!pending.body.consentToResearch || (data.researchConsent && pending.body.researchGrantAt === researchGrantAt)) &&
    (!pending.body.recordGrowthEvidence || data.recordGrowthEvidence) && (!pending.body.personalGrowthContext || data.personalGrowth === true) &&
    (!pending.body.coachingStyle || pending.body.coachingStyle === data.coachingStyle);
}

function goalPrompt(title) {
  return `聊聊我的目标「${title}」：现在的进展和下一步。`;
}

function withoutGoalPrefill({ chatInput, selectedGoalId, selectedGoalTitle }) {
  return selectedGoalId && selectedGoalTitle && chatInput === goalPrompt(selectedGoalTitle) ? "" : chatInput;
}

module.exports = { freezeChatRequest, permitsOriginalRequest, boundedChatHistory, goalPrompt, withoutGoalPrefill, coachingStyles, coachingStyleFor };
