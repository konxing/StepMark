const { withHabitCalendar } = require("../../lib/habit-calendar");
const { clearSession, getAccessToken, matchesSessionScope, readSessionScope } = require("./session");
const { timestampLabel, eventOccurrenceLabel } = require("../../lib/record-time");

const habitHandlers = {
  async loadHabits() {
    if (!this.data.authenticated) return;
    const load = { token: getAccessToken() };
    this.habitLoad = load;
    const current = () => this.habitLoad === load && this.data.authenticated && load.token === getAccessToken();
    try {
      const response = await this.api(withHabitCalendar("/api/v1/habits"), "GET");
      if (!current()) return;
      this.setData({ modules: response.habits || [], status: "已连接" });
      try {
        const due = await this.api("/api/v1/habits/due", "GET");
        if (current()) this.setData({ dueReviews: (due.due || []).slice(0, 4) });
      } catch {
        if (current()) this.setData({ dueReviews: [] });
      }
    } catch (e) {
      if (!current()) return;
      if (String(e.message).includes("已过期")) {
        clearSession();
        this.selectHabit("");
        this.clearHomeAbilities();
        this.setData({ authenticated: false, modules: [], dueReviews: [],
          status: this.data.loading ? "登录已过期，请重新连接。" : "登录已过期，正在更新…" });
        if (!this.data.loading) this.bootstrap();
      } else this.setData({ status: e.message || "读取失败" });
    }
  },
  updateTitle(e) {
    this.setData({ title: e.detail.value });
  },
  updateAction(e) {
    this.setData({ action: e.detail.value });
  },
  updateCue(e) {
    this.setData({ cue: e.detail.value });
  },
  async createHabit() {
    if (this.data.creating || !this.data.title.trim() || !this.data.action.trim()) return;
    this.setData({ creating: true });
    try {
      await this.api("/api/v1/habits", "POST", {
        title: this.data.title,
        action: this.data.action,
        cue: this.data.cue || undefined
      });
      this.setData({ title: "", action: "", cue: "", status: "习惯已创建" });
      await this.loadHabits();
    } catch (e) {
      this.setData({ status: e.message || "创建失败" });
    } finally {
      this.setData({ creating: false });
    }
  },
  async record(e) {
    if (this.data.creating) return;
    const scope = readSessionScope();
    if (!scope) return;
    const habitId = e.currentTarget.dataset.id;
    const kind = e.currentTarget.dataset.kind || "done";
    const date = new Date(),
      day =
        date.getFullYear() +
        "-" +
        String(date.getMonth() + 1).padStart(2, "0") +
        "-" +
        String(date.getDate()).padStart(2, "0");
    const detail = this.selectHabit(habitId, scope);
    this.setData({ creating: true });
    try {
      const saved = await this.api("/api/v1/observations", "POST", {
        habitId,
        opportunityKey: "daily:" + day,
        eligible: kind !== "no_cue",
        completed: kind === "done",
        occurredAt: new Date().toISOString()
      });
      if (!matchesSessionScope(scope)) return;
      if (this.isCurrentHabitDetail(detail)) this.setData({
        status:
          kind === "done"
            ? "执行已保存，欢迎补充感受（选填）。"
            : kind === "missed"
              ? "已记录：有机会但没有执行。"
              : "已记录：今天未出现触发情境。",
        reflectionEventId: kind === "done" ? saved.event.id : ""
      });
      await Promise.all([this.loadHabits(), this.refreshHabitDetails(habitId)]);
    } catch (e) {
      if (this.isCurrentHabitDetail(detail)) {
        this.setData({ status: e.message || "记录失败" });
        await this.refreshHabitDetails(habitId);
      }
    } finally {
      if (matchesSessionScope(scope)) this.setData({ creating: false });
    }
  },
  selectHabit(id, scope = readSessionScope()) {
    this.habitDetail = id && scope ? { id, scope } : null;
    this.setData({
      selectedHabitId: id,
      progress: null,
      habitAbilityPractice: null,
      recentEvents: [],
      recentReflections: [],
      reflectionEventId: "",
      feelIndex: -1,
      reflectionObservedToday: false,
      feedbackNote: "",
      aiConsent: false,
      auditEventId: "",
      auditRows: [],
      auditNextOffset: null,
      auditLoading: false
    });
    return this.habitDetail;
  },
  async openProgress(e) {
    const id = e.currentTarget.dataset.id;
    this.selectHabit(id);
    await this.refreshHabitDetails(id);
  },
  isCurrentHabitDetail(detail) {
    return Boolean(detail && this.data.authenticated && this.habitDetail === detail &&
      this.data.selectedHabitId === detail.id && matchesSessionScope(detail.scope));
  },
  async refreshHabitDetails(id) {
    if (!this.isCurrentHabitDetail(this.habitDetail) || this.habitDetail.id !== id) return;
    const detail = { ...this.habitDetail };
    this.habitDetail = detail;
    this.setData({ recentEvents: [], auditEventId: "", auditRows: [], auditNextOffset: null, auditLoading: false });
    await Promise.all([
      this.refreshProgress(detail), this.refreshEvents(detail), this.refreshReflections(detail),
      this.readHabitAbilityPractice(detail)
    ]);
  },
  async refreshEvents(detail) {
    try {
      const response = await this.api(
        "/api/v1/observations?habitId=" + encodeURIComponent(detail.id),
        "GET"
      );
      if (this.isCurrentHabitDetail(detail))
        this.setData({ recentEvents: (response.events || []).slice(0, 14).map((event) => ({
          ...event, stateLabel: habitHandlers.auditStateLabel(event.eligible, event.completed, event.outcomeState),
          recordedTimeLabel: timestampLabel(event.createdAt), occurredTimeLabel: eventOccurrenceLabel(event)
        })) });
    } catch {
      if (this.isCurrentHabitDetail(detail)) this.setData({ recentEvents: [] });
    }
  },
  auditStateLabel(eligible, completed, outcomeState) {
    if (outcomeState === "UNKNOWN") return "状态未明确";
    return !eligible ? "没有触发机会" : completed ? "已执行" : "有机会但未执行";
  },
  async loadAuditHistory(eventId, offset) {
    const detail = this.habitDetail;
    if (!this.isCurrentHabitDetail(detail) || this.data.auditLoading ||
        !this.data.recentEvents.some((event) => event.id === eventId)) return;
    this.setData({ auditLoading: true });
    try {
      const response = await this.api(
        "/api/v1/observations/" + encodeURIComponent(eventId) + "?offset=" + offset,
        "GET"
      );
      if (!this.isCurrentHabitDetail(detail)) return;
      const newRows = (response.corrections || []).map((row) => ({
        ...row,
        beforeLabel: this.auditStateLabel(row.previousEligible, row.previousCompleted, row.previousOutcomeState),
        afterLabel: this.auditStateLabel(row.updatedEligible, row.updatedCompleted, row.updatedOutcomeState),
        dateLabel: timestampLabel(row.correctedAt, "更正于")
      }));
      this.setData({
        auditEventId: eventId,
        auditRows: offset === 0 ? newRows : this.data.auditRows.concat(newRows),
        auditNextOffset: response.nextOffset
      });
    } catch {
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: "更正历史读取失败，请稍后重试。" });
    } finally {
      if (this.isCurrentHabitDetail(detail)) this.setData({ auditLoading: false });
    }
  },
  async toggleAuditHistory(e) {
    const id = e.currentTarget.dataset.id;
    if (!id || this.data.auditLoading) return;
    if (this.data.auditEventId === id) {
      this.setData({ auditEventId: "", auditRows: [], auditNextOffset: null });
    } else {
      await this.loadAuditHistory(id, 0);
    }
  },
  async loadMoreAudit() {
    if (this.data.auditEventId && this.data.auditNextOffset !== null)
      await this.loadAuditHistory(this.data.auditEventId, this.data.auditNextOffset);
  },
  async correctOpportunity(e) {
    const detail = this.habitDetail;
    if (!this.isCurrentHabitDetail(detail) || this.data.correcting || this.data.creating) return;
    const event = this.data.recentEvents.find((x) => x.id === e.currentTarget.dataset.id);
    const kind = e.currentTarget.dataset.kind;
    if (!event) return;
    const eligible = kind !== "no_cue",
      completed = kind === "done";
    if (event.outcomeState !== "UNKNOWN" && event.eligible === eligible && event.completed === completed) return;
    this.setData({ correcting: true });
    try {
      await this.api("/api/v1/observations/" + encodeURIComponent(event.id), "PUT", {
        expectedRevision: event.revision,
        eligible,
        completed
      });
      if (!matchesSessionScope(detail.scope) || !this.data.authenticated) return;
      void this.noteAbilityEvidenceChange();
      if (this.isCurrentHabitDetail(detail)) this.setData({ status: "已更正，可在记录中查看修改历史。" });
      await Promise.all([this.loadHabits(), this.refreshHabitDetails(detail.id)]);
    } catch {
      if (this.isCurrentHabitDetail(detail)) {
        this.setData({
          status: "更正失败。若关联了感受记录，需先删除该感受；或检查记录是否已被其他设备修改。"
        });
        await this.refreshHabitDetails(detail.id);
      }
    } finally {
      if (matchesSessionScope(detail.scope)) this.setData({ correcting: false });
    }
  },
  async toggleReview(e) {
    const habit = this.data.modules.find((h) => h.id === e.currentTarget.dataset.id);
    if (!habit) return;
    try {
      await this.api("/api/v1/habits/" + habit.id + "/reviews", "PUT", {
        enabled: !habit.reviewEnabled
      });
      await this.loadHabits();
      await this.refreshHabitDetails(habit.id);
      this.setData({ status: habit.reviewEnabled ? "复查提示已关闭" : "复查提示已开启" });
    } catch (e) {
      this.setData({ status: e.message || "修改设置失败" });
    }
  }
};

module.exports = { habitHandlers };
