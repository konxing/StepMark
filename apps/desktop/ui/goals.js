import { el, status, textElement } from "./dom.js";
import { acceptGoalPage, newGoalPages } from "./goal-pages.js";

const GOAL_STATUS = {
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
  if (derived.percent !== null) {
    const detail =
      goal.progressMode === "quantity" && derived.completed !== null
        ? `已完成 ${derived.completed}`
        : `已完成 ${derived.completedStages}/${derived.totalStages} 阶段`;
    return `${derived.percent}% · ${detail}`;
  }
  if (derived.totalStages > 0) {
    return `当前阶段 ${derived.currentStageKey ?? "待定"} · ${derived.completedStages}/${derived.totalStages} 阶段`;
  }
  return derived.latestProgressAtMs != null ? "已有进展反馈，详见记录" : "尚无进展记录";
}

function goalCard(invoke, reload, goal, current) {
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
  if (goal.nextAction) card.append(textElement("small", "下一步：" + goal.nextAction));

  const details = document.createElement("details");
  const body = document.createElement("div");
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
      const rows = [];
      const stages = (detail.stages ?? [])
        .filter((stage) => stage.planVersion === detail.goal.planVersion)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      for (const stage of stages) {
        rows.push(
          textElement(
            "p",
            `${stage.title} · ${stage.status === "COMPLETED" ? "已完成" : stage.status === "ACTIVE" ? "当前" : "未开始"}`
          )
        );
        if (stage.content) rows.push(textElement("small", stage.content));
        if (stage.completionCriterion)
          rows.push(textElement("small", "验收：" + stage.completionCriterion));
      }
      const issues = detail.goal?.derivedProgress?.openIssues ?? [];
      if (issues.length) rows.push(textElement("p", "尚未解决：" + issues.join("；")));
      const recent = (detail.evidence ?? []).slice(0, 5);
      for (const row of recent) {
        rows.push(
          textElement(
            "small",
            row.quote +
              (row.reviewStatus !== "active"
                ? "（已" + (row.reviewStatus === "withdrawn" ? "撤回" : "更正") + "）"
                : "")
          )
        );
      }
      if (!rows.length) rows.push(textElement("p", "还没有进展记录。"));
      body.replaceChildren(...rows);
      loaded = true;
    } catch {
      if (current()) body.replaceChildren(textElement("p", "暂时无法读取。可收起后重试，或在网页查看。"));
    } finally {
      loading = false;
    }
  });
  details.className = "habit-detail";
  card.append(details);

  const actions = document.createElement("div");
  actions.className = "goal-actions";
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
    item.addEventListener("click", () => void change(target));
    return item;
  };
  const discuss = textElement("button", "与 AI 讨论", "quiet");
  discuss.type = "button";
  discuss.addEventListener(
    "click",
    () =>
      void invoke("open_goal_workspace", { goalId: goal.id }).catch((error) =>
        current() && status("goal-status", String(error), true)
      )
  );
  actions.append(discuss);
  if (goal.status === "PENDING") actions.append(button("开始", "ACTIVE"));
  if (goal.status === "ACTIVE") actions.append(button("暂停", "PAUSED"));
  if (goal.status === "PAUSED") actions.append(button("恢复", "ACTIVE"));
  if (goal.status === "ACTIVE" || goal.status === "PENDING")
    actions.append(button("完成", "COMPLETED"));
  if (goal.status !== "ARCHIVED") actions.append(button("归档", "ARCHIVED"));
  if (actions.childElementCount) card.append(actions);
  return card;
}

export function initializeGoalsPanel(invoke) {
  let connected = false;
  let pages = newGoalPages();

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
      el("goal-list").replaceChildren(...active.map((goal) => goalCard(invoke, reload, goal, current)));
      const inactiveContainer = el("goal-list-inactive");
      inactiveContainer.replaceChildren(...inactive.map((goal) => goalCard(invoke, reload, goal, current)));
      el("goal-inactive-group").hidden = inactive.length === 0;
      el("goal-hint").textContent = items.length
        ? "目标进展来自你的反馈；桌面端可查看计划与调整状态。"
        : "暂无目标。打开目标工作区即可创建目标或与 AI 规划。";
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
    el("goal-panel").hidden = !connected;
    if (connected) void reload();
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("account-ready", (event) => setConnected(event.detail?.workspace === true));
    document.addEventListener("account-signed-out", () => setConnected(false));
    document.addEventListener("goals-changed", () => void reload());
  }
  el("goal-refresh").addEventListener("click", () => void reload());
  el("goal-more").addEventListener("click", () => void more());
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
