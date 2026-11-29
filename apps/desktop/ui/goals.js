import { el, status, textElement } from "./dom.js";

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

function goalCard(invoke, reload, goal) {
  const card = document.createElement("article");
  card.className = "habit-card";
  const heading = document.createElement("div");
  heading.className = "goal-card-heading";
  heading.append(
    textElement("h3", goal.title ?? "未命名目标"),
    textElement("small", GOAL_STATUS[goal.status] ?? goal.status, "goal-status")
  );
  card.append(heading, textElement("p", progressText(goal)));
  if (goal.nextAction) card.append(textElement("small", "下一步：" + goal.nextAction));

  const details = document.createElement("details");
  const body = document.createElement("div");
  details.append(textElement("summary", "查看计划与进展"), body);
  let loaded = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || loaded) return;
    body.replaceChildren(textElement("p", "正在读取…"));
    try {
      const detail = await invoke("get_goal_detail", { goalId: goal.id });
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
      body.replaceChildren(textElement("p", "暂时无法读取。可收起后重试，或在网页查看。"));
    }
  });
  details.className = "habit-detail";
  card.append(details);

  const actions = document.createElement("div");
  actions.className = "goal-actions";
  let saving = false;
  async function change(target) {
    if (saving) return;
    saving = true;
    status("goal-status", "正在更新…");
    try {
      await invoke("set_goal_status", {
        goalId: goal.id,
        status: target,
        expectedRevision: goal.revision
      });
      status("goal-status", "");
      await reload();
    } catch (error) {
      status("goal-status", String(error), true);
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
        status("goal-status", String(error), true)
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
  let generation = 0;

  async function reload() {
    if (!connected || !invoke) return;
    const current = ++generation;
    try {
      const data = await invoke("get_goals");
      if (current !== generation) return;
      const items = data.items ?? [];
      const active = items.filter((goal) => ["ACTIVE", "PENDING", "PAUSED"].includes(goal.status));
      const inactive = items.filter(
        (goal) => !["ACTIVE", "PENDING", "PAUSED"].includes(goal.status)
      );
      el("goal-list").replaceChildren(...active.map((goal) => goalCard(invoke, reload, goal)));
      const inactiveContainer = el("goal-list-inactive");
      inactiveContainer.replaceChildren(...inactive.map((goal) => goalCard(invoke, reload, goal)));
      el("goal-inactive-group").hidden = inactive.length === 0;
      el("goal-hint").textContent = items.length
        ? "目标进展来自你的反馈；桌面端可查看计划与调整状态。"
        : "暂无目标。打开目标工作区即可创建目标或与 AI 规划。";
      status("goal-status", "");
    } catch (error) {
      if (current === generation) status("goal-status", String(error), true);
    }
  }

  function setConnected(value) {
    generation += 1;
    connected = value;
    el("goal-list").replaceChildren();
    el("goal-list-inactive").replaceChildren();
    el("goal-hint").textContent = "";
    status("goal-status", "");
    el("goal-panel").hidden = !connected;
    if (connected) void reload();
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("account-ready", () => setConnected(true));
    document.addEventListener("account-signed-out", () => setConnected(false));
  }
  el("goal-refresh").addEventListener("click", () => void reload());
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
