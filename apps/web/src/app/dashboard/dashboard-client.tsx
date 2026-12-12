"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { withHabitCalendar } from "./habit-calendar-query";
import { pageAccountHeaders } from "@/lib/page-account";
import AbilitySummary, { defaultHomeAbilities } from "./ability-summary";
import AssistantChatPanel from "./assistant-chat-panel";
import CapabilityCoachPanel from "./capability-coach-panel";
import GoalPanel from "./goal-panel";
import HabitGrowthPanel from "./habit-growth-panel";
import HabitInsightsPanel, { type HabitInsights } from "./habit-insights-panel";
import HabitOpportunityHistory, {
  opportunityFlags,
  sameOpportunityState,
  type CorrectionHistory,
  type OpportunityCorrection,
  type OpportunityEvent,
  type OpportunityKind
} from "./habit-opportunity-history";
import MeasurementEvidencePanel from "./measurement-evidence-panel";
import HabitAbilityResearchPanel from "./habit-ability-research-panel";
import type { AbilityCode } from "@stepmark/contracts";
import { useAbilityEvidence } from "./use-ability-evidence";
import { WorkbenchIcon, type WorkbenchIconName } from "./workbench-icon";
import { abilityDisplayNames } from "./ability-labels";
import type { GoalSummaryRow } from "./goal-view-types";
import { filterHabits, habitEvidenceSummary, type HabitEvidenceDisplay } from "./habit-evidence-display";

type WorkbenchView = "assistant" | "goals" | "habits" | "ability";

const viewTitles: Record<WorkbenchView, string> = {
  assistant: "AI 对话",
  goals: "目标计划",
  habits: "习惯养成",
  ability: "我的能力"
};

const navigation: { href: string; view?: WorkbenchView; label: string; icon: WorkbenchIconName }[] = [
  { href: "#workbench", view: "assistant", label: viewTitles.assistant, icon: "spark" },
  { href: "#goals", view: "goals", label: viewTitles.goals, icon: "target" },
  { href: "#habit-records", view: "habits", label: viewTitles.habits, icon: "leaf" },
  { href: "/growth", label: "自主实践", icon: "training" },
  { href: "#ability", view: "ability", label: viewTitles.ability, icon: "bars" }
];

function viewForHash(hash: string): WorkbenchView {
  if (hash === "#goals" || /^#goal-[0-9a-f-]{36}$/i.test(hash)) return "goals";
  if (hash === "#habit-records" || hash === "#habit-reviews" || hash === "#habit-progress" || hash === "#habit-history")
    return "habits";
  if (hash === "#ability" || hash === "#assessment-records" || hash === "#work-evidence")
    return "ability";
  return "assistant";
}

type Habit = {
  id: string;
  title: string;
  cue: string | null;
  action: string;
  createdAt: string;
  growth?: HabitEvidenceDisplay & { phase: string; phaseLabel?: string; minimumAction: string | null; trigger?: string | null; note: string } | null;
  _count: { events: number; checks: number };
};

function HabitEvidenceSummary({ growth }: { growth: Habit["growth"] }) {
  const labels = habitEvidenceSummary(growth);
  return <>
    <small>{labels.execution}</small>
    <small>{labels.initiation}</small>
  </>;
}
type DueHabitReview = {
  habitId: string;
  title: string;
  progress: number;
  reviewReason: string;
};

export default function DashboardClient({ email, userId }: { email: string; userId: string }) {
  const [habits, setHabits] = useState<Habit[]>([]);
  const [habitSearch, setHabitSearch] = useState("");
  const [feedbackOnly, setFeedbackOnly] = useState(false);
  const habitFiltersActive = habits.length > 1 && Boolean(habitSearch.trim() || feedbackOnly);
  const feedbackHabits = filterHabits(habits, habitSearch, true);
  const visibleHabits = !habitFiltersActive ? habits : feedbackOnly ? feedbackHabits : filterHabits(habits, habitSearch, false);
  const clearHabitFilters = useCallback(() => {
    setHabitSearch("");
    setFeedbackOnly(false);
  }, []);
  const [showManual, setShowManual] = useState(false);
  const [showCorrections, setShowCorrections] = useState(false);
  const [dueReviews, setDueReviews] = useState<DueHabitReview[]>([]);
  const [totalDue, setTotalDue] = useState<number | null>(null);
  const [sectionHash, setSectionHash] = useState("#workbench");
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(true);
  const [goals, setGoals] = useState<GoalSummaryRow[]>([]);
  const [goalsLoaded, setGoalsLoaded] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark" | "system">("system");
  const [systemDark, setSystemDark] = useState(false);
  const effectiveDark = theme === "dark" || (theme === "system" && systemDark);
  const [visited, setVisited] = useState<Record<WorkbenchView, boolean>>({
    assistant: true,
    goals: false,
    habits: false,
    ability: false
  });
  const [focusComposer, setFocusComposer] = useState(0);
  const [evidenceHost, setEvidenceHost] = useState<HTMLDivElement | null>(null);
  const view = viewForHash(sectionHash);
  const [habitsLoaded, setHabitsLoaded] = useState(false);
  const loadRequest = useRef(0);
  const [habitError, setHabitError] = useState(false);
  const [reviewError, setReviewError] = useState(false);
  const [goalError, setGoalError] = useState(false);
  const [title, setTitle] = useState("");
  const [action, setAction] = useState("");
  const [cue, setCue] = useState("");
  const [busy, setBusy] = useState(false);
  const [logoutState, setLogoutState] = useState<"idle" | "pending" | "unconfirmed">("idle");
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);
  const [trainingRevision, setTrainingRevision] = useState(0);
  const [assessmentVisited, setAssessmentVisited] = useState(true);
  const [assessmentOpen, setAssessmentOpen] = useState(true);
  const [comparisonKey, setComparisonKey] = useState<string | null>(null);
  const [abilityPreference, setAbilityPreference] = useState<{ userId: string; visible: boolean; selectedCodes: AbilityCode[] } | null>(null);
  const abilityPreferenceKey = `stepmark:home-abilities:v1:${userId}`;
  const abilitySelectionKey = `stepmark:home-ability-selection:v1:${userId}`;
  const currentPreference = abilityPreference?.userId === userId ? abilityPreference : null;
  const showAbilities = currentPreference?.visible ?? null;
  const abilityEvidence = useAbilityEvidence(
    userId,
    view === "ability" ? "complete" :
      view === "assistant" && showAbilities === true ? "summary" : null,
    comparisonKey
  );
  const abilityOptions = abilityEvidence.abilities?.filter((item) => item.scale === "0_100") ?? [];
  const availableSelections = currentPreference?.selectedCodes.filter((code) =>
    !abilityOptions.length || abilityOptions.some((item) => item.abilityCode === code));
  const selectedCodes = availableSelections?.length ? availableSelections : defaultHomeAbilities.map(([code]) => code);
  const detailRequest = useRef(0);
  const [reflectionEventId, setReflectionEventId] = useState<string | null>(null);
  const [events, setEvents] = useState<OpportunityEvent[]>([]);
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [correctionHistory, setCorrectionHistory] = useState<CorrectionHistory | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [insights, setInsights] = useState<HabitInsights | null>(null);
  const [goalRevision, setGoalRevision] = useState(0);

  useEffect(() => {
    let visible = true;
    let codes: AbilityCode[] = defaultHomeAbilities.map(([code]) => code);
    try {
      visible = localStorage.getItem(abilityPreferenceKey) !== "false";
      const saved = JSON.parse(localStorage.getItem(abilitySelectionKey) ?? "null") as unknown;
      if (Array.isArray(saved) && saved.length > 0 && saved.length <= 6 && saved.every((code) => typeof code === "string")) {
        codes = [...new Set(saved as AbilityCode[])];
      }
    } catch {
      // The view defaults to showing abilities when local storage is unavailable.
    }
    setAbilityPreference({ userId, visible, selectedCodes: codes });
  }, [userId, abilityPreferenceKey, abilitySelectionKey]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("stepmark:theme");
      if (saved === "light" || saved === "dark") setTheme(saved);
    } catch { /* Follow the current system appearance. */ }
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemDark(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("stepmark:theme", theme); } catch { /* Apply to this view. */ }
  }, [theme]);

  function changeAbilityVisibility(visible: boolean) {
    setAbilityPreference({ userId, visible, selectedCodes });
    if (visible) abilityEvidence.refresh();
    try {
      localStorage.setItem(abilityPreferenceKey, String(visible));
    } catch {
      // The selection still applies to this page.
    }
  }

  function changeAbilitySelection(code: AbilityCode, selected: boolean) {
    const codes = selected ? [...selectedCodes, code] : selectedCodes.filter((item) => item !== code);
    if (codes.length < 1 || codes.length > 6) return;
    setAbilityPreference({ userId, visible: showAbilities === true, selectedCodes: codes });
    try { localStorage.setItem(abilitySelectionKey, JSON.stringify(codes)); } catch { /* Keep the page selection. */ }
  }

  const load = useCallback(async () => {
    const request = ++loadRequest.current;
    const current = () => request === loadRequest.current;
    async function read<T>(url: string): Promise<T> {
      const response = await fetch(url, { cache: "no-store", headers: pageAccountHeaders(userId) });
      if (response.status === 401 && current()) location.assign("/login");
      if (!response.ok) throw new Error("LOAD_FAILED");
      return response.json();
    }
    // The side panels must not delay or invalidate the main list.
    void read<{ items: GoalSummaryRow[] }>("/api/v1/goals?status=ACTIVE").then(page => {
      if (!current()) return;
      if (!Array.isArray(page.items)) throw new Error("INVALID_GOALS");
      setGoals(page.items);
      setGoalsLoaded(true);
      setGoalError(false);
    }).catch(() => { if (current()) setGoalError(true); });
    void read<{ due: DueHabitReview[]; totalDue: number }>("/api/v1/habits/due").then(reviews => {
      if (!current()) return;
      if (!Array.isArray(reviews.due) || !Number.isInteger(reviews.totalDue)) throw new Error("INVALID_REVIEWS");
      setDueReviews(reviews.due);
      setTotalDue(reviews.totalDue);
      setReviewError(false);
    }).catch(() => {
      if (current()) {
        setReviewError(true);
        setTotalDue(null);
      }
    });
    try {
      const data = await read<{ habits: Habit[] }>(withHabitCalendar("/api/v1/habits"));
      if (!current()) return;
      if (!Array.isArray(data.habits)) throw new Error("INVALID_HABITS");
      setHabits(data.habits);
      if (data.habits.length < 2) clearHabitFilters();
      setHabitsLoaded(true);
      setHabitError(false);
      return true;
    } catch {
      if (!current()) return;
      setHabitError(true);
      return false;
    }
  }, [clearHabitFilters, userId]);

  useEffect(() => {
    void load();
  }, [load, visited.habits]);

  useEffect(() => {
    function followLink() {
      setSectionHash(location.hash || "#workbench");
      setMenuOpen(false);
    }
    followLink();
    window.addEventListener("hashchange", followLink);
    return () => window.removeEventListener("hashchange", followLink);
  }, []);

  useEffect(() => {
    setVisited((previous) => previous[view] ? previous : { ...previous, [view]: true });
  }, [view]);

  useEffect(() => {
    if (sectionHash === "#assessment-records") {
      setAssessmentOpen(true);
      setAssessmentVisited(true);
    }
  }, [sectionHash]);

  useEffect(() => {
    if (
      (view === "habits" && (sectionHash !== "#habit-progress" || selected)) ||
      (view === "ability" && (sectionHash !== "#work-evidence" || evidenceHost)) ||
      sectionHash === "#goals"
    ) {
      const target = document.getElementById(sectionHash.slice(1));
      if (sectionHash === "#work-evidence" && target instanceof HTMLDetailsElement) target.open = true;
      target?.scrollIntoView({ block: "start" });
    }
  }, [sectionHash, view, evidenceHost, selected, detailRevision]);

  const showComposer = useCallback(() => {
    if (location.hash !== "#assistant-records") location.hash = "#assistant-records";
    setSectionHash("#assistant-records");
    setFocusComposer((value) => value + 1);
  }, []);

  useEffect(() => {
    if (focusComposer) document.getElementById("assistant-message")?.focus({ preventScroll: true });
  }, [focusComposer]);

  function writeFailure(action: string, status?: number) {
    if (status === 403) return `${action}未保存，请刷新工作台并确认登录账户。`;
    return status && status >= 400 && status < 500 && status !== 408
      ? `${action}未保存，请核对输入和登录状态。`
      : `${action}结果未确认，请先刷新核对，避免重复提交。`;
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const res = await fetch("/api/v1/habits", {
        method: "POST",
        headers: { ...pageAccountHeaders(userId), "Content-Type": "application/json" },
        body: JSON.stringify({ title, action, cue: cue || undefined })
      });
      if (!res.ok) {
        setMessage(res.status === 409 ? "未添加，当前习惯数量已达到上限。" : writeFailure("添加习惯", res.status));
        return;
      }
      setTitle("");
      setAction("");
      setCue("");
      clearHabitFilters();
      setMessage((await load()) === false ? "习惯已添加，列表暂未更新。" : "习惯已添加。");
    } catch {
      setMessage(writeFailure("添加习惯"));
    } finally {
      setBusy(false);
    }
  }

  async function recordOpportunity(habitId: string, kind: OpportunityKind) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    // A calendar-day opportunity is only a lightweight tracking convenience.
    // It is NOT a validated indicator of automaticity.
    const today = new Date().toLocaleDateString("en-CA");
    const request = detailRequest.current;
    try {
      const res = await fetch("/api/v1/observations", {
        method: "POST",
        headers: { ...pageAccountHeaders(userId), "Content-Type": "application/json" },
        body: JSON.stringify({
          habitId,
          opportunityKey: `daily:${today}`,
          ...opportunityFlags[kind],
          occurredAt: new Date().toISOString()
        })
      });
      if (!res.ok && res.status !== 409) {
        if (request === detailRequest.current) setMessage(writeFailure("本次记录", res.status));
        return;
      }
      const parsed = res.ok ? await res.json().catch(() => null) as { event?: { id: string }; replayed?: boolean } | null : null;
      const loaded = await load();
      if (request !== detailRequest.current) return;
      const opened = await detail(habitId, kind === "done" ? (parsed?.event?.id ?? null) : null);
      if (opened === undefined) return;
      const names = {
        done: "执行已保存，可以补记这次启动感受。",
        missed: "已记录有机会但未执行。",
        no_cue: "记录为今天没有出现触发情境，不计为执行失败。"
      };
      const receipt = res.status === 409 ? "今天已有不同状态的记录，本次未覆盖。" :
        parsed?.replayed ? "本次已有相同记录，没有重复添加。" :
        !parsed?.event?.id ? "本次记录结果未确认，请先核对记录。" : names[kind];
      setMessage(receipt + (!opened || loaded === false ? "部分数据暂未更新，请刷新查看。" : ""));
    } catch {
      if (request === detailRequest.current) setMessage(writeFailure("本次记录"));
    } finally {
      setBusy(false);
    }
  }

  async function showCorrectionHistory(eventId: string, offset = 0) {
    if (historyBusy) return;
    const request = detailRequest.current;
    setHistoryBusy(true);
    try {
      const response = await fetch(
        "/api/v1/observations/" + encodeURIComponent(eventId) + "?offset=" + offset,
        { cache: "no-store", headers: pageAccountHeaders(userId) }
      );
      if (!response.ok) throw new Error("HISTORY_FAILED");
      const body = (await response.json()) as {
        corrections: OpportunityCorrection[];
        nextOffset: number | null;
      };
      if (request !== detailRequest.current) return;
      setCorrectionHistory((previous) => ({
        eventId,
        rows: offset === 0 ? body.corrections : [...(previous?.rows ?? []), ...body.corrections],
        nextOffset: body.nextOffset
      }));
    } catch {
      if (request === detailRequest.current) setMessage("更正历史读取失败，请稍后重试。");
    } finally {
      setHistoryBusy(false);
    }
  }

  async function correctOpportunity(event: OpportunityEvent, kind: OpportunityKind) {
    if (!selected || correcting) return;
    const { eligible, completed } = opportunityFlags[kind];
    if (sameOpportunityState(event, kind)) return;
    const request = detailRequest.current;
    setCorrecting(event.id);
    try {
      const res = await fetch("/api/v1/observations/" + encodeURIComponent(event.id), {
        method: "PUT",
        headers: { ...pageAccountHeaders(userId), "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: event.revision, eligible, completed })
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
        const code = data?.error?.code;
        if (request !== detailRequest.current) return;
        if (code === "STALE_OPPORTUNITY_REVISION") {
          const updated = await detail(selected, null, true, true);
          if (updated !== undefined) setMessage(updated
            ? "记录已在其他设备更改，已刷新记录，请重新选择。" : "记录已在其他设备更改，本次未覆盖，记录暂未更新。");
          return;
        }
        setMessage(
          code === "DELETE_LINKED_REFLECTION_FIRST"
            ? "这条执行记录关联了感受记录，请先在下方删除对应感受，再更正状态。"
            : writeFailure("更正", res.status)
        );
        return;
      }
      const receipt = await res.json().catch(() => null) as { event?: { id: string }; unchanged?: boolean } | null;
      abilityEvidence.refresh();
      const loaded = await load();
      if (request !== detailRequest.current) return;
      const updated = await detail(selected, null, true, true);
      if (updated === undefined) return;
      const status = receipt?.event?.id !== event.id ? "更正结果未确认，请先核对记录。" :
        receipt.unchanged ? "状态已一致，未新增更正。" : "更正已保存，可点击“更正历史”核对每次修改。";
      setMessage(status + (!updated || loaded === false ? "部分数据暂未更新，请刷新查看。" : ""));
    } catch {
      if (request === detailRequest.current) setMessage(writeFailure("更正"));
    } finally {
      setCorrecting(null);
    }
  }

  async function detail(id: string, eventId: string | null = null, reveal = true, openHistory = false) {
    const request = ++detailRequest.current;
    try {
      const [insightResponse, eventResponse] = await Promise.all([
        fetch(`/api/v1/habits/${encodeURIComponent(id)}/insights`, { cache: "no-store", headers: pageAccountHeaders(userId) }),
        fetch("/api/v1/observations?habitId=" + encodeURIComponent(id), { cache: "no-store", headers: pageAccountHeaders(userId) })
      ]);
      if (!insightResponse.ok || !eventResponse.ok) throw new Error();
      const [report, history] = await Promise.all([
        insightResponse.json() as Promise<HabitInsights>,
        eventResponse.json() as Promise<{ events: OpportunityEvent[] }>
      ]);
      if (request !== detailRequest.current) return;
      if (habitFiltersActive && !visibleHabits.some(habit => habit.id === id)) clearHabitFilters();
      setSelected(id);
      setReflectionEventId(eventId);
      setInsights(report);
      setEvents(history.events);
      setDetailRevision((value) => value + 1);
      setShowCorrections(openHistory);
      setCorrectionHistory(null);
      const destination = openHistory ? "#habit-history" : "#habit-progress";
      if (reveal && location.hash !== destination) location.hash = destination;
      return true;
    } catch {
      if (request !== detailRequest.current) return;
      setMessage("无法读取记录。");
      return false;
    }
  }

  async function logout() {
    setLogoutState("pending");
    try {
      const response = await fetch("/api/v1/auth/logout", { method: "POST" });
      if (!response.ok || (await response.json()).ok !== true) throw new Error("LOGOUT_UNCONFIRMED");
      location.replace("/login");
    } catch {
      setLogoutState("unconfirmed");
    }
  }

  return (
    <div className="workbench-shell" data-view={view}>
      <aside
        className="workbench-sidebar"
        data-menu-open={menuOpen}
        onKeyDown={(event) => {
          if (menuOpen && event.key === "Escape") {
            setMenuOpen(false);
            event.currentTarget.querySelector<HTMLButtonElement>(".workbench-nav-toggle")?.focus();
          }
        }}
      >
        <div className="workbench-brandbar">
          <a className="workbench-brand" href="#workbench" onClick={() => setMenuOpen(false)}>
            <span className="workbench-brand-mark" aria-hidden="true">
              <WorkbenchIcon name="steps" />
            </span>
            StepMark
          </a>
          <button
            type="button"
            className="workbench-nav-toggle text-button"
            aria-expanded={menuOpen}
            aria-controls="workbench-navigation"
            onClick={() => setMenuOpen((open) => !open)}
          >
            <WorkbenchIcon name="menu" />
            菜单
          </button>
        </div>
        <div className="workbench-navigation" id="workbench-navigation">
          <nav aria-label="工作台导航">
            {navigation.map(({ href, label, icon, view: linkView }) => (
              <a
                href={href}
                key={href}
                aria-current={linkView === view ? "location" : undefined}
                onClick={() => setMenuOpen(false)}
              >
                <WorkbenchIcon name={icon} />
                {label}
              </a>
            ))}
          </nav>
          <div id="conversation-history-host" className="workbench-history" />
          <div className="workbench-sidebar-foot">
            <nav aria-label="账户">
              <a href="/settings">
                <WorkbenchIcon name="settings" />
                账户与设置
              </a>
            </nav>
            <span className="workbench-account-email" title={email}>
              {email}
            </span>
          </div>
        </div>
      </aside>
      <main className="workbench-main" id="workbench">
        <header className="workbench-toolbar">
          <div className="workbench-title">
            <h1 key={view}>{viewTitles[view]}</h1>
            {logoutState === "unconfirmed" && <small role="alert">退出未确认，请重试。</small>}
          </div>
          <div className="workbench-toolbar-actions">
            <button type="button" className="workbench-theme text-button"
              aria-label={effectiveDark ? "切换浅色外观" : "切换深色外观"}
              onClick={() => setTheme(effectiveDark ? "light" : "dark")}>
              <WorkbenchIcon name={effectiveDark ? "sun" : "moon"} />
            </button>
            {view === "assistant" && (
              <details className="home-ability-settings" id="home-ability-settings"
                onKeyDown={(event) => {
                  if (event.key === "Escape" && event.currentTarget.open) {
                    event.currentTarget.open = false;
                    event.currentTarget.querySelector("summary")?.focus();
                  }
                }}>
                <summary>显示设置</summary>
                <div className="home-ability-settings-body">
                  <label>
                    <input id="show-home-abilities" type="checkbox" checked={showAbilities ?? true}
                      disabled={showAbilities === null}
                      onChange={(event) => changeAbilityVisibility(event.target.checked)} />
                    显示能力概览
                  </label>
                  {showAbilities && abilityOptions.length > 0 && (
                    <fieldset>
                      <legend>首页能力（选 1–6 项）</legend>
                      {abilityOptions.map(({ abilityCode, title }) => {
                        const checked = selectedCodes.includes(abilityCode);
                        return <label key={abilityCode}>
                          <input type="checkbox" checked={checked}
                            disabled={checked ? selectedCodes.length === 1 : selectedCodes.length === 6}
                            onChange={(event) => changeAbilitySelection(abilityCode, event.target.checked)} />
                          {abilityDisplayNames[abilityCode] ?? title}
                        </label>;
                      })}
                    </fieldset>
                  )}
                </div>
              </details>
            )}
            {view === "assistant" && <button className="workbench-context-toggle text-button" type="button"
              aria-expanded={contextOpen} aria-controls="workbench-context" onClick={() => setContextOpen((open) => !open)}>
              <WorkbenchIcon name="panel" />{contextOpen ? "收起摘要" : "成长摘要"}
            </button>}
            <button type="button" className="text-button" disabled={logoutState === "pending"} onClick={logout}>
              {logoutState === "pending" ? "退出中…" : "退出"}
            </button>
          </div>
        </header>
        <div className="workbench-content" data-context-open={view === "assistant" && contextOpen}>
        <div className="workbench-views">
          <section
            id="assistant-records"
            className="workbench-view workbench-view-chat"
            hidden={view !== "assistant"}
          >
            {showAbilities && (
              <AbilitySummary
                abilities={abilityEvidence.abilities}
                selectedCodes={selectedCodes}
                status={abilityEvidence.status}
                onHide={() => {
                  changeAbilityVisibility(false);
                  document.querySelector<HTMLElement>("#home-ability-settings summary")?.focus();
                }}
                onRetry={abilityEvidence.refresh}
              />
            )}
            <AssistantChatPanel
              pageUserId={userId}
              visible={view === "assistant"}
              evidenceHost={evidenceHost}
              onReturnToChat={showComposer}
              onChanged={async (id) => {
                await load();
                setGoalRevision((value) => value + 1);
                if (id) await detail(id, null, false);
              }}
            />
          </section>
          <section className="workbench-view" hidden={view !== "goals"}>
            {(view === "goals" || visited.goals) && <GoalPanel revision={goalRevision} onViewHabit={id => void detail(id)} />}
          </section>
          <section className="workbench-view" hidden={view !== "ability"}>
            <div className="workbench-section-actions" id="ability">
              <a className="workbench-text-link" href="/practice">
                <WorkbenchIcon name="training" />
                独立练习
                <WorkbenchIcon name="arrow" />
              </a>
            </div>
            {(view === "ability" || visited.ability) && (
              <>
                <details
                  id="assessment-records"
                  className="dashboard-panel"
                  open={assessmentOpen}
                  onToggle={(event) => {
                    const open = event.currentTarget.open;
                    setAssessmentOpen(open);
                    if (open) setAssessmentVisited(true);
                  }}
                >
                  <summary>能力详情</summary>
                  {assessmentVisited && (
                    <>
                      <MeasurementEvidencePanel
                        data={abilityEvidence.detail}
                        abilities={abilityEvidence.abilities}
                        status={abilityEvidence.status}
                        onRetry={abilityEvidence.refresh}
                        onViewHabit={(id) => void detail(id)}
                        comparisonKey={comparisonKey}
                        onCompare={setComparisonKey}
                      />
                      <details className="ability-research-detail">
                        <summary>研究关联与自主练习</summary>
                        <HabitAbilityResearchPanel />
                        <CapabilityCoachPanel
                          revision={detailRevision + trainingRevision}
                          onHabitCreated={async (id) => {
                            await load();
                            await detail(id);
                          }}
                          onViewHabit={(id) => void detail(id)}
                        />
                      </details>
                    </>
                  )}
                </details>
                <div ref={setEvidenceHost} />
              </>
            )}
          </section>
          <section className="workbench-view" hidden={view !== "habits"}>
            <div className="workbench-section-actions" id="habit-records">
              <a href="#habit-reviews" className="workbench-text-link">
                <WorkbenchIcon name="clock" />
                习惯复查{totalDue ? `（${totalDue}）` : ""}
              </a>
              <button
                type="button"
                className="text-button"
                aria-expanded={showManual}
                onClick={() => setShowManual((value) => !value)}
              >
                {showManual ? "收起手动管理" : "手动管理"}
              </button>
            </div>
            <section
              className={showManual ? "dashboard-grid" : "dashboard-grid dashboard-grid-single"}
            >
              {showManual && (
                <article className="dashboard-panel">
                  <h2>手动建立习惯（备用入口）</h2>
                  <form className="account-form" onSubmit={create}>
                    <label htmlFor="habit-title">习惯名称</label>
                    <input
                      id="habit-title"
                      maxLength={180}
                      minLength={2}
                      required
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="例如：表达前先说结论"
                    />
                    <label htmlFor="habit-action">具体行动</label>
                    <textarea
                      id="habit-action"
                      maxLength={500}
                      minLength={2}
                      required
                      value={action}
                      onChange={(e) => setAction(e.target.value)}
                      placeholder="例如：先用一句话概括结论，再解释原因"
                    />
                    <label htmlFor="habit-cue">触发情境（选填）</label>
                    <input
                      id="habit-cue"
                      maxLength={250}
                      value={cue}
                      onChange={(e) => setCue(e.target.value)}
                      placeholder="例如：当我要解释技术问题时"
                    />
                    <button disabled={busy}>添加习惯</button>
                  </form>
                </article>
              )}
              <article className="dashboard-panel">
                <h2>培养中的习惯 <span className="section-count" role="status">
                  {habitFiltersActive ? `${visibleHabits.length} / ${habits.length}` : habits.length}
                </span></h2>
                {habits.length > 1 && (
                  <div id="habit-filters" role="search" aria-label="筛选习惯">
                    <input id="habit-search" type="search" autoComplete="off" aria-label="搜索习惯名称、触发情境或行动"
                      placeholder="搜名称、触发或行动" value={habitSearch} onChange={event => setHabitSearch(event.target.value)} />
                    <button id="habit-needs-feedback" type="button" aria-pressed={feedbackOnly} aria-controls="habit-list"
                      onClick={() => setFeedbackOnly(active => !active)}>待反馈 {feedbackHabits.length}</button>
                    {habitFiltersActive && <button id="habit-clear-filters" type="button" className="text-button" onClick={() => {
                      clearHabitFilters();
                      document.getElementById("habit-search")?.focus();
                    }}>清除筛选</button>}
                  </div>
                )}
                {habitError && <p role="status">{habitsLoaded ? "列表暂未更新。" : "无法读取习惯。"}
                  <button type="button" className="text-button" onClick={() => void load()}>重新读取习惯</button></p>}
                {habitError && !habitsLoaded ? null : !habitsLoaded ? (
                  <p>正在读取习惯…</p>
                ) : habits.length === 0 ? (
                  <div className="workbench-empty"><WorkbenchIcon name="leaf" /><h3>从一个小行动开始</h3>
                    <p>和 AI 聊聊想改变的事，一起找到适合你的练习。</p>
                    <button type="button" onClick={showComposer}>与 AI 设计习惯</button></div>
                ) : (
                  <div className="habits-list" id="habit-list">
                    {!visibleHabits.length && <p className="notice" role="status">没有符合筛选条件的习惯。</p>}
                    {visibleHabits.map((h) => (
                      <div className="habit-row" key={h.id}>
                        <div className="habit-row-heading"><span className="habit-row-icon"><WorkbenchIcon name="leaf" /></span><h3>{h.title}</h3></div>
                        {h.growth && <span className="habit-formation-stage">{h.growth.phaseLabel ?? ({ collecting_evidence: "积累证据", developing: "形成中", maintaining: "保持中",
                          review_due: "待复查", needs_fresh_evidence: "待近期反馈" }[h.growth.phase] ?? "待观察")}</span>}
                        <div className="habit-row-plan">
                          <p><span>触发情境</span>{h.growth?.trigger || h.cue || "可与 AI 一起明确触发情境"}</p>
                          <p><span>{h.growth?.minimumAction ? "最小行动" : "当前行动"}</span>{h.growth?.minimumAction || h.action}</p>
                        </div>
                        <div className="habit-signals">
                          <HabitEvidenceSummary growth={h.growth} />
                        </div>
                        <div className="habit-actions habit-opportunity-actions">
                          <button disabled={busy} onClick={() => window.dispatchEvent(new CustomEvent("stepmark-chat-compose", {
                            detail: { title: h.title }
                          }))}>反馈近况</button>
                          {showManual && <button className="text-button" disabled={busy} onClick={() => recordOpportunity(h.id, "done")}>已执行</button>}
                          {showManual && (
                            <button
                              disabled={busy}
                              className="text-button"
                              onClick={() => recordOpportunity(h.id, "missed")}
                            >
                              有机会，没执行
                            </button>
                          )}
                          {showManual && (
                            <button
                              disabled={busy}
                              className="text-button"
                              onClick={() => recordOpportunity(h.id, "no_cue")}
                            >
                              今天没机会
                            </button>
                          )}
                          <button className="text-button" onClick={() => detail(h.id)}>
                            成长进度
                          </button>
                          <button className="text-button" onClick={() => detail(h.id, null, true, true)}>原话与更正</button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            </section>
            <section className="dashboard-panel due-review-panel" id="habit-reviews">
              <h2>
                <WorkbenchIcon name="clock" />
                习惯复查
              </h2>
              {reviewError ? (
                <p role="status">无法读取复查信息。<button type="button" className="text-button" onClick={() => void load()}>重新读取复查</button></p>
              ) : totalDue === null ? (
                <p>等待习惯复查信息。</p>
              ) : totalDue === 0 ? (
                <p>目前没有待复查的习惯。</p>
              ) : (
                <div className="due-review-list">
                  {dueReviews.slice(0, 4).map((review) => (
                    <button
                      type="button"
                      key={review.habitId}
                      onClick={() => detail(review.habitId)}
                    >
                      <span>{review.title}</span>
                      <small>
                        {review.reviewReason === "recent_difficulty"
                          ? "最近启动更费力"
                          : review.reviewReason === "recent_misses"
                            ? "复查触发情境与行动难度"
                            : "看看现在是否仍然自然"}
                      </small>
                    </button>
                  ))}
                </div>
              )}
            </section>
            {selected && (
              <HabitGrowthPanel
                key={selected}
                habitId={selected}
                habitTitle={habits.find((habit) => habit.id === selected)?.title ?? "习惯"}
                eventId={reflectionEventId}
                revision={detailRevision}
                onEvidenceChanged={() => {
                  setTrainingRevision((value) => value + 1);
                  void load();
                }}
              />
            )}
            {selected && insights && <HabitInsightsPanel insights={insights} />}
            {selected && (
              <HabitOpportunityHistory
                habitTitle={habits.find(habit => habit.id === selected)?.title}
                events={events}
                expanded={showCorrections}
                correcting={correcting}
                history={correctionHistory}
                historyBusy={historyBusy}
                onToggle={() => setShowCorrections((value) => !value)}
                onCorrect={correctOpportunity}
                onReadHistory={showCorrectionHistory}
                onCloseHistory={() => setCorrectionHistory(null)}
              />
            )}
            <p className="notice" role="status" aria-live="polite">
              {message}
            </p>
          </section>
        </div>
        {view === "assistant" && contextOpen && (
          <aside className="workbench-context" id="workbench-context" aria-label="当前成长摘要">
            <header><h2>我的成长</h2><span>与你的对话相连</span></header>
            <section>
              <div className="context-heading"><h3><WorkbenchIcon name="leaf" />正在培养</h3><a href="#habit-records">全部</a></div>
              {habitError ? <button type="button" className="text-button" onClick={() => void load()}>习惯读取失败，重试</button> :
                !habitsLoaded ? <p className="context-empty">正在读取习惯…</p> : habits.length === 0 ?
                <p className="context-empty">聊聊想改善的事，把愿望变成一个小习惯。</p> :
                habits.slice(0, 4).map((habit) => <button className="context-item" key={habit.id} onClick={() => void detail(habit.id)}>
                  <strong>{habit.title}</strong><span>{habit.cue || habit.action}</span>
                  <HabitEvidenceSummary growth={habit.growth} />
                </button>)}
            </section>
            <section>
              <div className="context-heading"><h3><WorkbenchIcon name="target" />当前目标</h3><a href="#goals">全部</a></div>
              {goalError ? <button type="button" className="text-button" onClick={() => void load()}>目标读取失败，重试</button> :
                !goalsLoaded ? <p className="context-empty">正在读取目标…</p> : goals.length === 0 ?
                <p className="context-empty">告诉 AI 你想达成什么，一起明确下一步。</p> :
                goals.slice(0, 3).map((goal) => <a className="context-item" key={goal.id} href={`#goal-${goal.id}`}>
                  <strong>{goal.title}</strong>
                  {goal.currentStageTitle && <small>当前阶段 · {goal.currentStageTitle}</small>}
                  {goal.nextAction && <span>{goal.nextAction}</span>}
                  {goal.derivedProgress?.percent != null && <><progress max={100} value={goal.derivedProgress.percent} aria-label={`${goal.title} 已完成 ${goal.derivedProgress.percent}%`} />
                    <small>{goal.derivedProgress.percent}% · 按实际进展</small></>}
                </a>)}
            </section>
            {totalDue !== null && totalDue > 0 && <a className="context-review" href="#habit-reviews">
              <WorkbenchIcon name="clock" /><span>{totalDue} 个习惯到了复查时间<small>看看现在的负担和感受</small></span><WorkbenchIcon name="arrow" />
            </a>}
            <p className="context-footnote">每一次真实行动，都会留下成长的线索。</p>
          </aside>
        )}
        </div>
      </main>
    </div>
  );
}
