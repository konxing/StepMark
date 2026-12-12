import { el, status, textElement } from "./dom.js";
import { timestampLabel, eventOccurrenceLabel, reflectionOccurrenceLabel } from "./record-time.js";

function localHabitClock() {
  return { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    timezoneOffsetMinutes: -new Date().getTimezoneOffset() };
}

const habitStages = {
  collecting_evidence: "收集证据",
  developing: "形成中",
  maintaining: "维护观察",
  review_due: "建议复查",
  needs_fresh_evidence: "等待近期反馈"
};

function habitRecordDetails(records) {
  const section = document.createElement("details");
  section.className = "habit-plan-detail";
  section.dataset.habitRecords = "";
  section.append(textElement("summary", "最近记录 · 原话与更正"));
  if (records.error) {
    section.append(textElement("p", records.error));
    return section;
  }
  const events = records.events.slice(0, 14);
  const reflections = records.reflections.slice(0, 5);
  if (!events.length && !reflections.length) section.append(textElement("p", "暂无执行或感受记录。"));
  if (events.length) section.append(textElement("h4", "最近执行记录"));
  for (const event of events) {
    const row = document.createElement("div");
    row.className = "habit-record";
    if (event.id) row.dataset.habitRecordId = event.id;
    const state = event.outcomeState === "UNKNOWN" ? "状态未明确" : !event.eligible ? "没有触发机会" : event.completed ? "已执行" : "有机会未执行";
    row.append(textElement("p", `${eventOccurrenceLabel(event)} · ${state}`),
      textElement("p", timestampLabel(event.createdAt), "subtle"));
    if (event.sourceQuote) row.append(textElement("p", "执行原话 · " + event.sourceQuote));
    if (event.reflectionQuote && event.reflectionQuote !== event.sourceQuote)
      row.append(textElement("p", "同次感受 · " + event.reflectionQuote));
    if (event.timingAmendmentQuote) row.append(textElement("p", "时间更正 · " + event.timingAmendmentQuote));
    if (event.revision > 0) row.append(textElement("p", `已更正 · 版本 ${event.revision}`, "subtle"));
    section.append(row);
  }
  if (reflections.length) section.append(textElement("h4", "最近感受记录"));
  for (const reflection of reflections) {
    const row = document.createElement("div");
    row.className = "habit-record";
    if (reflection.id) row.dataset.habitRecordId = reflection.id;
    row.append(textElement("p", reflection.note || "已记录一次启动感受"),
      textElement("p", reflectionOccurrenceLabel(reflection), "subtle"),
      textElement("p", timestampLabel(reflection.createdAt), "subtle"));
    if (reflection.reviewStatus === "superseded") row.append(textElement("p", "已有后续补充，保留原记录。", "subtle"));
    section.append(row);
  }
  return section;
}

function habitDetails(invoke, habitId, expanded) {
  const details = document.createElement("details");
  details.className = "habit-detail";
  const body = document.createElement("div");
  body.setAttribute("role", "status");
  details.append(textElement("summary", "查看养成进度"), body);
  let loading = false;
  let loaded = false;
  let selection = null;
  function focusRecords() {
    if (!selection || !details.isConnected || document.getElementById("view-habits").hidden) return;
    const records = details.querySelector("[data-habit-records]");
    if (!records) return;
    records.open = true;
    for (const row of records.querySelectorAll("[data-habit-record-id]")) {
      row.classList.toggle("habit-record-target", row.dataset.habitRecordId === (selection.reflectionId ?? selection.eventId));
    }
    const selected = records.querySelector(".habit-record-target") ?? records.querySelector("summary");
    if (selected) {
      if (selected.classList.contains("habit-record-target")) selected.tabIndex = -1;
      selected.focus({ preventScroll: true });
      selected.scrollIntoView({ block: "nearest" });
    }
    selection = null;
  }
  details.showRecords = (record) => {
    selection = record;
    details.open = true;
    if (loaded) focusRecords();
    else void load();
  };
  async function load() {
    if (!details.open || loading || loaded) return;
    loading = true;
    body.replaceChildren(textElement("p", "正在读取养成进度…"));
    try {
      const [score, training, records] = await Promise.all([
        invoke("get_habit_progress", { habitId, ...localHabitClock() }),
        invoke("get_habit_training", { habitId }).catch(() => null),
        invoke("get_habit_records", { habitId }).catch((error) => ({
          error: String(error).includes("重新授权桌面工作台")
            ? "当前凭据只可读取习惯。请在连接设置中重新授权桌面工作台。"
            : "暂时无法读取最近记录。可收起养成进度后重试。"
        }))
      ]);
      const legacyProgress = Number.isFinite(score.progress)
        ? `进度估计 ${score.progress.toFixed(1)} / 100 · ${score.stageLabel ?? habitStages[score.stage] ?? "待更新"}`
        : "等待执行记录和近期反馈";
      const detailsRows = [
        textElement(
          "p",
          score.inferredDays > 0 ? legacyProgress : score.dynamics?.display?.lifecycle ?? legacyProgress,
          "habit-score"
        ),
        textElement(
          "p",
          `累计完成 ${score.completedRepetitions} / ${score.eligibleOpportunities} 次 · 本人自评 ${score.directRatingDays ?? score.evidenceCount} 天 · 对话估计 ${score.inferredDays ?? 0} 天`
        )
      ];
      if (score.inferredDays > 0) detailsRows.push(textElement("p", "依据实际反馈的对话估计，保留推断的不确定性，不代表已经证实养成。"));
      if (score.dynamics?.display) {
        const { initiation, execution } = score.dynamics.display;
        detailsRows.push(textElement("p", `本人启动感受 ${initiation} · 本人执行感受 ${execution}`));
      }
      if (score.recentExecution) {
        const recent = score.recentExecution;
        detailsRows.push(
          textElement(
            "p",
            `近期完成 ${recent.completed} / ${recent.eligible} 次` +
              (recent.inconsistent ? " · 复查触发情境与行动难度" : "")
          )
        );
      }
      if (score.chatAutomaticity) {
        const { medianLow, medianHigh, days, stale } = score.chatAutomaticity;
        const level = medianLow === medianHigh ? medianLow : `${medianLow}–${medianHigh}`;
        detailsRows.push(
          textElement(
            "p",
            `聊天启动感受 ${level}/4 · ${days} 个执行日 · ${stale ? "历史证据" : "AI 暂定观察"}（非正式自评）`
          )
        );
      }
      if (training?.abilityLinks?.length) {
        detailsRows.push(textElement("h4", "这个习惯练习什么"));
        for (const link of training.abilityLinks) {
          const target = training.abilityTargets?.find((item) => item.abilityCode === link.abilityCode);
          const subdimension = target?.subdimensions.find((item) => item.code === link.subdimension);
          detailsRows.push(textElement("p", `${target?.title ?? link.abilityCode} · ${subdimension?.label ?? link.subdimension} · ${link.reason}`));
          if (link.plan) {
            const plan = document.createElement("details");
            plan.className = "habit-plan-detail";
            plan.append(textElement("summary", "行动方案"));
            for (const [key, label] of [["minimumAction", "最小行动"], ["frequency", "执行频率"], ["feedback", "反馈方式"], ["adjustment", "调整条件"]]) {
              if (link.plan[key]) plan.append(textElement("p", `${label} · ${link.plan[key]}`));
            }
            detailsRows.push(plan);
          }
        }
      }
      if (training?.recentPractices?.length) {
        detailsRows.push(textElement("h4", "最近实际练习"));
        for (const practice of training.recentPractices) {
          detailsRows.push(textElement("p", `${practice.occurredOn.slice(0, 10)} · ${practice.action}`));
          if (practice.feedback) detailsRows.push(textElement("p", `反馈 ${practice.feedback}`));
        }
        detailsRows.push(textElement("p", "能力估计需要有足够的自然表现作为依据。"));
      }
      detailsRows.push(habitRecordDetails(records));
      body.replaceChildren(...detailsRows);
      loaded = !records.error;
      focusRecords();
    } catch {
      body.replaceChildren(textElement("p", "暂时无法读取。可收起后重试，或在网页查看记录。"));
    } finally {
      loading = false;
    }
  }
  details.addEventListener("toggle", load);
  if (expanded) {
    details.open = true;
    void load();
  }
  return details;
}

export function initializeAccountPanel(invoke, { onHabitFeedback } = {}) {
  let accountBusy = false;
  let accountId = null;
  let signedIn = false;
  let habitListDirty = true;
  let habitLoad = null;
  let habitDetailsById = new Map();
  let habitRows = [];
  let feedbackOnly = false;

  function resetHabitFilters() {
    el("habit-search").value = "";
    feedbackOnly = false;
    filterHabits();
  }

  function filterHabits() {
    const query = el("habit-search").value.trim().toLowerCase();
    const active = Boolean(query || feedbackOnly);
    let count = 0, feedbackCount = 0;
    for (const row of habitRows) {
      const matches = !query || row.fields.some(value => value.includes(query));
      if (matches && row.needsFeedback) feedbackCount++;
      row.card.hidden = !matches || (feedbackOnly && !row.needsFeedback);
      if (!row.card.hidden) count++;
    }
    const total = habitRows.length;
    el("habit-filters").hidden = total < 2;
    el("habit-needs-feedback").textContent = "待反馈 " + feedbackCount;
    el("habit-needs-feedback").setAttribute("aria-pressed", String(feedbackOnly));
    el("habit-clear-filters").hidden = !active;
    el("list-hint").textContent = active
      ? (count ? `显示 ${count} / ${total} 项习惯` : "没有符合筛选条件的习惯。")
      : !total ? "当前没有未归档习惯。" : total === 50 ? "显示最多 50 项未归档习惯。" : "";
  }

  el("habit-search").addEventListener("input", filterHabits);
  el("habit-needs-feedback").addEventListener("click", () => {
    feedbackOnly = !feedbackOnly;
    filterHabits();
  });
  el("habit-clear-filters").addEventListener("click", () => {
    resetHabitFilters();
    el("habit-search").focus();
  });

  function presentAccountError(error) {
    const message = "暂时无法同步账号。检查网络与服务器连接后可重试。";
    status("account-status", message, true);
    status("habit-status", message, true);
    el("account-error-detail").textContent = String(error);
    el("account-diagnostics").hidden = false;
  }

  function setAccountBusy(value) {
    accountBusy = value;
    for (const id of ["login", "habit-login", "logout", "refresh", "reauthorize"])
      el(id).disabled = value || !invoke;
  }

  function showAccount(connected, result, replaceSession = false) {
    const userId = connected ? result?.user?.id ?? null : null;
    const sessionChanged = replaceSession || userId !== accountId;
    accountId = userId;
    signedIn = connected;
    el("login").hidden = connected;
    el("habit-login").hidden = connected;
    el("refresh").hidden = !connected;
    el("reauthorize").hidden = !connected || result?.desktopWorkspace === true;
    el("open-assessments").hidden = !connected;
    el("logout").hidden = !connected;
    el("account-name").textContent = connected
      ? result?.user?.email || "已连接 StepMark 账号"
      : "未连接";
    if (sessionChanged || !connected) {
      markHabitsDirty();
      habitDetailsById.clear();
      habitRows = [];
      resetHabitFilters();
      el("habit-list").replaceChildren();
    }
    if (!connected) {
      el("list-hint").textContent = "连接 StepMark 账号后查看已记录的习惯。";
    }
    if (typeof document.dispatchEvent === "function")
      document.dispatchEvent(new CustomEvent(connected ? "account-ready" : "account-signed-out", {
        detail: { userId, sessionChanged, workspace: result?.desktopWorkspace === true,
          homeAbilityVisible: result?.homeAbilityVisible !== false,
          homeAbilitySelection: result?.homeAbilitySelection }
      }));
  }

  async function recheckSession() {
    const account = accountId;
    const current = await invoke("get_status").catch(() => null);
    if (signedIn && accountId === account && current?.signedIn === false) showAccount(false);
  }

  function renderHabits(habits) {
    const detailsById = new Map();
    habitRows = habits.map((habit) => {
      const card = document.createElement("article");
      card.className = "habit-card";
      card.append(textElement("h3", habit.title ?? "未命名习惯"));
      const action = habit.growth?.minimumAction || habit.action;
      const trigger = habit.growth?.trigger || habit.cue;
      if (action) card.append(textElement("p", action));
      if (trigger) card.append(textElement("p", "触发情境：" + trigger));
      const details = habitDetails(invoke, habit.id, habitDetailsById.get(habit.id)?.open);
      detailsById.set(habit.id, details);
      const growth = habit.growth;
      const execution = growth?.execution;
      const initiation = growth?.naturalInitiation;
      const freshness = growth?.freshness?.status === "recent" ? "近期有证据"
        : growth?.freshness?.status === "historical" ? "历史证据 · 待近期反馈" : "新鲜度未知";
      const signals = document.createElement("div");
      signals.className = "habit-signals";
      signals.append(textElement("strong", execution
        ? `完成 ${execution.completed} 次 / ${execution.eligible} 次已记录机会` : "完成与机会证据待读取"));
      signals.append(textElement("small", (initiation?.evidenceDays > 0
        ? `自然启动：本人自评 ${initiation.directRatingDays} 天 · 对话估计 ${initiation.inferredDays} 天`
        : "自然启动未评估") + " · " + freshness));
      card.append(signals);
      if (onHabitFeedback && typeof habit.title === "string" && habit.title.trim()) {
        const feedback = textElement("button", "跟 AI 说近况", "text-button");
        feedback.type = "button";
        feedback.addEventListener("click", () => onHabitFeedback(habit.title));
        card.append(feedback);
      }
      card.append(details);
      const fields = [habit.title, habit.cue, habit.action, growth?.trigger, growth?.minimumAction]
        .filter(value => typeof value === "string").map(value => value.toLowerCase());
      return { card, fields, needsFeedback: growth?.needsFeedback === true, id: habit.id };
    });
    habitDetailsById = detailsById;
    if (habitRows.length < 2) resetHabitFilters();
    else filterHabits();
    el("habit-list").replaceChildren(...habitRows.map(row => row.card));
  }

  function markHabitsDirty() {
    habitListDirty = true;
    habitLoad = null;
  }

  function readHabits() {
    if (habitLoad) return habitLoad;
    const pending = Promise.resolve().then(() => invoke("get_habits", localHabitClock())).then((data) => {
      if (habitLoad !== pending) return;
      renderHabits(data.habits);
      habitListDirty = false;
    }).catch((error) => {
      if (habitLoad === pending) throw error;
    }).finally(() => {
      if (habitLoad === pending) habitLoad = null;
    });
    habitLoad = pending;
    return pending;
  }

  async function showHabits() {
    if (!signedIn || !habitListDirty || habitLoad) return;
    status("habit-status", "正在更新习惯…");
    try {
      await readHabits();
      if (!habitListDirty) status("habit-status", "");
    } catch {
      await recheckSession();
      if (signedIn && habitListDirty && !habitLoad)
        status("habit-status", "暂时无法更新习惯。可重新打开习惯页或在连接设置中刷新。", true);
    }
  }

  function invalidateHabits() {
    markHabitsDirty();
    if (!el("view-habits").hidden) void showHabits();
  }

  async function showHabitRecord(change) {
    const owner = accountId;
    if (!owner) return;
    try {
      if (habitListDirty || habitLoad) await readHabits();
      if (owner !== accountId || el("view-habits").hidden) return;
      if (habitRows.some(row => row.id === change.habitId && row.card.hidden)) resetHabitFilters();
      const details = habitDetailsById.get(change.habitId);
      if (!details) {
        status("habit-status", "这条记录所属的习惯不在当前列表。", true);
      } else if (change.kind === "habit_created") {
        details.open = true;
        details.querySelector("summary")?.focus();
        details.scrollIntoView({ block: "nearest" });
      } else {
        details.showRecords(change);
      }
    } catch {
      if (owner === accountId) status("habit-status", "暂时无法打开该记录，可稍后刷新习惯列表。", true);
    }
  }

  async function accountAction(command) {
    if (accountBusy) return;
    setAccountBusy(true);
    const pending = command === "sign_in" ? "请在系统浏览器完成登录和授权。" : "正在同步账号…";
    el("account-diagnostics").hidden = true;
    el("account-diagnostics").open = false;
    el("account-error-detail").textContent = "";
    status("account-status", pending);
    status("habit-status", pending);
    try {
      const result = await invoke(command);
      if (command === "sign_out") {
        if (!result.localCleared) return;
        showAccount(false);
        status(
          "account-status",
          result.serverRevoked ? "已注销。" : "本机已注销，服务器撤销未确认。",
          !result.serverRevoked
        );
      } else {
        showAccount(true, result, command === "sign_in");
        await readHabits();
        status("account-status", "");
      }
      status("habit-status", "");
    } catch (error) {
      await recheckSession();
      presentAccountError(error);
    } finally {
      setAccountBusy(false);
    }
  }

  async function initializeAccount() {
    setAccountBusy(true);
    try {
      const current = await invoke("get_status");
      el("api-label").textContent =
        current.apiOrigin === "http://127.0.0.1:8080"
          ? "本机 · " + current.apiOrigin
          : current.apiOrigin;
      if (current.signedIn) {
        const me = await invoke("get_me");
        showAccount(true, me);
        await readHabits();
      } else showAccount(false);
    } catch (error) {
      presentAccountError(error);
    } finally {
      setAccountBusy(false);
    }
  }

  el("login").addEventListener("click", () => void accountAction("sign_in"));
  el("reauthorize").addEventListener("click", () => void accountAction("sign_in"));
  el("habit-login").addEventListener("click", () => void accountAction("sign_in"));
  el("logout").addEventListener("click", () => void accountAction("sign_out"));
  el("refresh").addEventListener("click", () => {
    if (signedIn) void accountAction("get_me");
  });
  el("open-assessments").addEventListener("click", () => {
    if (invoke)
      void invoke("open_assessments").catch((error) => status("habit-status", String(error), true));
  });
  setAccountBusy(false);
  if (invoke) void initializeAccount();
  return { recheckSession, showHabits, showHabitRecord, invalidateHabits };
}
