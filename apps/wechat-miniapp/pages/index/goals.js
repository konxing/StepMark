const { getAccessToken } = require("./session");
const { newGoalPages, acceptGoalPage } = require("./goal-pages");
const { goalPrompt, withoutGoalPrefill } = require("./assistant-send-state");

function goalSelectionLocked(page) {
  return page.pendingChat || page.activeChatAttempt || page.dictation ||
    page.data.chatBusy || page.data.chatPending || page.data.voiceActive;
}

const GOAL_STATUS_TEXT = {
  PENDING: "待开始",
  ACTIVE: "进行中",
  PAUSED: "暂缓",
  COMPLETED: "已完成",
  CANCELLED: "已取消",
  ARCHIVED: "已归档"
};

function progressText(goal) {
  const derived = goal.derivedProgress;
  if (!derived) return "尚无进展记录";
  if (derived.percent != null) {
    const detail =
      goal.progressMode === "quantity" && derived.completed != null
        ? `已完成 ${derived.completed}`
        : `已完成 ${derived.completedStages}/${derived.totalStages} 阶段`;
    return `${derived.percent}% · ${detail}`;
  }
  if (derived.totalStages > 0) {
    return `当前阶段 ${derived.currentStageKey ?? "待定"} · ${derived.completedStages}/${derived.totalStages} 阶段`;
  }
  return derived.latestProgressAtMs != null ? "已有进展反馈，详见记录" : "尚无进展记录";
}

const goalHandlers = {
  async loadGoals() {
    if (!this.data.authenticated) return;
    this.goalLoad = newGoalPages(getAccessToken());
    this.setData({ goals: [], inactiveGoals: [], goalDetailOpen: {}, goalsNextOffset: null, goalStatus: "" });
    await this.moreGoals();
  },
  async moreGoals() {
    const load = this.goalLoad;
    if (!load || !this.data.authenticated || !load.token || load.token !== getAccessToken() ||
        load.loading || load.nextOffset === null) return;
    const isCurrent = () => load.token === getAccessToken() && this.goalLoad === load;
    const offset = load.nextOffset;
    load.loading = true;
    this.setData({ goalsBusy: true, goalStatus: "" });
    try {
      const page = await this.api(`/api/v1/goals?offset=${offset}`, "GET");
      if (!isCurrent()) return;
      const items = acceptGoalPage(load, offset, page).map((goal) => ({
        ...goal,
        statusText: GOAL_STATUS_TEXT[goal.status] || goal.status,
        progressText: progressText(goal)
      }));
      this.setData({
        goals: items.filter((goal) => ["ACTIVE", "PENDING", "PAUSED"].includes(goal.status)),
        inactiveGoals: items.filter(
          (goal) => !["ACTIVE", "PENDING", "PAUSED"].includes(goal.status)
        ),
        goalsNextOffset: load.nextOffset,
        goalsBusy: false
      });
    } catch (error) {
      if (isCurrent()) this.setData({
        goalsBusy: false, goalsNextOffset: load.nextOffset, goalStatus: error.message || "目标列表读取失败。"
      });
    } finally {
      load.loading = false;
    }
  },
  async toggleGoalDetail(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    if (this.data.goalDetailOpen[id]) {
      const open = { ...this.data.goalDetailOpen };
      delete open[id];
      this.setData({ goalDetailOpen: open });
      return;
    }
    const token = getAccessToken();
    const load = this.goalLoad;
    try {
      const detail = await this.api(`/api/v1/goals/${encodeURIComponent(id)}`, "GET");
      if (token !== getAccessToken() || load !== this.goalLoad) return;
      const stages = (detail.stages || [])
        .filter((stage) => stage.planVersion === detail.goal.planVersion)
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .map((stage) => ({
          ...stage,
          statusText:
            stage.status === "COMPLETED" ? "已完成" : stage.status === "ACTIVE" ? "当前" : "未开始"
        }));
      const current = {
        stages,
        currentStage: stages.find((stage) => stage.id === detail.goal.currentStageId)?.title,
        completionCriterion: detail.goal.completionCriterion,
        evidence: (detail.evidence || []).slice(0, 5),
        issues: (detail.goal?.derivedProgress?.openIssues || []).join("；")
      };
      this.setData({ goalDetailOpen: { ...this.data.goalDetailOpen, [id]: current } });
    } catch (error) {
      if (token === getAccessToken() && load === this.goalLoad)
        this.setData({ goalStatus: error.message || "目标详情读取失败。" });
    }
  },
  openGoalActions(event) {
    if (this.data.goalsBusy) return;
    const goal = this.data.goals.find(({ id }) => id === event.currentTarget.dataset.id);
    if (!goal) return;
    const choices = goal.status === "ACTIVE"
      ? [["暂停", "PAUSED"], ["标记为完成", "COMPLETED"]]
      : goal.status === "PENDING"
        ? [["开始", "ACTIVE"], ["标记为完成", "COMPLETED"]]
        : [["恢复", "ACTIVE"]];
    choices.push(["归档", "ARCHIVED"]);
    const token = getAccessToken();
    const load = this.goalLoad;
    wx.showActionSheet({
      itemList: choices.map(([label]) => label),
      success: ({ tapIndex }) => {
        if (token !== getAccessToken() || load !== this.goalLoad) return;
        const [, status] = choices[tapIndex];
        void this.changeGoalStatus({ id: goal.id, status, revision: goal.revision });
      }
    });
  },
  async changeGoalStatus({ id, status, revision }) {
    if (this.data.goalsBusy) return;
    if (!id || !status) return;
    const token = getAccessToken();
    const load = this.goalLoad;
    this.setData({ goalsBusy: true, goalStatus: "" });
    try {
      await this.api(`/api/v1/goals/${encodeURIComponent(id)}`, "PUT", {
        expectedRevision: Number(revision || 0),
        status
      });
      if (token === getAccessToken() && load === this.goalLoad) await this.loadGoals();
    } catch (error) {
      if (token !== getAccessToken() || load !== this.goalLoad) return;
      this.setData({
        goalsBusy: false,
        goalStatus: error.message || "状态更新未确认，请刷新后重试。"
      });
    }
  },
  discussGoal(event) {
    const { id, title } = event.currentTarget.dataset;
    if (!id || !title) return;
    if (!this.data.chatConsentUser || goalSelectionLocked(this)) {
      const goalStatus = !this.data.chatConsentUser ? "请先确认当前账户，再讨论目标。" :
        "请先处理原请求或结束语音输入，再讨论目标。";
      this.setData({ goalStatus });
      wx.showToast?.({ title: goalStatus, icon: "none" });
      return;
    }
    if (withoutGoalPrefill(this.data).trim()) {
      const message = "已保留原草稿和关联。请先发送或清空草稿，再讨论目标。";
      this.setData({ goalStatus: message, chatStatusKind: "notice", chatStatus: message });
    } else {
      this.setData({
        chatInput: goalPrompt(title), selectedGoalId: id, selectedGoalTitle: title,
        goalStatus: "", chatStatus: ""
      });
    }
    wx.pageScrollTo?.({ selector: "#section-chat", duration: this.allowMotion ? 220 : 0 });
  },
  clearGoalSelection() {
    if (goalSelectionLocked(this)) return;
    this.setData({
      chatInput: withoutGoalPrefill(this.data), selectedGoalId: "", selectedGoalTitle: "",
      goalStatus: "", chatStatus: ""
    });
    this.saveAssistantDraft();
  },
  dismissGoalPlan() {
    if (!this.goalPlanWrite) this.setData({ goalPlanProposal: null });
  },
  async confirmGoalPlan() {
    const proposal = this.data.goalPlanProposal;
    const token = getAccessToken();
    const owner = this.data.chatConsentUser;
    if (!proposal || !owner || !token || !this.data.chatConsent || this.goalPlanWrite) return;
    const attempt = {};
    this.goalPlanWrite = attempt;
    const current = () => this.goalPlanWrite === attempt && token === getAccessToken() && owner === this.data.chatConsentUser;
    this.setData({ goalPlanBusy: true, chatStatus: "", chatStatusKind: "notice" });
    try {
      const { goalId, expectedRevision, reason, stages } = proposal;
      await this.api("/api/v1/goals/" + encodeURIComponent(goalId) + "/plan", "PUT", { expectedRevision, reason, stages });
      if (!current()) return;
      this.setData({ goalPlanProposal: null, chatStatus: "新计划已保存。", chatStatusKind: "success" });
      await this.loadGoals();
    } catch (error) {
      if (current()) this.setData({ chatStatusKind: "warning", chatStatus: error.code === "GOAL_STALE" || error.code === "GOAL_PLAN_REMOVES_EVIDENCED_STAGE"
        ? "目标的计划或已记录阶段发生变化，请刷新后核对。" : "计划保存未确认，请查看目标的当前计划版本。" });
    } finally {
      if (current()) {
        this.goalPlanWrite = null;
        this.setData({ goalPlanBusy: false });
      }
    }
  }
};

module.exports = { goalHandlers, GOAL_STATUS_TEXT, progressText };
