function newRequestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function freezeAssistantRequest(question, conversation, preferences, now = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const history = conversation.slice(-3).map(({ question, result }) => Object.freeze({
    question,
    result: Object.freeze({ analysis: result.analysis, deliverable: "", nextStep: "" })
  }));
  return Object.freeze({
    question, history: Object.freeze(history), localDate: date,
    timezoneOffsetMinutes: -now.getTimezoneOffset(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    consentUserId: preferences.userId, requestId: newRequestId(),
    consentToResearch: preferences.research, recordGrowthEvidence: preferences.recordGrowth,
    personalGrowth: preferences.personalGrowth === true,
    ...(preferences.selectedPractice ? { selectedPractice: Object.freeze({ ...preferences.selectedPractice }) } : {}),
    researchGrantAt: preferences.research ? preferences.researchGrantAt : undefined
  });
}

export function canRetryAssistantRequest(request, receipt, preferences) {
  return receipt?.receiptState === "not_found" && !preferences.receiptOnly &&
    request.consentUserId === preferences.userId && preferences.ai &&
    (!request.consentToResearch || (preferences.research && request.researchGrantAt === preferences.researchGrantAt)) &&
    (!request.recordGrowthEvidence || preferences.recordGrowth) && (!request.personalGrowth || preferences.personalGrowth === true);
}

export function assistantErrorMessage(error) {
  return typeof error?.message === "string" ? error.message : String(error);
}
