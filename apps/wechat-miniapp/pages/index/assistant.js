const { getAccessToken } = require("./session");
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

function readPreferences(userId) {
  try {
    const stored = wx.getStorageSync(preferencesKey(userId));
    return {
      chatConsent: stored?.chatConsent === true && stored.scope === "goals-v1",
      recordGrowthEvidence: stored?.recordGrowthEvidence !== false,
      researchConsent: stored?.researchConsent === true && stored.scope === "goals-v1"
    };
  } catch {
    return { chatConsent: false, recordGrowthEvidence: true, researchConsent: false };
  }
}

function updatePreferences(page, preferences) {
  const userId = page.data.chatConsentUser;
  if (!userId) return;

  const next = {
    chatConsent: page.data.chatConsent,
    recordGrowthEvidence: page.data.recordGrowthEvidence,
    researchConsent: page.data.researchConsent,
    ...preferences
  };
  page.setData({ ...next, chatStatus: "" });
  try {
    wx.setStorageSync(preferencesKey(userId), { ...next, scope: "goals-v1" });
  } catch {
    page.setData({ chatStatus: "未能记住授权设置。当前页面已更新，重新进入时请确认开关状态。" });
  }
}

const assistantHandlers = {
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
      this.setData({
        ...preferences,
        researchConsent: preferences.researchConsent && research?.granted === true,
        chatConsentUser: status.userId,
        chatAvailability: status.configured ? "ready" : "unconfigured"
      });
    } catch {
      if (isCurrent()) this.setData({ chatAvailability: "unavailable" });
    }
  },
  onChatInput(e) {
    this.setData({ chatInput: e.detail.value });
  },
  onChatConsent(e) {
    updatePreferences(this, { chatConsent: e.detail.value === true });
  },
  onGrowthEvidenceConsent(e) {
    updatePreferences(this, { recordGrowthEvidence: e.detail.value === true });
  },
  async onResearchConsent(e) {
    const granted = e.detail.value === true;
    if (this.data.researchBusy || !this.data.chatConsentUser) return;
    if (!granted) {
      this.stopResearchPolling();
      updatePreferences(this, { researchConsent: false });
    }
    this.setData({ researchBusy: true, chatStatus: "" });
    try {
      const saved = await this.api("/api/v1/quant/model-ai-consent", "PUT", { granted });
      if (saved?.granted !== granted) throw new Error("授权状态未确认");
      updatePreferences(this, { researchConsent: granted });
    } catch (error) {
      this.setData({ chatStatus: error.message || "研究授权未能更新，请稍后重试。" });
    } finally {
      this.setData({ researchBusy: false });
    }
  },
  appendChat(role, text) {
    const id = "chat-" + Date.now() + "-" + Math.floor(Math.random() * 1000000);
    this.setData({
      chatMessages: this.data.chatMessages.concat([{ id, role, text }]).slice(-14),
      chatBottomId: id
    });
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
  async pollResearchDecision(requestId, decisionId, token) {
    const generation = this.researchPollGeneration || 0;
    const current = () =>
      generation === (this.researchPollGeneration || 0) &&
      token === getAccessToken() &&
      this.data.researchConsent &&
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
        if (!current()) return;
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
      this.setData({ chatStatus: "研究仍在后台进行，可在相关记录中查看结果。" });
    }
  },
  async sendChat() {
    const message = this.data.chatInput.trim();
    const token = getAccessToken();
    const userId = this.data.chatConsentUser;
    if (
      this.data.chatBusy ||
      message.length < 2 ||
      !this.data.authenticated ||
      this.data.chatAvailability !== "ready" ||
      !this.data.chatConsent ||
      !userId ||
      !token
    ) {
      return;
    }

    const retry = this.data.chatRetryMessage === message && this.data.chatRetryId;
    const requestId = retry ? this.data.chatRetryId : this.newRequestId();
    const history = retry
      ? this.data.chatRetryHistory
      : this.data.chatMessages
          .filter((item) => item.id !== "chat-welcome")
          .slice(-6)
          .map(({ role, text }) => ({ role, text: text.trim().slice(0, 300).trimEnd() }))
          .filter((item) => item.text);
    this.setData({
      chatBusy: true,
      chatStatus: "正在理解并检查记录…",
      chatInput: "",
      chatRetryId: requestId,
      chatRetryMessage: message,
      chatRetryHistory: history
    });
    if (!retry) this.appendChat("user", message);
    try {
      const result = await this.api(assistantEndpoint, "POST", {
        message,
        requestId,
        localDate: this.localCalendarDay(),
        consentToAI: true,
        ...(this.data.researchConsent ? { consentToResearch: true } : {}),
        includeGoalContext: true,
        ...(this.data.selectedGoalId ? { selectedGoalId: this.data.selectedGoalId } : {}),
        consentUserId: userId,
        recordGrowthEvidence: this.data.recordGrowthEvidence,
        history
      });
      if (token !== getAccessToken()) return;
      if (typeof result.reply !== "string") throw new Error("AI 响应不完整");
      const decision = presentResearchDecision(result.decision);
      if (decision && this.data.researchConsent) {
        this.stopResearchPolling();
        this.setData({ researchDecision: decision });
        if (hasActiveResearch(decision)) void this.pollResearchDecision(requestId, decision.decisionId, token);
      }
      const followUp =
        typeof result.followUp === "string" && result.followUp.trim() ? result.followUp.trim() : "";
      const reply = result.workEvidenceAdded
        ? `${result.reply}\n已更新 ${result.workEvidenceAdded} 条成长证据。`
        : result.reply;
      this.appendChat(
        "assistant",
        followUp && !reply.includes(followUp) ? `${reply}\n${followUp}` : reply
      );
      if (result.workEvidenceAdded && this.data.workEvidenceOpen) await this.loadWorkEvidence(0);
      if (token !== getAccessToken()) return;
      this.setData({
        chatStatus: "",
        chatRetryId: "",
        chatRetryMessage: "",
        chatRetryHistory: [],
        selectedGoalId: ""
      });
      const habitId =
        (result.change && result.change.habitId) || (result.progress && result.progress.habitId);
      if (result.change) await this.loadHabits();
      if (result.goal) await this.loadGoals();
      if (habitId) {
        this.setData({ selectedHabitId: habitId, reflectionEventId: "" });
        await this.refreshProgress(habitId);
        await this.refreshEvents(habitId);
      }
    } catch (e) {
      if (token !== getAccessToken()) return;
      if (e.code === "ASSISTANT_CONSENT_ACCOUNT_CHANGED") {
        this.setData({
          chatInput: message,
          chatConsent: false,
          chatConsentUser: "",
          chatRetryId: "",
          chatRetryMessage: ""
        });
        await this.loadChatAvailability();
        if (token === getAccessToken()) {
          this.setData({ chatStatus: "登录账户已切换。请确认当前账户与授权后再发送。" });
        }
        return;
      }
      if (e.code === "ASSISTANT_NOT_CONFIGURED") {
        this.setData({ chatAvailability: "unconfigured" });
      }
      if (e.code === "ASSISTANT_REQUEST_ALREADY_ATTEMPTED") {
        this.setData({
          chatInput: message, chatRetryId: "", chatRetryMessage: "", chatRetryHistory: [],
          chatStatus: "这条请求已尝试过。请先查看已有记录，再决定是否发起新请求。"
        });
        return;
      }
      this.setData({
        chatInput: message,
        chatStatus: e.message || "无法确认是否已保存，请先核查习惯记录，再决定是否重试。"
      });
    } finally {
      if (token === getAccessToken()) this.setData({ chatBusy: false });
    }
  },
  async toggleWorkEvidence() {
    const opened = !this.data.workEvidenceOpen;
    this.setData({ workEvidenceOpen: opened });
    if (opened) await this.loadWorkEvidence(0);
  },
  async loadWorkEvidence(offset) {
    if (this.data.workEvidenceBusy) return;
    const token = getAccessToken();
    this.setData({ workEvidenceBusy: true, workEvidenceStatus: "" });
    try {
      const page = await this.api(
        `/api/v1/assistant/evidence?offset=${offset}&localDate=${this.localCalendarDay()}`,
        "GET"
      );
      if (token !== getAccessToken()) return;
      const items = page.items.map((item) => ({
        ...item,
        label: page.labels[item.domain] || item.domain
      }));
      this.setData({
        workEvidenceSummary: page.summary,
        workEvidenceNext: page.nextOffset,
        workEvidenceItems: offset ? [...this.data.workEvidenceItems, ...items] : items
      });
    } catch (e) {
      this.setData({ workEvidenceStatus: e.message || "成长证据暂时无法读取。" });
    } finally {
      this.setData({ workEvidenceBusy: false });
    }
  },
  moreWorkEvidence() {
    if (this.data.workEvidenceNext !== null)
      return this.loadWorkEvidence(this.data.workEvidenceNext);
  },
  retryWorkEvidence() {
    return this.loadWorkEvidence(0);
  },
  async deleteWorkEvidence(e) {
    if (this.data.workEvidenceBusy) return;
    const id = e.currentTarget.dataset.id;
    const confirmed = await new Promise((resolve) =>
      wx.showModal({
        title: "删除成长证据",
        content: "删除这条证据后，对应统计也会更新。",
        success: (result) => resolve(result.confirm),
        fail: () => resolve(false)
      })
    );
    if (!confirmed || this.data.workEvidenceBusy) return;
    this.setData({ workEvidenceBusy: true, workEvidenceStatus: "" });
    try {
      await this.api(`/api/v1/assistant/evidence?id=${encodeURIComponent(id)}`, "DELETE");
      this.setData({
        workEvidenceItems: this.data.workEvidenceItems.filter((item) => item.id !== id),
        workEvidenceBusy: false
      });
      await this.loadWorkEvidence(0);
    } catch (e) {
      this.setData({ workEvidenceStatus: e.message || "删除结果未确认。" });
    } finally {
      this.setData({ workEvidenceBusy: false });
    }
  }
};

module.exports = { assistantHandlers };
