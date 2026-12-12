import { el, status, textElement } from "./dom.js";

const defaults = [
  { abilityCode: "thinking", title: "思维能力" },
  { abilityCode: "expression", title: "表达能力" },
  { abilityCode: "observation", title: "观察能力" },
  { abilityCode: "prediction", title: "预测能力" }
];
const statuses = { insufficient: "证据不足", forming: "初步估计", established: "已有多次表现支持" };

export function describeAbilityScore(item) {
  const track = item?.scale === "0_100" && item.overallScore == null ? item.displayedTrack : null;
  const score = item?.scale === "0_100" ? item.overallScore ?? track?.score ?? null : null;
  const state = item?.stale ? "需要近期材料" : statuses[item?.evidenceStatus] ?? "证据不足";
  return {
    score,
    scoreText: score === null ? "未评估" : `${score.toFixed(1)} / 100`,
    trackLabel: track?.label ?? "",
    statusText: [item?.updating && "正在更新证据", state,
      track && `已覆盖 ${item.coverage.observed}/${item.coverage.required} 项`].filter(Boolean).join(" · ")
  };
}

export function initializeAbilitySummary(invoke, { stopDictation, recheckSession }) {
  let userId = null;
  let workspace = false;
  let generation = 0;
  let visible = true;
  let entries = null;
  let dirty = true;
  let loading = false;
  let failed = false;
  let saving = false;
  let selection = defaults.map((item) => item.abilityCode);
  let followUp = null;
  const settings = el("display-settings");
  const visibility = el("home-ability-visible");
  const options = el("home-ability-options");

  function render(restoreFocus) {
    el("home-ability-summary").hidden = !visible;
    el("open-ability-workspace").hidden = visible;
    visibility.checked = visible;
    visibility.disabled = !userId || saving;
    el("hide-ability-summary").disabled = visibility.disabled;
    el("retry-ability-summary").hidden = !failed || loading;
    const message = !userId ? "连接账号后查看能力概览。" : !workspace
      ? "重新授权桌面工作台后可查看能力概览。"
      : failed ? (entries ? "更新未成功，显示上次读取的结果。" : "暂时无法读取能力概览。")
      : loading ? (entries ? "正在更新…" : "正在读取…") : "";
    status("ability-summary-status", message, failed);
    const catalog = entries?.filter((item) => item.scale === "0_100") ?? [];
    const available = catalog.length ? catalog : defaults;
    const selected = selection.map((code) => available.find((item) => item.abilityCode === code)).filter(Boolean);
    const rows = selected.length ? selected : defaults;
    const rated = rows.filter(item => item.scale === "0_100" && item.overallScore != null);
    const partial = rows.filter(item => item.scale === "0_100" && item.overallScore == null && item.displayedTrack);
    el("ability-brief").textContent = !entries || failed ? "" : [
      rated.length ? `${rated.length} 项有整体估计` : "整体未评估",
      partial.length ? `${partial.length} 项仅有专项表现` : "",
      rows.some(item => item.stale) ? "有历史证据待更新" : ""
    ].filter(Boolean).join(" · ");
    el("ability-summary-intro").hidden = !entries || catalog.some((item) => describeAbilityScore(item).score !== null);
    el("ability-summary-grid").setAttribute("aria-busy", String(loading));
    el("ability-summary-grid").replaceChildren(...rows.map((item) => {
      const view = describeAbilityScore(item);
      const card = document.createElement("div");
      const body = document.createElement("dd");
      if (view.trackLabel) body.append(textElement("span", `专项 · ${view.trackLabel}`, "ability-track-label"));
      body.append(textElement("strong", entries ? view.scoreText : "—", view.score === null ? "ability-unrated" : ""));
      if (entries) body.append(textElement("span", view.statusText));
      if (item.coverage && !view.trackLabel)
        body.append(textElement("span", `已覆盖 ${item.coverage.observed}/${item.coverage.required} 项`));
      if (view.score !== null && item.scoreBasis) {
        body.append(textElement("span", item.scoreBasis.conditions, "ability-score-source"));
        if (item.scoreBasis.breakdown) body.append(textElement("span", item.scoreBasis.breakdown, "ability-score-source"));
      }
      card.append(textElement("dt", item.title), body);
      return card;
    }));
    const coverage = el("ability-task-coverage");
    const notes = failed || loading ? [] : rows.filter(item => item.taskCoverageNote && describeAbilityScore(item).score !== null);
    coverage.replaceChildren(...notes.map(item => textElement("p", `${item.title} · ${item.taskCoverageNote}`, "subtle")));
    coverage.hidden = !notes.length;
    el("home-ability-selection").hidden = !visible || !catalog.length;
    const focused = restoreFocus ?? document.activeElement?.dataset?.abilityCode;
    options.replaceChildren(...catalog.map((item) => {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.abilityCode = item.abilityCode;
      checkbox.checked = rows.some((row) => row.abilityCode === item.abilityCode);
      checkbox.disabled = visibility.disabled || (checkbox.checked ? rows.length === 1 : rows.length === 6);
      checkbox.addEventListener("change", () => {
        const selectedCodes = rows.map((row) => row.abilityCode);
        const codes = checkbox.checked ? [...selectedCodes, item.abilityCode]
          : selectedCodes.filter((code) => code !== item.abilityCode);
        void setSelection(codes, item.abilityCode);
      });
      const label = document.createElement("label");
      label.append(checkbox, textElement("span", item.title));
      return label;
    }));
    if (focused) {
      const replacement = [...options.querySelectorAll("input")].find((input) => input.dataset.abilityCode === focused);
      if (replacement && !replacement.disabled) replacement.focus();
      else if (!saving) (options.querySelector("input:not(:disabled)") ?? settings.querySelector("summary"))?.focus();
    }
  }

  function scheduleFollowUp() {
    clearTimeout(followUp);
    if (visible && !failed && !document.hidden && !el("view-workspace").hidden && entries?.some((item) => item.updating)) {
      followUp = setTimeout(invalidate, 5000);
    }
  }

  async function refresh() {
    if (!invoke || !userId || !workspace || !visible || loading || !dirty || el("view-workspace").hidden) return;
    const request = generation;
    loading = true;
    dirty = false;
    failed = false;
    render();
    try {
      const result = await invoke("get_ability_summary");
      if (request === generation && !dirty) entries = result.abilities;
    } catch {
      if (request !== generation) return;
      await recheckSession();
      if (request === generation) failed = true;
    } finally {
      if (request === generation) {
        loading = false;
        render();
        if (dirty) void refresh();
        else scheduleFollowUp();
      }
    }
  }

  function setAccount(detail) {
    const nextUser = detail?.userId ?? null;
    if (!detail?.sessionChanged && userId === nextUser && workspace === (detail?.workspace === true)) return;
    generation += 1;
    userId = nextUser;
    el("ability-evidence").open = false;
    workspace = detail?.workspace === true;
    visible = detail?.homeAbilityVisible !== false;
    selection = Array.isArray(detail?.homeAbilitySelection) && detail.homeAbilitySelection.length
      ? detail.homeAbilitySelection : defaults.map((item) => item.abilityCode);
    entries = null;
    loading = failed = saving = false;
    dirty = true;
    clearTimeout(followUp);
    settings.open = false;
    status("home-ability-preference-status", "");
    render();
    void refresh();
  }

  async function setVisibility(next) {
    if (!userId || saving || next === visible) return;
    const request = generation;
    const previous = visible;
    visible = next;
    saving = true;
    status("home-ability-preference-status", "");
    render();
    try {
      await invoke("set_home_ability_visibility", { visible: next, userId });
    } catch {
      if (request !== generation) return;
      await recheckSession();
      if (request !== generation) return;
      visible = previous;
      settings.open = true;
      status("home-ability-preference-status", "无法保存显示设置，请重试。", true);
    } finally {
      if (request === generation) {
        saving = false;
        render();
        if (visible) dirty = true;
        void refresh();
        scheduleFollowUp();
      }
    }
  }

  async function setSelection(codes, focusCode) {
    if (!userId || saving || !codes.length || codes.length > 6) return;
    const request = generation;
    const previous = selection;
    saving = true;
    selection = codes;
    status("home-ability-preference-status", "");
    render();
    try {
      await invoke("set_home_ability_selection", { codes, userId });
    } catch {
      if (request !== generation) return;
      await recheckSession();
      if (request !== generation) return;
      selection = previous;
      status("home-ability-preference-status", "无法保存首页能力，请重试。", true);
    } finally {
      if (request === generation) {
        saving = false;
        render(focusCode);
      }
    }
  }

  function invalidate() {
    dirty = true;
    void refresh();
  }

  document.addEventListener?.("account-ready", (event) => setAccount(event.detail));
  document.addEventListener?.("account-signed-out", () => setAccount(null));
  document.addEventListener?.("visibilitychange", () => { if (!document.hidden) invalidate(); });
  visibility.addEventListener("change", () => void setVisibility(visibility.checked));
  el("hide-ability-summary").addEventListener("click", () => {
    void setVisibility(false);
    settings.querySelector("summary").focus();
  });
  settings.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !settings.open) return;
    settings.open = false;
    settings.querySelector("summary").focus();
  });
  document.addEventListener?.("pointerdown", (event) => {
    if (settings.open && !settings.contains(event.target)) settings.open = false;
  });
  el("retry-ability-summary").addEventListener("click", invalidate);
  for (const id of ["open-ability-workspace", "ability-summary-details"]) {
    el(id).disabled = !invoke;
    el(id).addEventListener("click", () => {
      stopDictation();
      void invoke("open_ability_workspace").catch(() => status("work-status", "无法打开网页能力详情。", true));
    });
  }
  render();
  return {
    invalidate,
    showWorkspace: () => { invalidate(); scheduleFollowUp(); }
  };
}
