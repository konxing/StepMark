function freezeChatRequest(input, now = new Date()) {
  const localDate = [
    now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")
  ].join("-");
  let timeZone;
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
    ...(input.selectedPractice ? { selectedPractice: { ...input.selectedPractice } } : {}),
    history: boundedChatHistory(input.history)
  };
}

function boundedChatHistory(messages) {
  let remaining = 96000;
  const history = [];
  for (const item of messages.slice(-128).reverse()) {
    if (item.excludeFromContext || item.id?.endsWith(":receipt")) continue;
    const text = (item.modelText ?? item.text).trim().slice(0, 16000).replace(/[\uD800-\uDBFF]$/u, "");
    if (!text) continue;
    if (text.length > remaining) break;
    remaining -= text.length;
    history.unshift({ role: item.role, text });
  }
  return history;
}

function permitsOriginalRequest(pending, data, researchGrantAt) {
  return !pending.receiptOnly && pending.body.consentUserId === data.chatConsentUser && data.chatConsent &&
    (!pending.body.consentToResearch || (data.researchConsent && pending.body.researchGrantAt === researchGrantAt)) &&
    (!pending.body.recordGrowthEvidence || data.recordGrowthEvidence) && (!pending.body.personalGrowthContext || data.personalGrowth === true);
}

module.exports = { freezeChatRequest, permitsOriginalRequest, boundedChatHistory };
