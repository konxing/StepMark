import { initializeAccountPanel } from "./account.js";
import { initializeGoalsPanel } from "./goals.js";
import { el, status, textElement } from "./dom.js";

const invoke = window.__TAURI__?.core?.invoke;
const navigation = [...document.querySelectorAll("[data-view]")];
const starters = [...document.querySelectorAll("[data-starter]")];
const conversation = [];
const contextTurns = 6;
const maxVisibleTurns = 50;
const provider = { configured: false, signedIn: false, researchGranted: false };
let providerBusy = false;
let researchBusy = false;
let researchConsent = false;
let workBusy = false;
let starterPrompt = "";
let researchGeneration = 0;

const researchStatusLabels = {
  PENDING: "排队等待",
  CLAIMED: "正在研究",
  DONE: "已完成",
  FAILED: "失败",
  SKIPPED: "未执行",
  CANCELLED: "已取消",
  SUPERSEDED: "已被更新任务替代"
};

function showView(view, focus = false) {
  for (const button of navigation) {
    const selected = button.dataset.view === view;
    el("view-" + button.dataset.view).hidden = !selected;
    if (selected) {
      button.setAttribute("aria-current", "page");
      if (focus) button.focus();
    } else button.removeAttribute("aria-current");
  }
}

function hasActiveResearch(decision) {
  return decision?.outcomes?.some((outcome) =>
    outcome.status === "queued" && ["PENDING", "CLAIMED"].includes(outcome.jobStatus ?? "PENDING")
  ) === true;
}

function researchResultText(summary) {
  if (typeof summary === "string") return summary;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return "";
  if (summary.status === "UNAVAILABLE") return "结果不可用";
  const parts = [];
  const decision = summary.decision;
  const hasDecision = decision && typeof decision === "object" &&
    (decision.decision === "no_action" || decision.available === true);
  if (hasDecision) {
    parts.push(decision.decision === "no_action"
      ? "建议：本次不采取行动"
      : `建议：${typeof decision.selectedCandidateId === "string" ? decision.selectedCandidateId : "已生成"}`);
  }
  if (summary.forecastAvailable === true) parts.push("预测结果已生成");
  const score = summary.score;
  if (score && typeof score === "object" && Number.isInteger(score.targetsScored) && score.targetsScored > 0) {
    parts.push(`已评分 ${score.targetsScored} 个目标`);
    for (const [key, label] of [["meanLogLoss", "平均对数损失"], ["meanBrier", "平均 Brier"], ["meanRps", "平均 RPS"]]) {
      if (Number.isFinite(score[key])) parts.push(`${label} ${score[key].toFixed(3)}`);
    }
  }
  const outcome = summary.outcomeScore;
  const hasOutcome = outcome && typeof outcome === "object" &&
    Number.isInteger(outcome.feedbackCount) && outcome.feedbackCount >= 0 &&
    Number.isInteger(outcome.refusals) && outcome.refusals >= 0;
  if (hasOutcome) {
    parts.push(`反馈 ${outcome.feedbackCount} 条，拒绝 ${outcome.refusals} 次`);
    if (Number.isFinite(outcome.meanProgress)) parts.push(`平均进展 ${outcome.meanProgress.toFixed(3)}`);
    if (Number.isFinite(outcome.meanBurden)) parts.push(`平均负担 ${outcome.meanBurden.toFixed(3)}`);
  }
  if (parts.length === 0 && summary.status === "INSUFFICIENT") {
    const reasons = Array.isArray(summary.reasonCodes)
      ? summary.reasonCodes.filter((reason) => typeof reason === "string").slice(0, 3).join("、")
      : "";
    parts.push(`证据不足${reasons ? `：${reasons}` : ""}`);
  }
  if (summary.transfer === "unknown") parts.push("迁移效果未知");
  if (summary.causalClaim === false && (hasDecision || hasOutcome)) parts.push("不作因果结论");
  return parts.join(" · ");
}

function presentResearchDecision(decision) {
  const receipt = el("research-receipt");
  const outcomes = Array.isArray(decision?.outcomes) ? decision.outcomes : [];
  if (outcomes.length === 0) {
    receipt.hidden = true;
    receipt.textContent = "";
    return;
  }
  receipt.hidden = false;
  receipt.textContent = outcomes.map((outcome) => {
    const state = researchStatusLabels[outcome.jobStatus] ?? outcome.reason ?? outcome.errorCode ?? "等待状态";
    const resultText = researchResultText(outcome.resultSummary);
    return `${outcome.capabilityRef ?? "研究"}：${state}${outcome.modelVersion ? ` · ${outcome.modelVersion}` : ""}${resultText ? `\n${resultText}` : ""}`;
  }).join("\n");
}

function stopResearchPolling() {
  researchGeneration += 1;
}

function waitForResearchPoll(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function watchResearchDecision(requestId, decision) {
  presentResearchDecision(decision);
  if (!hasActiveResearch(decision)) return;
  stopResearchPolling();
  const generation = researchGeneration;
  const decisionId = decision.decisionId;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const value = await invoke("get_assistant_receipt", { requestId });
      if (generation !== researchGeneration) return;
      const current = value?.decision;
      if (!current || current.decisionId !== decisionId || !Array.isArray(current.outcomes)) return;
      presentResearchDecision(current);
      if (!hasActiveResearch(current)) return;
    } catch (error) {
      if (generation === researchGeneration) status("work-status", String(error), true);
      return;
    }
    await waitForResearchPoll(Math.min(5000, 1000 + attempt * 250));
  }
}

function syncWorkspace() {
  const started = conversation.length > 0;
  const aiConsent = el("ai-consent").checked === true;
  el("conversation").hidden = !started;
  el("welcome").hidden = started;
  el("new-problem").hidden = !started;
  el("new-problem").disabled = workBusy;
  el("question").disabled = workBusy;
  el("question").placeholder = started
    ? "补充事实、反馈结果，或让 AI 继续完善成果。"
    : starterPrompt || "说说你希望解决什么，或希望得到什么成果。";
  el("composer-label").textContent = started ? "继续这件事" : "你的问题";
  el("send").textContent = workBusy ? "正在处理…" : started ? "继续" : "交给 AI";
  el("send").disabled = !provider.configured || !provider.signedIn || !aiConsent || workBusy || providerBusy;
  for (const starter of starters) starter.disabled = workBusy;
}

function syncProvider() {
  el("connection-indicator").classList.toggle("ready", provider.configured && provider.signedIn);
  el("connection-status").textContent = !provider.signedIn
    ? "StepMark 账号未连接"
    : provider.configured
      ? "StepMark AI 已配置"
      : "服务器未配置 AI";
  el("ai-unavailable").hidden = provider.configured && provider.signedIn;
  el("provider-label").textContent = !provider.signedIn
    ? "未连接账号"
    : provider.configured
      ? "账号 API"
      : "AI 未配置";
  const research = el("research-consent");
  research.checked = researchConsent && provider.researchGranted;
  research.disabled = !provider.signedIn || !provider.configured || researchBusy || !invoke;
  el("ai-consent").disabled = workBusy || providerBusy || !invoke;
  syncWorkspace();
}

async function readProvider() {
  if (providerBusy) return;
  providerBusy = true;
  syncProvider();
  try {
    const result = await invoke("assistant_status");
    provider.configured = result.configured === true;
    provider.signedIn = result.signedIn === true;
    provider.researchGranted = result.researchGranted === true;
    if (!provider.researchGranted || !provider.signedIn) {
      researchConsent = false;
      stopResearchPolling();
      presentResearchDecision(null);
    }
    status("key-status", "");
  } catch (error) {
    provider.configured = false;
    provider.researchGranted = false;
    researchConsent = false;
    status("key-status", String(error), true);
  } finally {
    providerBusy = false;
    syncProvider();
  }
}

async function changeResearchConsent(granted) {
  if (researchBusy || !provider.signedIn) return;
  if (!granted) {
    researchConsent = false;
    stopResearchPolling();
    presentResearchDecision(null);
    syncProvider();
  }
  researchBusy = true;
  syncProvider();
  try {
    const saved = await invoke("set_research_consent", { granted });
    if (saved?.granted !== granted) throw new Error("研究授权状态未确认");
    provider.researchGranted = granted;
    researchConsent = granted;
  } catch (error) {
    researchConsent = false;
    provider.researchGranted = granted ? false : provider.researchGranted;
    status("work-status", String(error), true);
  } finally {
    researchBusy = false;
    syncProvider();
  }
}

async function copyOutput(button, output) {
  try {
    await navigator.clipboard.writeText(output.textContent);
    button.textContent = "已复制";
  } catch {
    const range = document.createRange();
    range.selectNodeContents(output);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    button.textContent = "已选中，请按 Ctrl+C";
  }
}

function addTurn({ question, result }) {
  const turn = document.createElement("article");
  turn.className = "turn";
  const reply = document.createElement("section");
  reply.className = "reply";
  reply.append(textElement("h3", "分析"), textElement("p", result.analysis));
  if (result.deliverable.trim()) {
    const deliverable = document.createElement("section");
    deliverable.className = "deliverable";
    const heading = document.createElement("div");
    heading.className = "output-heading";
    const button = textElement("button", "复制成果", "quiet");
    button.type = "button";
    const output = textElement("pre", result.deliverable, "deliverable-text");
    button.addEventListener("click", () => void copyOutput(button, output));
    heading.append(textElement("h3", "可用成果"), button);
    deliverable.append(heading, output);
    reply.append(deliverable);
  }
  if (result.nextStep.trim()) {
    const next = document.createElement("section");
    next.className = "next-step";
    next.append(textElement("h3", "下一步"), textElement("p", result.nextStep));
    reply.append(next);
  }
  turn.append(textElement("p", question, "question-bubble"), reply);
  el("conversation").append(turn);
  return turn;
}

function localDay() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function sendQuestion(event) {
  event.preventDefault();
  if (workBusy || providerBusy || !provider.configured || !provider.signedIn || !el("ai-consent").checked) return;
  const input = el("question");
  const question = input.value.trim();
  if (!question) {
    input.focus();
    return;
  }
  workBusy = true;
  stopResearchPolling();
  syncProvider();
  status("work-status", "StepMark AI 正在处理这件事…");
  let turn;
  try {
    const result = await invoke("work_on_problem", {
      question,
      history: conversation.slice(-contextTurns),
      localDate: localDay(),
      consentToResearch: researchConsent && provider.researchGranted
    });
    const completed = { question, result };
    turn = addTurn(completed);
    conversation.push(completed);
    if (conversation.length > maxVisibleTurns) {
      conversation.splice(0, conversation.length - maxVisibleTurns);
      const list = el("conversation");
      while (list.children.length > maxVisibleTurns) list.firstChild?.remove();
    }
    input.value = "";
    status("work-status", "");
    if (result.requestId && result.decision) {
      void watchResearchDecision(result.requestId, result.decision);
    } else {
      presentResearchDecision(null);
    }
  } catch (error) {
    status("work-status", String(error), true);
  } finally {
    workBusy = false;
    syncProvider();
  }
  if (!el("view-workspace").hidden) {
    input.focus({ preventScroll: true });
    turn?.scrollIntoView({ block: "start" });
  }
}

function initialize() {
  for (const button of navigation)
    button.addEventListener("click", () => showView(button.dataset.view));
  el("open-connection").addEventListener("click", () => showView("connections", true));
  for (const starter of starters)
    starter.addEventListener("click", () => {
      starterPrompt = starter.dataset.starter;
      syncWorkspace();
      el("question").focus();
    });
  el("new-problem").addEventListener("click", () => {
    if (workBusy || !window.confirm("当前对话只保留在这个窗口。确定要开启新问题吗？")) return;
    conversation.length = 0;
    starterPrompt = "";
    stopResearchPolling();
    presentResearchDecision(null);
    el("conversation").replaceChildren();
    el("question").value = "";
    status("work-status", "");
    syncWorkspace();
    el("question").focus();
  });
  el("composer").addEventListener("submit", sendQuestion);
  el("ai-consent").addEventListener("change", syncWorkspace);
  el("research-consent").addEventListener("change", () =>
    void changeResearchConsent(el("research-consent").checked));
  document.addEventListener?.("account-ready", () => void readProvider());
  document.addEventListener?.("account-signed-out", () => {
    provider.configured = false;
    provider.signedIn = false;
    provider.researchGranted = false;
    researchConsent = false;
    el("ai-consent").checked = false;
    stopResearchPolling();
    presentResearchDecision(null);
    syncProvider();
  });
  syncProvider();
  if (invoke) {
    void readProvider();
  } else {
    el("ai-unavailable-copy").textContent = "请在 StepMark Windows 软件中连接账号。";
  }
  initializeAccountPanel(invoke);
  if (invoke) initializeGoalsPanel(invoke);
}

initialize();
