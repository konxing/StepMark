const { getAccessToken } = require("./session");
const { freezeChatRequest, permitsOriginalRequest, withoutGoalPrefill, coachingStyleFor } = require("./assistant-send-state");
const { markdownBlocks } = require("../../lib/chat-markdown");
const assistantEndpoint = "/api/v1/assistant";
const activeResearchStatuses = new Set(["PENDING", "CLAIMED"]);
const researchStatusLabels = {
  PENDING: "排队等待",
  CLAIMED: "正在研究",
  DONE: "已完成",
  FAILED: "失败，可在下次对话重试",
  SKIPPED: "未执行",
  CANCELLED: "已取消",
  SUPERSEDED: "已被更新任务替代"
};

function hasActiveResearch(decision) {
  return decision?.outcomes?.some((outcome) =>
    outcome.status === "queued" && activeResearchStatuses.has(outcome.jobStatus || "PENDING")
  ) === true;
}

function researchResultText(summary) {
  if (typeof summary === "string") return summary;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return "";
  if (summary.status === "UNAVAILABLE") return "结果不可用";
  const parts = [];
  const decision = summary.decision;
  const hasDecision = decision && typeof decision === "object" &&
    (decision.decision === "no_action" || decision.available === true);
  if (hasDecision) {
    parts.push(decision.decision === "no_action"
      ? "建议：本次不采取行动"
      : `建议：${typeof decision.selectedCandidateId === "string" ? decision.selectedCandidateId : "已生成"}`);
  }
  if (summary.forecastAvailable === true) parts.push("预测结果已生成");
  const score = summary.score;
  if (score && typeof score === "object" && Number.isInteger(score.targetsScored) && score.targetsScored > 0) {
    parts.push(`已评分 ${score.targetsScored} 个目标`);
    for (const [key, label] of [["meanLogLoss", "平均对数损失"], ["meanBrier", "平均 Brier"], ["meanRps", "平均 RPS"]]) {
      if (Number.isFinite(score[key])) parts.push(`${label} ${score[key].toFixed(3)}`);
    }
  }
  const outcome = summary.outcomeScore;
  const hasOutcome = outcome && typeof outcome === "object" &&
    Number.isInteger(outcome.feedbackCount) && outcome.feedbackCount >= 0 &&
    Number.isInteger(outcome.refusals) && outcome.refusals >= 0;
  if (hasOutcome) {
    parts.push(`反馈 ${outcome.feedbackCount} 条，拒绝 ${outcome.refusals} 次`);
    if (Number.isFinite(outcome.meanProgress)) parts.push(`平均进展 ${outcome.meanProgress.toFixed(3)}`);
    if (Number.isFinite(outcome.meanBurden)) parts.push(`平均负担 ${outcome.meanBurden.toFixed(3)}`);
  }
  if (parts.length === 0 && summary.status === "INSUFFICIENT") {
    const reasons = Array.isArray(summary.reasonCodes)
      ? summary.reasonCodes.filter((reason) => typeof reason === "string").slice(0, 3).join("、")
      : "";
    parts.push(`证据不足${reasons ? `：${reasons}` : ""}`);
  }
  if (summary.transfer === "unknown") parts.push("迁移效果未知");
  if (summary.causalClaim === false && (hasDecision || hasOutcome)) parts.push("不作因果结论");
  return parts.join(" · ");
}

function presentResearchDecision(decision) {
  if (!decision || typeof decision.decisionId !== "string" || !Array.isArray(decision.outcomes)) {
    return null;
  }
  return {
    ...decision,
    outcomes: decision.outcomes.map((outcome) => ({
      ...outcome,
      statusText: outcome.status === "queued"
        ? researchStatusLabels[outcome.jobStatus || "PENDING"] || "状态未知"
        : outcome.status === "rejected"
          ? `未排队：${outcome.status}`
          : outcome.status === "no_action"
            ? "无需后台研究"
            : outcome.status,
      resultText: researchResultText(outcome.resultSummary)
    }))
  };
}

function preferencesKey(userId) {
  return `stepmark:assistant-preferences:v1:${getApp().globalData.apiBase}:${userId}`;
}

function workspaceKey(userId) {
  return `stepmark:assistant-workspace:v1:${getApp().globalData.apiBase}:${userId}`;
}

const stickerLabels = new Map([["highFive", "击掌"], ["starEyes", "星星眼"], ["strength", "加油"], ["trophy", "奖杯"]]);

function stickerFor(key) {
  const label = stickerLabels.get(key);
  return label ? { sticker: { src: `/stickers/${key}.webp`, label } } : {};
}

function restoreChatHistoryMessages(items) {
  const parentMetadata = new Set(items.filter(item => item.role === "assistant" && item.receipt &&
    typeof item.receipt === "object" && !Array.isArray(item.receipt)).map(item => item.turnId || item.id.split(":")[0]));
  return items.filter(item => ["user", "assistant"].includes(item.role) && typeof item.text === "string" &&
    !(item.id.endsWith(":receipt") && parentMetadata.has(item.turnId))).map(item => {
      const metadata = item.receipt && typeof item.receipt === "object" && !Array.isArray(item.receipt) ? item.receipt : null;
      const isReceipt = item.id.endsWith(":receipt");
      // Images are local assets selected only by an allowed receipt key.
      const { sticker: _sticker, ...message } = item;
      return { ...message, requestId: item.turnId || item.id.split(":")[0], isReceipt,
        excludeFromContext: isReceipt, id: "chat-" + item.id.replace(/:/g, "-"),
        receipt: typeof item.receipt === "string" ? item.receipt : typeof metadata?.analysisNotice === "string" ? metadata.analysisNotice : "",
        ...(metadata ? { analysisReceipt: metadata } : {}),
        ...(typeof metadata?.analysisReply === "string" ? { queryAnswer: metadata.analysisReply, queryBlocks: markdownBlocks(metadata.analysisReply) } : {}),
        ...(item.role === "assistant" && !isReceipt ? { blocks: markdownBlocks(item.text), ...stickerFor(metadata?.encouragement) } : {}) };
    });
}

function readPreferences(userId) {
  try {
    const stored = wx.getStorageSync(preferencesKey(userId));
    return {
      chatConsent: stored?.chatConsent === true && stored.scope === "goals-v1",
      recordGrowthEvidence: stored?.recordGrowthEvidence === true && stored.growthEvidenceScope === "history-v1",
      researchConsent: stored?.researchConsent === true && stored.scope === "goals-v1",
      personalGrowth: stored?.personalGrowth === true,
      coachingStyle: coachingStyleFor(stored?.coachingStyle),
      encouragementEnabled: stored?.encouragementEnabled !== false
    };
  } catch {
    return { chatConsent: false, recordGrowthEvidence: false, researchConsent: false, personalGrowth: false,
      coachingStyle: "", encouragementEnabled: true };
  }
}

function updatePreferences(page, preferences) {
  const userId = page.data.chatConsentUser;
  if (!userId) return;

  const next = {
    chatConsent: page.data.chatConsent,
    recordGrowthEvidence: page.data.recordGrowthEvidence,
    researchConsent: page.data.researchConsent,
    personalGrowth: page.data.personalGrowth,
    coachingStyle: page.data.coachingStyle,
    encouragementEnabled: page.data.encouragementEnabled,
    ...preferences
  };
  const keepStatus = preferences.encouragementEnabled !== undefined || preferences.coachingStyle !== undefined;
  page.setData(keepStatus ? next : { ...next, chatStatus: "" });
  if (!next.chatConsent || preferences.researchConsent === false) {
    page.stopResearchPolling();
    page.researchReceiptRequestId = null;
    page.researchReceiptGrantAt = null;
    page.setData({ researchDecision: null });
    page.saveAssistantDraft();
  }
  if (!next.chatConsent || preferences.personalGrowth === false) {
    page.practiceAttempt = null;
    page.setData({ practiceProposal: null, assistantPracticeBusy: false });
  }
  if (!next.chatConsent || preferences.personalGrowth === false || preferences.researchConsent === false) {
    page.setData({ goalPlanProposal: null });
  }
  if (page.pendingChat && !permitsOriginalRequest(page.pendingChat, { ...next, chatConsentUser: userId }, page.researchGrantAt)) {
    page.pendingChat.receiptOnly = true;
  }
  try {
    wx.setStorageSync(preferencesKey(userId), { ...next, scope: "goals-v1", growthEvidenceScope: "history-v1" });
  } catch {
    page.setData({ chatStatusKind: "warning", chatStatus: "未能记住授权设置。当前页面已更新，重新进入时请确认开关状态。" });
  }
}

const assistantHandlers = {
  resetAssistantSession(updatePage = true) {
    this.saveAssistantDraft();
    this.stopGrowthAnalysisPolling();
    this.chatHistoryRead = null;
    this.chatHistoryAccount = null;
    this.chatHistoryCursor = null;
    this.pendingAnalysis = [];
    this.stopDictation?.(true, updatePage);
    this.stopResearchPolling();
    this.activeChatAttempt = null;
    this.activeChatTask?.abort();
    this.activeChatTask = null;
    this.pendingChat = null;
    this.practiceAttempt = null;
    this.goalPlanWrite = null;
    this.workEvidenceRead = null;
    this.researchReceiptRequestId = null;
    this.researchReceiptGrantAt = null;
    this.researchReceiptRead = null;
    this.researchGrantAt = undefined;
    this.chatScrollTop = undefined;
    this.chatReadingHistory = false;
    if (updatePage) this.setData({
      chatPending: false, chatBusy: false, chatInput: "", chatFocus: false, selectedGoalId: "", selectedGoalTitle: "",
      chatStopping: false,
      chatConsent: false, chatConsentUser: "", recordGrowthEvidence: false,
      researchConsent: false, researchBusy: false, researchDecision: null,
      coachingStyle: "", encouragementEnabled: true,
      personalGrowth: false, selectedPractice: null, practiceProposal: null, assistantPracticeBusy: false,
      goalPlanProposal: null, goalPlanBusy: false,
      workEvidenceItems: [], workEvidenceSummary: [], workEvidenceNext: null, workEvidenceBusy: false,
      chatMessages: [], chatBottomId: "", chatHasNewReply: false, chatHistoryMore: false, chatStatus: "",
      consentOpen: false, researchDetailsOpen: false
    });
  },
  async loadChatAvailability() {
    const token = getAccessToken();
    if (!this.data.authenticated || !token) return;

    const check = {};
    this.chatAvailabilityCheck = check;
    this.setData({ chatAvailability: "checking", chatStatus: "" });
    const isCurrent = () => this.chatAvailabilityCheck === check && token === getAccessToken();
    try {
      const status = await this.api(assistantEndpoint, "GET");
      if (!isCurrent()) return;
      if (
        typeof status?.configured !== "boolean" ||
        typeof status.userId !== "string" ||
        !status.userId
      ) {
        throw new Error("Invalid assistant status");
      }
      const preferences = readPreferences(status.userId);
      const research = await this.api("/api/v1/quant/model-ai-consent", "GET").catch(() => null);
      if (!isCurrent()) return;
      if (this.data.chatConsentUser && this.data.chatConsentUser !== status.userId) this.resetAssistantSession();
      this.researchGrantAt = research?.granted === true && typeof research.grantedAt === "string" ? research.grantedAt : undefined;
      const next = {
        ...preferences,
        researchConsent: preferences.researchConsent && this.researchGrantAt !== undefined,
        chatConsentUser: status.userId,
        chatAvailability: status.configured ? "ready" : "unconfigured"
      };
      if (this.pendingChat && (this.pendingChat.token !== token || !permitsOriginalRequest(this.pendingChat, next, this.researchGrantAt))) {
        this.pendingChat.receiptOnly = true;
      }
      this.setData(next);
      if (this.chatHistoryAccount !== status.userId) {
        let saved;
        try { saved = wx.getStorageSync(workspaceKey(status.userId)); } catch { /* The current page remains usable. */ }
        this.pendingAnalysis = Array.isArray(saved?.pendingAnalysis) ? saved.pendingAnalysis : [];
        if (!this.data.chatInput && typeof saved?.draft === "string") this.setData({ chatInput: saved.draft });
        if (saved?.researchReceipt) void this.restoreResearchReceipt(saved.researchReceipt);
        void this.restoreChatHistory();
        this.resumeGrowthAnalysis();
      }
    } catch {
      if (isCurrent()) this.setData({ chatAvailability: "unavailable" });
    }
  },
  onChatInput(e) {
    if (!this.pendingChat && !this.dictation) {
      this.setData({ chatInput: e.detail.value });
      this.saveAssistantDraft();
    }
  },
  saveAssistantDraft() {
    if (!this.data.chatConsentUser) return;
    try { wx.setStorageSync(workspaceKey(this.data.chatConsentUser), {
      draft: withoutGoalPrefill(this.data), pendingAnalysis: this.pendingAnalysis || [],
      researchReceipt: this.researchReceiptRequestId && this.researchReceiptGrantAt
        ? { requestId: this.researchReceiptRequestId, grantAt: this.researchReceiptGrantAt } : null
    }); } catch { /* Draft remains available while this page is open. */ }
  },
  async restoreChatHistory(event) {
    if (this.data.chatBusy || !this.data.chatConsentUser) return;
    const userId = this.data.chatConsentUser;
    const token = getAccessToken();
    const read = {};
    const earlier = event?.currentTarget?.dataset?.earlier === "yes";
    this.chatHistoryRead = read;
    const current = () => this.chatHistoryRead === read && token === getAccessToken() && userId === this.data.chatConsentUser;
    this.setData({ chatHistoryBusy: true });
    try {
      const result = await this.api(`${assistantEndpoint}?view=history${earlier && this.chatHistoryCursor ? "&before=" + encodeURIComponent(this.chatHistoryCursor) : ""}`, "GET");
      if (!current() || result.userId !== userId || !Array.isArray(result.messages)) return;
      const messages = restoreChatHistoryMessages(result.messages);
      this.pendingAnalysis ||= [];
      for (const requestId of result.pendingAnalysisIds || []) {
        if (!this.pendingAnalysis.some(item => item.requestId === requestId)) this.pendingAnalysis.push({ requestId, sourceId: null });
      }
      this.saveAssistantDraft();
      this.resumeGrowthAnalysis();
      this.chatHistoryAccount = userId;
      this.chatHistoryCursor = result.nextCursor || null;
      const merged = new Map(messages.map(item => [item.id, item]));
      for (const item of this.data.chatMessages) merged.set(item.id, { ...merged.get(item.id), ...item });
      const combined = [...merged.values()];
      this.setData({ chatMessages: combined, chatHistoryMore: Boolean(this.chatHistoryCursor),
        ...(!earlier && !this.data.chatBusy ? { chatBottomId: combined.at(-1)?.id || "", chatHasNewReply: false } : {}) });
    } catch {
      if (current()) this.setData({ chatStatusKind: "warning", chatStatus: "暂时无法恢复历史，可稍后重试。" });
    } finally { if (current()) this.setData({ chatHistoryBusy: false }); }
  },
  copyChatReply(event) {
    const item = this.data.chatMessages.find(item => item.id === event.currentTarget.dataset.id);
    if (item) wx.setClipboardData({ data: item.text });
  },
  stopChatGeneration() {
    if (!this.data.chatBusy || !this.activeChatAttempt) return;
    this.activeChatAttempt.stopped = true;
    this.setData({ chatStopping: true, chatStatusKind: "notice", chatStatus: "正在停止生成…" });
    this.activeChatTask?.abort();
  },
  stopGrowthAnalysisPolling() {
    this.growthAnalysisGeneration = (this.growthAnalysisGeneration || 0) + 1;
    for (const run of this.growthAnalysisRuns?.values() || []) {
      run.finishWait?.();
      run.task?.abort();
    }
    this.growthAnalysisRuns = new Map();
  },
  resumeGrowthAnalysis() {
    for (const pending of this.pendingAnalysis || []) void this.pollGrowthAnalysis(pending);
  },
  async pollGrowthAnalysis(pending) {
    this.growthAnalysisRuns ||= new Map();
    if (this.growthAnalysisRuns.has(pending.requestId)) return;
    const run = {};
    this.growthAnalysisRuns.set(pending.requestId, run);
    const generation = this.growthAnalysisGeneration || 0;
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    const researchGranted = this.data.chatConsent && this.data.researchConsent;
    const researchGrantAt = this.researchGrantAt;
    const current = () => generation === (this.growthAnalysisGeneration || 0) &&
      token === getAccessToken() && userId === this.data.chatConsentUser && this.homeAbilityPageVisible !== false;
    const receiptLine = (text, encouragement) => this.setData({ chatMessages: this.data.chatMessages.map(item =>
      item.role === "assistant" && !item.isReceipt && item.requestId === pending.sourceId
        ? { ...item, receipt: text, ...stickerFor(encouragement) } : item) });
    receiptLine("正在整理成长记录…");
    try {
      for (let attempt = 0; attempt < 60 && current(); attempt += 1) {
        await new Promise(resolve => {
          let timer;
          run.finishWait = () => { clearTimeout(timer); run.finishWait = null; resolve(); };
          timer = setTimeout(run.finishWait, Math.min(5000, 1200 + attempt * 250));
        });
        if (!current()) return;
        try {
          const value = await this.api(`${assistantEndpoint}?requestId=${encodeURIComponent(pending.requestId)}`, "GET",
            undefined, true, task => { run.task = task; });
          if (!current() || value.userId !== userId) return;
          if (["failed", "cancelled"].includes(value.receiptState)) {
            this.pendingAnalysis = this.pendingAnalysis.filter(item => item.requestId !== pending.requestId);
            this.saveAssistantDraft();
            receiptLine("成长记录暂未完成，可以继续对话后重试。");
            return;
          }
          const result = value.receipt;
          if (!result) continue;
          pending.sourceId ||= result.conversationRequestId;
          if (researchGranted) this.acceptResearchDecision(pending.requestId, value.decision ?? result.decision,
            { token, userId, grantAt: researchGrantAt });
          this.pendingAnalysis = this.pendingAnalysis.filter(item => item.requestId !== pending.requestId);
          this.saveAssistantDraft();
          const lines = [];
          if (result.change || result.progress) lines.push("习惯记录已更新");
          if (result.goal) lines.push("目标已更新");
          if (result.workEvidenceAdded > 0) lines.push(`已保存 ${result.workEvidenceAdded} 条成长证据`);
          if (result.growthEvidence?.reviewPending) lines.push("能力评价已排队");
          if (result.growthEvidence?.status === "needs_confirmation") lines.push("部分信息待确认");
          const notice = result.analysisNotice || lines.join(" · ");
          if (result.analysisReply && pending.sourceId) this.setData({ chatMessages: this.data.chatMessages.map(item =>
            item.role === "assistant" && item.requestId === pending.sourceId
              ? { ...item, queryAnswer: result.analysisReply, queryBlocks: markdownBlocks(result.analysisReply) } : item) });
          if (pending.sourceId) receiptLine(notice, result.encouragement);
          else if (notice && !this.data.chatMessages.some(item => item.isReceipt && item.requestId === pending.requestId)) {
            this.appendChat("assistant", notice, { isReceipt: true, excludeFromContext: true,
              requestId: pending.requestId, ...stickerFor(result.encouragement) });
          }
          if (result.change || result.progress || result.workEvidenceAdded > 0 || result.growthEvidence?.reviewPending) this.noteAbilityEvidenceChange();
          if (result.change || result.progress) await this.loadHabits();
          if (!current()) return;
          if (result.goal) await this.loadGoals();
          if (!current()) return;
          const habitId = result.change?.habitId || result.progress?.habitId;
          if (habitId && this.data.selectedHabitId === habitId) await this.refreshHabitDetails(habitId);
          if (!current()) return;
          if (result.workEvidenceAdded && this.data.workEvidenceOpen) await this.loadWorkEvidence(0);
          if (this.data.chatConsent && result.practiceProposal && !this.practiceAttempt) this.setData({ practiceProposal: result.practiceProposal });
          if (this.data.chatConsent && result.goalPlanProposal && !this.goalPlanWrite) this.setData({ goalPlanProposal: result.goalPlanProposal });
          return;
        } catch { if (!current()) return; }
      }
      if (current()) receiptLine("成长记录仍在后台整理，重新进入后继续同步。");
    } finally { if (this.growthAnalysisRuns.get(pending.requestId) === run) this.growthAnalysisRuns.delete(pending.requestId); }
  },
  onChatConsent(e) {
    updatePreferences(this, { chatConsent: e.detail.value === true });
  },
  onGrowthEvidenceConsent(e) {
    updatePreferences(this, { recordGrowthEvidence: e.detail.value === true });
  },
  onPersonalGrowthConsent(e) {
    updatePreferences(this, { personalGrowth: e.detail.value === true });
  },
  onEncouragementChange(e) {
    updatePreferences(this, { encouragementEnabled: e.detail.value === true });
  },
  chooseCoachingStyle(event) {
    if (!this.data.chatConsent || !this.data.personalGrowth || this.data.chatBusy) return;
    updatePreferences(this, { coachingStyle: coachingStyleFor(event.currentTarget.dataset.style) });
  },
  prepareGrowthProfile() {
    const data = this.data;
    if (!data.chatConsentUser || !data.chatConsent || !data.personalGrowth || data.chatInput || data.chatBusy ||
      data.chatPending || data.voiceActive || data.selectedGoalId || data.selectedPractice) return;
    this.setData({ chatInput: "看看我的成长画像，结合当前目标、习惯和能力表现，建议今天最值得做的一小步。", chatFocus: true });
    this.saveAssistantDraft();
  },
  clearPracticeSelection() {
    this.setData({ selectedPractice: null });
  },
  dismissPracticeProposal() {
    if (this.data.assistantPracticeBusy) return;
    this.practiceAttempt = null;
    this.setData({ practiceProposal: null });
  },
  async confirmPracticeProposal(event) {
    const proposal = this.data.practiceProposal;
    const userId = this.data.chatConsentUser;
    const token = getAccessToken();
    if (!proposal?.id || !proposal.proof || !this.data.chatConsent || !userId || !token || this.data.assistantPracticeBusy) return;
    const prior = this.practiceAttempt;
    this.practiceAttempt ??= { confirmPractice: true, consentToAI: true, consentUserId: userId,
      requestId: proposal.id, proof: proposal.proof, complete: event.currentTarget.dataset.complete === "yes" };
    const attempted = this.practiceAttempt;
    const current = () => this.practiceAttempt === attempted && token === getAccessToken() && userId === this.data.chatConsentUser;
    this.setData({ assistantPracticeBusy: true });
    try {
      let result;
      if (prior) {
        const recovered = await this.api(`${assistantEndpoint}?requestId=${encodeURIComponent(proposal.id)}`, "GET");
        if (recovered.userId !== userId) return;
        result = recovered.receipt;
      }
      if (!current()) return;
      result ??= await this.api(assistantEndpoint, "POST", attempted);
      if (!current()) return;
      if (!result.practice?.id) throw new Error("暂时无法确认实践已保存。");
      this.appendChat("assistant", result.reply, { excludeFromContext: true, ...stickerFor(result.encouragement) });
      this.practiceAttempt = null;
      this.setData({ assistantPracticeBusy: false, practiceProposal: null, chatStatus: "",
        selectedPractice: { id: result.practice.id, revision: result.practice.revision } });
      if (result.practice.workEvidenceChanged === true) void this.noteAbilityEvidenceChange();
    } catch (error) {
      if (current()) this.setData({ chatStatusKind: "error", chatStatus: error.message || "暂时无法确认实践已保存。" });
    } finally { if (current()) this.setData({ assistantPracticeBusy: false }); }
  },
  async onResearchConsent(e) {
    const granted = e.detail.value === true;
    if (this.data.researchBusy || !this.data.chatConsentUser) return;
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    const current = () => token === getAccessToken() && this.data.chatConsentUser === userId;
    if (!granted) {
      this.stopResearchPolling();
      this.researchReceiptRequestId = null;
      this.researchGrantAt = undefined;
      this.setData({ researchDecision: null });
      updatePreferences(this, { researchConsent: false });
    }
    this.setData({ researchBusy: true, chatStatus: "" });
    try {
      const saved = await this.api("/api/v1/quant/model-ai-consent", "PUT", { granted, consentUserId: userId });
      if (!current()) return;
      if (saved?.granted !== granted || (granted && typeof saved.grantedAt !== "string")) throw new Error("授权状态未确认");
      this.researchGrantAt = granted ? saved.grantedAt : undefined;
      updatePreferences(this, { researchConsent: granted });
    } catch (error) {
      if (current()) this.setData({ chatStatusKind: "error", chatStatus: error.message || "研究授权未能更新，请稍后重试。" });
    } finally {
      if (current()) this.setData({ researchBusy: false });
    }
  },
  appendChat(role, text, metadata = {}) {
    const id = metadata.requestId && !metadata.isReceipt
      ? "chat-" + metadata.requestId + "-" + role
      : "chat-" + Date.now() + "-" + Math.floor(Math.random() * 1000000);
    const follow = role === "user" || !this.chatReadingHistory;
    if (role === "user") this.chatReadingHistory = false;
    this.setData({
      chatMessages: this.data.chatMessages.filter(item => item.id !== id).concat([{ id, role, text,
        ...(role === "assistant" && !metadata.isReceipt ? { blocks: markdownBlocks(text) } : {}), ...metadata }]),
      chatHasNewReply: !follow,
      ...(follow ? { chatBottomId: id } : {})
    });
    return id;
  },
  onChatScroll({ detail: { scrollTop } }) {
    if (scrollTop < this.chatScrollTop) this.chatReadingHistory = true;
    this.chatScrollTop = scrollTop;
  },
  onChatReachedLatest() {
    this.chatReadingHistory = false;
    if (this.data.chatHasNewReply) this.setData({ chatHasNewReply: false });
  },
  scrollToLatestChat() {
    const latest = this.data.chatMessages[this.data.chatMessages.length - 1];
    if (!latest) return;
    this.chatReadingHistory = false;
    this.setData({ chatBottomId: latest.id, chatHasNewReply: false });
  },
  newRequestId() {
    // This is an idempotency identifier, never an authentication credential.
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const v = Math.floor(Math.random() * 16);
      return (c === "x" ? v : (v & 3) | 8).toString(16);
    });
  },
  localCalendarDay() {
    const d = new Date();
    return [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0")
    ].join("-");
  },
  stopResearchPolling() {
    this.researchPollGeneration = (this.researchPollGeneration || 0) + 1;
    this.finishResearchWait?.();
    this.researchPollTask?.abort();
    this.researchPollTask = null;
  },
  acceptResearchDecision(requestId, value, binding) {
    if (binding.token !== getAccessToken() || binding.userId !== this.data.chatConsentUser ||
        !this.data.chatConsent || !this.data.researchConsent || !binding.grantAt || binding.grantAt !== this.researchGrantAt) return;
    const decision = presentResearchDecision(value);
    if (!decision) return;
    this.stopResearchPolling();
    this.researchReceiptRequestId = requestId;
    this.researchReceiptGrantAt = binding.grantAt;
    this.setData({ researchDecision: decision });
    this.saveAssistantDraft();
    if (hasActiveResearch(decision)) void this.pollResearchDecision(requestId, decision.decisionId, binding.token);
  },
  async restoreResearchReceipt(saved) {
    if (!saved?.requestId || !this.data.chatConsent || !this.data.researchConsent || saved.grantAt !== this.researchGrantAt) return;
    this.researchReceiptRequestId = saved.requestId;
    this.researchReceiptGrantAt = saved.grantAt;
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    const read = {};
    this.researchReceiptRead = read;
    try {
      const receipt = await this.api(`${assistantEndpoint}?requestId=${encodeURIComponent(saved.requestId)}`, "GET");
      if (this.researchReceiptRead !== read || receipt.userId !== userId) return;
      this.acceptResearchDecision(saved.requestId, receipt.decision ?? receipt.receipt?.decision,
        { token, userId, grantAt: saved.grantAt });
    } catch { /* Retain the stored receipt for the next authenticated reload. */ }
  },
  async pollResearchDecision(requestId, decisionId, token) {
    const generation = this.researchPollGeneration || 0;
    const userId = this.data.chatConsentUser;
    const grantAt = this.researchGrantAt;
    const current = () =>
      generation === (this.researchPollGeneration || 0) &&
      token === getAccessToken() &&
      userId === this.data.chatConsentUser && this.data.chatConsent && this.data.researchConsent &&
      grantAt === this.researchGrantAt &&
      this.data.researchDecision?.decisionId === decisionId;
    for (let attempt = 0; attempt < 40 && current(); attempt += 1) {
      await new Promise((resolve) => {
        let timer;
        const finish = () => {
          clearTimeout(timer);
          if (this.finishResearchWait === finish) this.finishResearchWait = null;
          resolve();
        };
        this.finishResearchWait = finish;
        timer = setTimeout(finish, Math.min(5000, 1000 + attempt * 250));
      });
      if (!current()) return;
      let task;
      try {
        const receipt = await this.api(`${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`, "GET",
          undefined, true, (started) => { task = started; this.researchPollTask = started; });
        if (!current() || receipt.userId !== userId) return;
        const decision = presentResearchDecision(receipt.decision);
        if (!decision || decision.decisionId !== decisionId) continue;
        this.setData({ researchDecision: decision });
        if (!hasActiveResearch(decision)) {
          this.researchPollTask = null;
          this.stopResearchPolling();
          return;
        }
      } catch {
        if (!current()) return;
      } finally {
        if (this.researchPollTask === task) this.researchPollTask = null;
      }
    }
    if (current()) {
      this.stopResearchPolling();
      this.setData({ chatStatusKind: "notice", chatStatus: "研究仍在后台进行，可在相关记录中查看结果。" });
    }
  },
  async sendChat() {
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    const retry = Boolean(this.pendingChat);
    const message = this.pendingChat?.body.message ?? this.data.chatInput.trim();
    if (
      this.data.chatBusy || this.dictation || this.activeChatAttempt || !this.data.authenticated || !userId || !token ||
      (!retry && (message.length < 1 || this.data.chatAvailability !== "ready" || !this.data.chatConsent))
    ) {
      return;
    }

    if (this.pendingChat && (this.pendingChat.token !== token || this.pendingChat.body.consentUserId !== userId)) {
      this.resetAssistantSession();
      void this.loadChatAvailability();
      return;
    }
    if (!this.pendingChat) {
      const history = this.data.chatMessages;
      this.pendingChat = { token, receiptOnly: false, body: freezeChatRequest({
        message, requestId: this.newRequestId(), userId, history, selectedGoalId: this.data.selectedGoalId,
        researchConsent: this.data.researchConsent, researchGrantAt: this.researchGrantAt,
        recordGrowthEvidence: this.data.recordGrowthEvidence, personalGrowth: this.data.personalGrowth,
        selectedPractice: this.data.selectedPractice, coachingStyle: this.data.coachingStyle
      }) };
    }
    const pending = this.pendingChat;
    const { requestId } = pending.body;
    const attempt = {};
    this.activeChatAttempt = attempt;
    const current = () => this.activeChatAttempt === attempt && token === getAccessToken() &&
      this.data.chatConsentUser === userId;
    const started = (task) => { this.activeChatTask = task; };
    const priorPartial = retry ? [...this.data.chatMessages].reverse().find(item =>
      item.role === "assistant" && !item.isReceipt && item.requestId === requestId) : null;
    let streamedId = priorPartial?.id || null;
    let streamedText = priorPartial?.modelText || "";
    const receive = ({kind, text}) => {
      if (!current() || attempt.stopped || kind !== "delta") return;
      streamedText += text;
      if (!streamedId) streamedId = this.appendChat("assistant", streamedText, { requestId, modelText: streamedText, streaming: true });
      else this.setData({ chatMessages: this.data.chatMessages.map(item => item.id === streamedId
        ? { ...item, text: streamedText, modelText: streamedText, blocks: markdownBlocks(streamedText) } : item),
        ...(!this.chatReadingHistory ? { chatBottomId: streamedId } : { chatHasNewReply: true }) });
    };
    this.setData({
      chatBusy: true,
      chatStopping: false,
      chatStatusKind: "notice",
      chatStatus: "AI 正在回复…",
      chatInput: message,
      chatFocus: false,
      chatPending: true
    });
    if (!retry) this.appendChat("user", message, { requestId });
    try {
      let result;
      if (retry) {
        const recovered = await this.api(`${assistantEndpoint}?requestId=${encodeURIComponent(requestId)}`, "GET",
          undefined, true, started);
        if (!current()) return;
        if (recovered?.userId !== userId) {
          this.resetAssistantSession();
          void this.loadChatAvailability();
          return;
        }
        result = recovered.receipt;
        if (!result && (recovered.receiptState !== "not_found" || !permitsOriginalRequest(pending, this.data, this.researchGrantAt))) {
          pending.receiptOnly = true;
          this.setData({ chatStatusKind: "warning", chatStatus: "原请求的保存状态未确认。可以继续查询回执，或明确发起新请求。" });
          return;
        }
      }
      if (!result) result = await this.api(assistantEndpoint, "POST", pending.body, true, started, receive);
      if (!current()) return;
      if (typeof result.reply !== "string") throw new Error("AI 响应不完整");
      const decision = presentResearchDecision(result.decision);
      if (decision) this.acceptResearchDecision(requestId, result.decision,
        { token, userId, grantAt: pending.body.researchGrantAt });
      const researchVisible = !pending.body.consentToResearch || this.data.researchConsent;
      if (researchVisible && result.practiceProposal && !this.practiceAttempt) {
        const proposal = result.practiceProposal;
        const prediction = proposal.action?.plan?.prediction;
        const resolution = proposal.action?.predictionResolution;
        const predictionText = prediction
          ? `预测事件 ${prediction.event} · ${Math.round(prediction.probability * 100)}% · 到期 ${new Date(prediction.deadline).toLocaleString()} · 核对 ${prediction.check}`
          : resolution ? `核对预测结果 · ${{ occurred: "已发生", did_not_occur: "未发生", unknown: "无法确认" }[resolution.outcome] || "待确认"} · ${resolution.evidence}` : "";
        this.setData({ practiceProposal: { ...proposal, predictionText } });
      }
      if (researchVisible && result.goalPlanProposal && !this.goalPlanWrite) {
        this.setData({ goalPlanProposal: result.goalPlanProposal });
      }
      const followUp = researchVisible && typeof result.followUp === "string" ? result.followUp.trim() : "";
      const lines = [researchVisible ? result.reply : "这条请求已处理。研究授权已变化。"];
      if (result.workEvidenceAdded > 0) lines.push(`已保存或更新 ${result.workEvidenceAdded} 条成长证据。`);
      else if (result.growthEvidence?.status === "duplicate") lines.push("成长证据已有记录，本次没有重复记录。");
      if (result.growthEvidence?.status === "needs_confirmation") lines.push("部分信息待确认，可补充发生日期或对应的行为。");
      if (result.growthEvidence?.reviewPending) lines.push("能力评价已排队。");
      else if (result.growthEvidence?.reviewUnavailable) lines.push("材料已保存，能力评价暂未完成。");
      if (researchVisible && result.growthEvidence?.entries?.some((entry) => entry.contextCandidate?.status === "pending")) {
        lines.push("情境待确认，可在成长证据中查看。");
      }
      const reply = lines.join("\n");
      const answer = followUp && !reply.includes(followUp) ? `${reply}\n${followUp}` : reply;
      if (streamedId) this.setData({ chatMessages: this.data.chatMessages.map(item => item.id === streamedId
        ? { ...item, text: answer, modelText: result.reply, blocks: markdownBlocks(answer), streaming: false,
          ...stickerFor(result.encouragement) } : item) });
      else this.appendChat("assistant", answer, { requestId, modelText: result.reply, ...stickerFor(result.encouragement) });
      this.pendingChat = null;
      this.setData({
        chatStatus: "",
        chatPending: false,
        chatInput: "",
        selectedGoalId: "", selectedGoalTitle: ""
      });
      if (result.analysisRequestId) {
        const analysis = { requestId: result.analysisRequestId, sourceId: requestId };
        this.pendingAnalysis ||= [];
        if (!this.pendingAnalysis.some(item => item.requestId === analysis.requestId)) this.pendingAnalysis.push(analysis);
        void this.pollGrowthAnalysis(analysis);
      }
      this.saveAssistantDraft();
      if (result.workEvidenceAdded || result.growthEvidence?.reviewPending || result.change || result.progress) {
        this.noteAbilityEvidenceChange();
      }
      if (result.workEvidenceAdded && this.data.workEvidenceOpen) await this.loadWorkEvidence(0);
      if (!current()) return;
      const habitId =
        (result.change && result.change.habitId) || (result.progress && result.progress.habitId);
      if (result.change) await this.loadHabits();
      if (!current()) return;
      if (result.goal) await this.loadGoals();
      if (!current()) return;
      if (habitId) await this.refreshHabitDetails(habitId);
    } catch (e) {
      if (!current()) return;
      if (attempt.stopped) {
        this.pendingChat = null;
        this.setData({ chatPending: false, chatInput: streamedText ? "" : message,
          ...(streamedText ? { selectedGoalId: "", selectedGoalTitle: "" } : {}),
          chatStatusKind: "notice", chatStatus: streamedText ? "已停止生成，部分回复已保留。" : "已停止生成。",
          chatMessages: this.data.chatMessages.map(item => item.id === streamedId ? { ...item, streaming: false } : item) });
        this.saveAssistantDraft();
        return;
      }
      if (streamedId) {
        pending.receiptOnly = true;
        this.setData({ chatMessages: this.data.chatMessages.map(item => item.id === streamedId
          ? { ...item, streaming: false, receipt: "连接中断，可查看原请求。" } : item) });
      }
      if (e.code === "ASSISTANT_CONSENT_ACCOUNT_CHANGED") {
        this.resetAssistantSession();
        await this.loadChatAvailability();
        if (token === getAccessToken()) {
          this.setData({ chatStatusKind: "warning", chatStatus: "登录账户已切换。请确认当前账户与授权后再发送。" });
        }
        return;
      }
      if (e.code === "ASSISTANT_NOT_CONFIGURED") {
        this.setData({ chatAvailability: "unconfigured" });
      }
      if (e.code === "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED") {
        this.researchGrantAt = undefined;
        pending.receiptOnly = true;
        this.stopResearchPolling();
        this.setData({ researchDecision: null });
        updatePreferences(this, { researchConsent: false });
        this.setData({ chatStatusKind: "warning", chatStatus: "研究授权已变化。重新确认后可发起新请求。" });
        return;
      }
      if (["ASSISTANT_REQUEST_ALREADY_ATTEMPTED", "ASSISTANT_RECEIPT_RECOVERY_REQUIRED", "ASSISTANT_REQUEST_ID_REUSED"].includes(e.code)) {
        pending.receiptOnly = true;
        this.setData({
          chatStatusKind: "warning",
          chatStatus: "这条请求已尝试过。请通过原编号查看已有回执。"
        });
        return;
      }
      this.setData({ chatStatusKind: "error", chatStatus: e.message || "保存状态未确认，请查看原请求。" });
    } finally {
      if (this.activeChatAttempt === attempt) {
        this.activeChatAttempt = null;
        this.activeChatTask = null;
        if (token === getAccessToken()) this.setData({ chatBusy: false, chatStopping: false });
      }
    }
  },
  startNewChatRequest() {
    if (this.data.chatBusy) return;
    this.pendingChat = null;
    this.setData({ chatPending: false, chatStatusKind: "notice", chatStatus: "下一次发送会创建新请求。" });
  },
  async toggleWorkEvidence() {
    const opened = !this.data.workEvidenceOpen;
    this.setData({ workEvidenceOpen: opened });
    if (opened) await this.loadWorkEvidence(0);
  },
  async loadWorkEvidence(offset) {
    if (this.data.workEvidenceBusy) return;
    const token = getAccessToken();
    const loading = {};
    this.workEvidenceRead = loading;
    const current = () => token === getAccessToken() && this.workEvidenceRead === loading;
    this.setData({ workEvidenceBusy: true, workEvidenceStatus: "" });
    try {
      const page = await this.api(
        `/api/v1/assistant/evidence?offset=${offset}&localDate=${this.localCalendarDay()}`,
        "GET"
      );
      if (!current()) return;
      const items = page.items.map((item) => ({
        ...item,
        observedDay: typeof item.observedOn === "string" ? item.observedOn.slice(0, 10) : null,
        contextText: Object.entries(item.contextCandidate?.values ?? {}).flatMap(([key, value]) => {
          const labels = { sleepHours: "睡眠（小时）", fatigue: "疲劳", stress: "压力", energy: "精力",
            exerciseMinutes: "运动（分钟）", localTimeMinutes: "本地时间（分钟）", timezoneOffsetMinutes: "时区偏移（分钟）" };
          return typeof value === "number" && Object.prototype.hasOwnProperty.call(labels, key) ? [`${labels[key]} ${value}`] : [];
        }).join("，"),
        label: page.labels[item.domain] || item.domain
      }));
      this.setData({
        workEvidenceSummary: page.summary,
        workEvidenceNext: page.nextOffset,
        workEvidenceItems: offset ? [...this.data.workEvidenceItems, ...items] : items
      });
    } catch (e) {
      if (current()) this.setData({ workEvidenceStatus: e.message || "成长证据暂时无法读取。" });
    } finally {
      if (current()) this.setData({ workEvidenceBusy: false });
    }
  },
  moreWorkEvidence() {
    if (this.data.workEvidenceNext !== null)
      return this.loadWorkEvidence(this.data.workEvidenceNext);
  },
  retryWorkEvidence() {
    return this.loadWorkEvidence(0);
  },
  async confirmGrowthContext(e) {
    const { id, revision } = e.currentTarget.dataset;
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    if (this.data.workEvidenceBusy || !this.data.researchConsent || !userId || !token || !id) return;
    this.setData({ workEvidenceBusy: true, workEvidenceStatus: "" });
    try {
      const reply = await this.api(`/api/v1/assistant/evidence?id=${encodeURIComponent(id)}`, "PUT", {
        expectedRevision: Number(revision), confirmContext: true, consentUserId: userId
      });
      if (token !== getAccessToken() || userId !== this.data.chatConsentUser) return;
      if (reply.evidence?.contextCandidate?.status !== "confirmed") throw new Error("情境确认未生效");
      this.noteAbilityEvidenceChange();
      this.setData({ workEvidenceBusy: false });
      await this.loadWorkEvidence(0);
    } catch (error) {
      if (token === getAccessToken() && userId === this.data.chatConsentUser) {
        this.setData({ workEvidenceStatus: error.message || "请重新读取证据及授权状态。" });
      }
    } finally {
      if (token === getAccessToken() && userId === this.data.chatConsentUser) this.setData({ workEvidenceBusy: false });
    }
  },
  async deleteWorkEvidence(e) {
    if (this.data.workEvidenceBusy) return;
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    const current = () => token === getAccessToken() && userId === this.data.chatConsentUser;
    const id = e.currentTarget.dataset.id;
    const confirmed = await new Promise((resolve) =>
      wx.showModal({
        title: "删除成长证据",
        content: "删除这条证据后，对应统计也会更新。",
        success: (result) => resolve(result.confirm),
        fail: () => resolve(false)
      })
    );
    if (!confirmed || !current() || this.data.workEvidenceBusy) return;
    this.setData({ workEvidenceBusy: true, workEvidenceStatus: "" });
    try {
      await this.api(`/api/v1/assistant/evidence?id=${encodeURIComponent(id)}`, "DELETE");
      if (!current()) return;
      this.noteAbilityEvidenceChange();
      this.setData({
        workEvidenceItems: this.data.workEvidenceItems.filter((item) => item.id !== id),
        workEvidenceBusy: false
      });
      await this.loadWorkEvidence(0);
    } catch (e) {
      if (current()) this.setData({ workEvidenceStatus: e.message || "删除结果未确认。" });
    } finally {
      if (current()) this.setData({ workEvidenceBusy: false });
    }
  }
};

module.exports = { assistantHandlers, restoreChatHistoryMessages };
