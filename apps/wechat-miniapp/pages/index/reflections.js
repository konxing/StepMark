const { withHabitCalendar } = require("../../lib/habit-calendar");
const { matchesSessionScope } = require("./session");
const { timestampLabel, reflectionOccurrenceLabel } = require("../../lib/record-time");

const reflectionHandlers = {
  async readHabitAbilityPractice(detail) {
    try {
      const training = await this.api(`/api/v1/habits/${encodeURIComponent(detail.id)}/training`, "GET");
      if (!this.isCurrentHabitDetail(detail)) return;
      const links = (training.abilityLinks ?? []).map((link) => {
        const target = training.abilityTargets?.find((item) => item.abilityCode === link.abilityCode);
        const subdimension = target?.subdimensions.find((item) => item.code === link.subdimension);
        return {
          key: `${link.abilityCode}/${link.subdimension}/${link.referenceScope}`,
          title: `${target?.title ?? link.abilityCode} · ${subdimension?.label ?? link.subdimension}`,
          reason: link.reason,
          plan: link.plan || null
        };
      });
      this.setData({ habitAbilityPractice: { links, recent: training.recentPractices ?? [] } });
    } catch {
      if (this.isCurrentHabitDetail(detail)) this.setData({ habitAbilityPractice: null });
    }
  },
  async refreshProgress(detail) {
    try {
      const progress = await this.api(withHabitCalendar(`/api/v1/habits/${encodeURIComponent(detail.id)}/progress`), "GET");
      if (this.isCurrentHabitDetail(detail)) this.setData({ progress });
    } catch (e) {
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: e.message || "读取进度失败" });
    }
  },
  async refreshReflections(detail) {
    try {
      const data = await this.api(`/api/v1/habits/${encodeURIComponent(detail.id)}/reflections`, "GET");
      if (!this.isCurrentHabitDetail(detail)) return;
      const labels = {
        DISABLED: "未启用",
        PENDING: "待分析",
        PROCESSING: "分析中",
        COMPLETED: "已分析",
        FAILED: "分析失败"
      };
      this.setData({
        recentReflections: (data.reflections || []).slice(0, 5).map((x) => ({
          ...x,
          recordedTimeLabel: timestampLabel(x.createdAt),
          occurredTimeLabel: reflectionOccurrenceLabel(x),
          aiStatusLabel: labels[x.aiStatus] || "未知"
        }))
      });
    } catch {
      if (this.isCurrentHabitDetail(detail)) this.setData({ recentReflections: [] });
    }
  },
  chooseFeeling(e) {
    this.setData({ feelIndex: Number(e.detail.value) });
  },
  updateFeelingNote(e) {
    this.setData({ feedbackNote: e.detail.value });
  },
  setAiConsent(e) {
    this.setData({ aiConsent: e.detail.value });
  },
  setReflectionObservedToday(e) {
    this.setData({ reflectionObservedToday: Boolean(e.detail.value) });
  },
  async saveReflection() {
    if (this.data.creating) return;
    const detail = this.habitDetail;
    const text = this.data.feedbackNote.trim();
    if (!this.isCurrentHabitDetail(detail) || (!text && this.data.feelIndex < 0)) return;
    const body = { aiConsent: Boolean(this.data.aiConsent && text) };
    if (text) body.note = text;
    if (this.data.feelIndex >= 0) body.initiationLevel = this.data.feelIndex;
    if (this.data.reflectionEventId) body.eventId = this.data.reflectionEventId;
    else if (this.data.reflectionObservedToday) {
      const observed = new Date();
      body.timePrecision = "day";
      body.observedAt = observed.toISOString();
      body.observedLocalDate = [observed.getFullYear(), String(observed.getMonth() + 1).padStart(2, "0"),
        String(observed.getDate()).padStart(2, "0")].join("-");
    }
    this.setData({ creating: true });
    try {
      const result = await this.api("/api/v1/habits/" + detail.id + "/reflections", "POST", body);
      if (this.isCurrentHabitDetail(detail)) this.setData({
        status:
          result.reflection.aiStatus === "PENDING"
            ? "感受已保存。AI 将异步分析；无需重复提交。"
            : "感受已保存，尚未向外部 AI 发送。",
        feedbackNote: "",
        feelIndex: -1,
        aiConsent: false,
        reflectionEventId: "",
        reflectionObservedToday: false
      });
      if (matchesSessionScope(detail.scope)) await this.refreshHabitDetails(detail.id);
    } catch (e) {
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: e.message || "保存感受失败" });
    } finally {
      if (matchesSessionScope(detail.scope)) this.setData({ creating: false });
    }
  },
  async controlReflection(e) {
    if (this.data.creating) return;
    const detail = this.habitDetail;
    const reflectionId = e.currentTarget.dataset.id;
    const action = e.currentTarget.dataset.action;
    if (!this.isCurrentHabitDetail(detail) || !this.data.recentReflections.some((row) => row.id === reflectionId)) return;
    if (action === "delete") {
      const confirmed = await new Promise((resolve) =>
        wx.showModal({
          title: "删除感受记录",
          content: "从 StepMark 删除这条感受和本地分析。此前发送给第三方 AI 的文字无法收回。",
          success: (res) => resolve(res.confirm),
          fail: () => resolve(false)
        })
      );
      if (!confirmed || !this.isCurrentHabitDetail(detail) || this.data.creating) return;
    }
    this.setData({ creating: true });
    try {
      const result = await this.api(
        "/api/v1/habits/" + detail.id + "/reflections/" + reflectionId,
        action === "delete" ? "DELETE" : "PUT"
      );
      if (this.isCurrentHabitDetail(detail)) this.setData({
        status: result.mayHaveBeenSentToProvider
          ? "已更新本地记录；此前已发送给服务商的文字不能撤回。"
          : action === "delete"
            ? "这条感受已从 StepMark 删除。"
            : "已撤回后续 AI 分析授权。"
      });
      if (matchesSessionScope(detail.scope)) await this.refreshHabitDetails(detail.id);
    } catch (e) {
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: e.message || "修改失败；如果 AI 正在处理，请稍后重试。" });
    } finally {
      if (matchesSessionScope(detail.scope)) this.setData({ creating: false });
    }
  },
  async addSelfRating(e) {
    if (this.data.creating) return;
    const detail = this.habitDetail;
    const reflectionId = e.currentTarget.dataset.id;
    const initiationLevel = Number(e.detail.value);
    if (
      !this.isCurrentHabitDetail(detail) ||
      !this.data.recentReflections.some((row) => row.id === reflectionId) ||
      !Number.isInteger(initiationLevel) ||
      initiationLevel < 0 ||
      initiationLevel >= this.data.feelingOptions.length
    )
      return;
    this.setData({ creating: true });
    try {
      await this.api(`/api/v1/habits/${detail.id}/reflections/${reflectionId}`, "POST", {
        initiationLevel
      });
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: "本人启动感受已保存。" });
      if (matchesSessionScope(detail.scope)) await this.refreshHabitDetails(detail.id);
    } catch (e) {
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: e.message || "无法确认是否保存，稍后可重试同一选项。" });
    } finally {
      if (matchesSessionScope(detail.scope)) this.setData({ creating: false });
    }
  }
};

module.exports = { reflectionHandlers };
