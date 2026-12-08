import { el, status, textElement } from "./dom.js";

const habitStages = {
  collecting_evidence: "收集证据",
  developing: "形成中",
  maintaining: "维护观察",
  review_due: "建议复查",
  needs_fresh_evidence: "等待近期反馈"
};

function habitDetails(invoke, habitId, expanded) {
  const details = document.createElement("details");
  details.className = "habit-detail";
  const body = document.createElement("div");
  body.setAttribute("role", "status");
  details.append(textElement("summary", "查看养成进度"), body);
  let loading = false;
  let loaded = false;
  async function load() {
    if (!details.open || loading || loaded) return;
    loading = true;
    body.replaceChildren(textElement("p", "正在读取养成进度…"));
    try {
      const [score, training] = await Promise.all([
        invoke("get_habit_progress", { habitId }),
        invoke("get_habit_training", { habitId }).catch(() => null)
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
      body.replaceChildren(...detailsRows);
      loaded = true;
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

export function initializeAccountPanel(invoke) {
  let accountBusy = false;
  let accountId = null;
  let signedIn = false;
  let habitListDirty = true;
  let habitLoad = null;
  let habitDetailsById = new Map();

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
    el("list-hint").textContent = habits.length
      ? (habits.length === 50 ? "显示最多 50 项未归档习惯。" : "")
      : "当前没有未归档习惯。";
    const detailsById = new Map();
    const cards = habits.map((habit) => {
      const card = document.createElement("article");
      card.className = "habit-card";
      card.append(textElement("h3", habit.title ?? "未命名习惯"));
      if (habit.action) card.append(textElement("p", habit.action));
      if (habit.cue) card.append(textElement("p", "触发情境：" + habit.cue));
      const details = habitDetails(invoke, habit.id, habitDetailsById.get(habit.id)?.open);
      detailsById.set(habit.id, details);
      card.append(textElement("small", "执行记录 " + (habit._count?.events ?? 0) + " 条"), details);
      return card;
    });
    habitDetailsById = detailsById;
    el("habit-list").replaceChildren(...cards);
  }

  function markHabitsDirty() {
    habitListDirty = true;
    habitLoad = null;
  }

  function readHabits() {
    if (habitLoad) return habitLoad;
    const pending = Promise.resolve().then(() => invoke("get_habits")).then((data) => {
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
  return { recheckSession, showHabits, invalidateHabits };
}
