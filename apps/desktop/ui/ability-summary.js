import { el, status } from "./dom.js";

const abilities = ["thinking", "expression", "observation", "prediction"];
const trends = { improving: "改善", stable: "维持", declining: "下降", unknown: "待观察" };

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
  const settings = el("display-settings");
  const visibility = el("home-ability-visible");

  function render() {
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
    for (const code of abilities) {
      const item = entries?.find((row) => row.abilityCode === code);
      const level = item?.level ?? null;
      el(`ability-level-${code}`).textContent = level === null ? "—" : String(level);
      el(`ability-state-${code}`).textContent = !entries ? "" : level === null ? "待积累"
        : item.stale ? "历史表现" : (trends[item.trend] ?? trends.unknown);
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
      }
    }
  }

  function setAccount(detail) {
    const nextUser = detail?.userId ?? null;
    if (!detail?.sessionChanged && userId === nextUser && workspace === (detail?.workspace === true)) return;
    generation += 1;
    userId = nextUser;
    workspace = detail?.workspace === true;
    visible = detail?.homeAbilityVisible !== false;
    entries = null;
    loading = failed = saving = false;
    dirty = true;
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
        if (visible && !loading && (entries === null || failed)) dirty = true;
        void refresh();
      }
    }
  }

  function invalidate() {
    dirty = true;
    void refresh();
  }

  document.addEventListener?.("account-ready", (event) => setAccount(event.detail));
  document.addEventListener?.("account-signed-out", () => setAccount(null));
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
    showWorkspace: () => { if (!loading && entries === null) dirty = true; void refresh(); }
  };
}
