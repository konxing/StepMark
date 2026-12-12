import { el, status, textElement } from "./dom.js";
import { acceptGoalPage, newGoalPages } from "./goal-pages.js";

const GOAL_STATUS = {
  PENDING: "待开始",
  ACTIVE: "进行中",
  PAUSED: "暂缓",
  COMPLETED: "已完成",
  CANCELLED: "已取消",
  ARCHIVED: "已归档",
  SKIPPED: "已跳过"
};

function progressText(goal) {
  const derived = goal.derivedProgress;
  if (!derived) return "尚无进展记录";
  if (derived.percent !== null) {
    const detail =
      goal.progressMode === "quantity" && derived.completed !== null
        ? `已完成 ${derived.completed}`
        : `已完成 ${derived.completedStages}/${derived.totalStages} 阶段`;
    return `${derived.percent}% · ${detail}`;
  }
  if (derived.totalStages > 0) {
    return `已完成 ${derived.completedStages}/${derived.totalStages} 阶段`;
  }
  return derived.latestProgressAtMs != null ? "已有进展反馈，详见记录" : "尚无进展记录";
}

function goalCard(invoke, reload, goal, current, discussGoal) {
  const card = document.createElement("article");
  card.className = "habit-card";
  const heading = document.createElement("div");
  heading.className = "goal-card-heading";
  heading.append(
    textElement("h3", goal.title ?? "未命名目标"),
    textElement("small", GOAL_STATUS[goal.status] ?? goal.status, "goal-status")
  );
  card.append(heading, textElement("p", progressText(goal)));
  if (Number.isFinite(goal.derivedProgress?.percent)) {
    const bar = document.createElement("progress");
    bar.className = "goal-progress";
    bar.max = 100;
    bar.value = goal.derivedProgress.percent;
    bar.setAttribute("aria-label", goal.title + "进度");
    card.append(bar);
  }
  if (goal.currentStageTitle) card.append(textElement("p", "当前阶段 · " + goal.currentStageTitle, "goal-current-stage"));
  if (goal.nextAction) card.append(textElement("p", "下一步 · " + goal.nextAction, "goal-next-action"));

  const details = document.createElement("details");
  const body = document.createElement("div");
  body.setAttribute("role", "status");
  details.append(textElement("summary", "查看计划与进展"), body);
  let loaded = false;
  let loading = false;
  details.addEventListener("toggle", async () => {
    if (!current() || !details.open || loaded || loading) return;
    loading = true;
    body.replaceChildren(textElement("p", "正在读取…"));
    try {
      const detail = await invoke("get_goal_detail", { goalId: goal.id });
      if (!current()) return;
      const { goal: updated } = detail;
      const stages = (detail.stages ?? [])
        .filter((stage) => stage.planVersion === updated.planVersion)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const sections = [];
      const section = (title, ...children) => {
        const group = textElement("section", "", "goal-detail-group");
        group.append(textElement("h4", title), ...children);
        sections.push(group);
      };
      section("目标与完成标准", textElement("p", updated.description || updated.title),
        textElement("p", updated.completionCriterion || "待补充完成标准"));
      const activeStage = stages.find((stage) => stage.stageKey === updated.derivedProgress?.currentStageKey);
      section("当前阶段与下一步", textElement("p", activeStage?.title || progressText(updated)),
        textElement("p", updated.nextAction || "待记录下一步"));
      const issues = updated.derivedProgress?.openIssues ?? [];
      if (issues.length) sections.at(-1).append(textElement("small", "尚未解决：" + issues.join("；")));
      if (stages.length) {
        const list = document.createElement("ol");
        for (const stage of stages) {
          const item = textElement("li", `${stage.title} · ${GOAL_STATUS[stage.status] ?? stage.status}`);
          if (stage.content) item.append(textElement("small", stage.content));
          if (stage.completionCriterion) item.append(textElement("small", "验收：" + stage.completionCriterion));
          list.append(item);
        }
        section("阶段列表", list);
      }
      const recent = (detail.evidence ?? []).slice(0, 5);
      if (recent.length) {
        const list = document.createElement("ul");
        for (const row of recent) {
          const suffix = row.reviewStatus !== "active" ? (row.reviewStatus === "withdrawn" ? "（已撤回）" : "（已更正）") : "";
          list.append(textElement("li", row.quote + suffix));
        }
        section("最近证据", list);
      }
      body.replaceChildren(...sections);
      loaded = true;
    } catch {
      if (current()) body.replaceChildren(textElement("p", "暂时无法读取。可收起后重试，或在网页查看。"));
    } finally {
      loading = false;
    }
  });
  details.className = "habit-detail";

  const actions = document.createElement("div");
  actions.className = "actions";
  const menu = document.createElement("details");
  menu.className = "goal-menu";
  const moreActions = textElement("summary", "更多操作", "quiet");
  moreActions.setAttribute("aria-label", `更多操作：${goal.title ?? "未命名目标"}`);
  const menuItems = document.createElement("div");
  menuItems.className = "goal-menu-items";
  menu.append(moreActions, menuItems);
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    event.preventDefault();
    menu.open = false;
    moreActions.focus();
  });
  let saving = false;
  async function change(target) {
    if (saving || !current()) return;
    saving = true;
    status("goal-status", "正在更新…");
    try {
      await invoke("set_goal_status", {
        goalId: goal.id,
        status: target,
        expectedRevision: goal.revision
      });
      if (!current()) return;
      status("goal-status", "");
      if (document.activeElement === moreActions) el("goal-refresh").focus();
      await reload();
    } catch (error) {
      if (current()) status("goal-status", String(error), true);
    } finally {
      saving = false;
    }
  }
  const button = (label, target) => {
    const item = textElement("button", label, "quiet");
    item.type = "button";
    item.addEventListener("click", () => {
      menu.open = false;
      moreActions.focus();
      void change(target);
    });
    return item;
  };
  const discuss = textElement("button", "与 AI 讨论", "text-button");
  discuss.type = "button";
  discuss.addEventListener("click", () => {
    if (current() && !saving) discussGoal({ id: goal.id, title: goal.title });
  });
  actions.append(discuss);
  if (goal.status === "PENDING") menuItems.append(button("开始", "ACTIVE"));
  if (goal.status === "ACTIVE") menuItems.append(button("暂停", "PAUSED"));
  if (goal.status === "PAUSED") menuItems.append(button("恢复", "ACTIVE"));
  if (goal.status === "ACTIVE" || goal.status === "PENDING")
    menuItems.append(button("完成", "COMPLETED"));
  if (goal.status !== "ARCHIVED") menuItems.append(button("归档", "ARCHIVED"));
  const web = textElement("button", "在网页讨论 ↗", "quiet");
  web.type = "button";
  web.addEventListener("click", () => {
    if (!current()) return;
    menu.open = false;
    moreActions.focus();
    void invoke("open_goal_workspace", { goalId: goal.id }).catch((error) =>
      current() && status("goal-status", String(error), true));
  });
  menuItems.append(web);
  actions.append(menu);
  card.append(actions, details);
  return card;
}

export function initializeGoalsPanel(invoke, discussGoal) {
  let connected = false;
  let selected = "habits";
  let pages = newGoalPages();

  function selectGrowthView(view) {
    selected = view;
    const showGoals = connected && selected === "goals";
    el("habits-title").textContent = showGoals ? "目标计划" : "习惯成长";
    if (!el("view-habits").hidden) {
      el(showGoals ? "sidebar-habits" : "sidebar-goals").removeAttribute("aria-current");
      el(showGoals ? "sidebar-goals" : "sidebar-habits").setAttribute("aria-current", "page");
    }
    el("show-habits").setAttribute("aria-pressed", String(!showGoals));
    el("show-goals").setAttribute("aria-pressed", String(showGoals));
    el("habit-panel").hidden = showGoals;
    el("goal-panel").hidden = !showGoals;
  }

  async function reload() {
    if (!connected || !invoke) return;
    pages = newGoalPages();
    el("goal-list").replaceChildren();
    el("goal-list-inactive").replaceChildren();
    el("goal-inactive-group").hidden = true;
    el("goal-hint").textContent = "";
    await more();
  }

  async function more() {
    const load = pages;
    const offset = load.nextOffset;
    if (!connected || load.loading || offset === null) return;
    const current = () => connected && pages === load;
    load.loading = true;
    el("goal-more").hidden = false;
    el("goal-more").disabled = true;
    el("goal-more").textContent = "正在读取…";
    status("goal-status", "");
    try {
      const data = await invoke("get_goals", { offset });
      if (!current()) return;
      const items = acceptGoalPage(load, offset, data);
      const active = items.filter((goal) => ["ACTIVE", "PENDING", "PAUSED"].includes(goal.status));
      const inactive = items.filter(
        (goal) => !["ACTIVE", "PENDING", "PAUSED"].includes(goal.status)
      );
      const card = (goal) => goalCard(invoke, reload, goal, current, discussGoal);
      el("goal-list").replaceChildren(...active.map(card));
      const inactiveContainer = el("goal-list-inactive");
      inactiveContainer.replaceChildren(...inactive.map(card));
      el("goal-inactive-group").hidden = inactive.length === 0;
      el("goal-hint").textContent = items.length
        ? (active.length === 0 ? "暂无进行中或待开始的目标。" : "")
        : "暂无目标。和 AI 说说你想做成什么，或直接请它添加目标。";
      status("goal-status", "");
    } catch (error) {
      if (current()) status("goal-status", String(error), true);
    } finally {
      load.loading = false;
      if (current()) {
        el("goal-more").hidden = load.nextOffset === null;
        el("goal-more").textContent = offset === 0 && load.nextOffset === 0 ? "重新读取" : "加载更多目标";
        el("goal-more").disabled = false;
      }
    }
  }

  function setConnected(value) {
    pages = newGoalPages();
    connected = value;
    el("goal-list").replaceChildren();
    el("goal-list-inactive").replaceChildren();
    el("goal-hint").textContent = "";
    el("goal-inactive-group").hidden = true;
    el("goal-more").hidden = true;
    status("goal-status", "");
    el("growth-segments").hidden = !connected;
    selectGrowthView(connected ? selected : "habits");
    if (connected) void reload();
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("account-ready", (event) => setConnected(event.detail?.workspace === true));
    document.addEventListener("account-signed-out", () => setConnected(false));
    document.addEventListener("goals-changed", () => void reload());
    document.addEventListener("pointerdown", (event) => {
      for (const menu of document.querySelectorAll(".goal-menu[open]")) {
        if (!menu.contains(event.target)) menu.open = false;
      }
    });
  }
  el("show-habits").addEventListener("click", () => selectGrowthView("habits"));
  el("show-goals").addEventListener("click", () => selectGrowthView("goals"));
  el("sidebar-habits").addEventListener("click", () => selectGrowthView("habits"));
  el("sidebar-goals").addEventListener("click", () => {
    el("sidebar-habits").click();
    selectGrowthView("goals");
  });
  el("sidebar-abilities").addEventListener("click", () =>
    void invoke("open_ability_workspace").catch(error => status("goal-status", String(error), true)));
  el("sidebar-practices").addEventListener("click", () =>
    void invoke("open_growth_practices").catch(error => status("goal-status", String(error), true)));
  el("goal-refresh").addEventListener("click", () => void reload());
  el("goal-more").addEventListener("click", () => void more());
  el("plan-goal-in-chat").addEventListener("click", () => {
    if (connected) discussGoal({});
  });
  el("goal-workspace").addEventListener(
    "click",
    () =>
      void invoke("open_goal_workspace", { goalId: null }).catch((error) =>
        status("goal-status", String(error), true)
      )
  );
  setConnected(false);
  return { reload, setConnected };
}
