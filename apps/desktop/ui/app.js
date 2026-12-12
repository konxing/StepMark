import { initializeAccountPanel } from "./account.js";
import { initializeAbilitySummary } from "./ability-summary.js";
import { initializeGoalsPanel } from "./goals.js";
import { el, status, textElement } from "./dom.js";
import { assistantErrorMessage, canRetryAssistantRequest, freezeAssistantRequest } from "./assistant-state.js";
import { renderChatMarkdown } from "./chat-markdown.js";

const invoke = window.__TAURI__?.core?.invoke;
const navigation = [...document.querySelectorAll("[data-view]")];
const starters = [...document.querySelectorAll("[data-starter]")];
const conversation = [];
const provider = { configured: false, signedIn: false, researchGranted: false, researchGrantAt: null, userId: null, reauthorize: false, readFailed: false };
let providerBusy = false;
let researchBusy = false;
let researchConsent = false;
let researchReceipt = null;
let workBusy = false;
let starterPrompt = "";
let researchGeneration = 0;
let accountGeneration = 0;
let workspaceUserId = null;
let pendingRequest = null;
let selectedPractice = null;
let goalContext = null;
let habitFeedback = null;
let dictation = null;
let abilitySummary;
let accountPanel;
let historyLoadedFor = null;
let historyCursor = null;
let conversationVersion = 0;
let localStateReady = false;
let draftTimer;
let generationRun = null;
const pendingAnalysis = new Set();
const activeAnalysis = new Set();
const dictationHint = "使用 Windows 中文听写，文字可修改后再发送。";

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
  el("sidebar-goals").removeAttribute("aria-current");
  if (view !== "workspace") {
    stopDictation(true);
    el("consent-controls").open = false;
    el("display-settings").open = false;
  }
  for (const button of navigation) {
    const selected = button.dataset.view === view;
    el("view-" + button.dataset.view).hidden = !selected;
    if (selected) {
      button.setAttribute("aria-current", "page");
      if (focus) button.focus();
    } else button.removeAttribute("aria-current");
  }
  if (view === "workspace") abilitySummary.showWorkspace();
  if (view === "habits") void accountPanel.showHabits();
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
  const details = el("research-details");
  const outcomes = Array.isArray(decision?.outcomes) ? decision.outcomes : [];
  details.hidden = outcomes.length === 0;
  if (outcomes.length === 0) {
    details.open = false;
    receipt.textContent = "";
    return;
  }
  const pending = hasActiveResearch(decision);
  const completed = outcomes.some((outcome) => outcome.jobStatus === "DONE" || outcome.status === "completed");
  el("research-summary").textContent = pending ? "后台研究进行中" : completed ? "后台研究已返回结果" : "查看后台研究状态";
  receipt.textContent = outcomes.map((outcome) => {
    const state = outcome.status === "queued" && !outcome.jobStatus
      ? "已提交研究，排队等待"
      : researchStatusLabels[outcome.jobStatus] ?? outcome.errorCode ?? outcome.reason ?? "等待状态";
    const resultText = researchResultText(outcome.resultSummary);
    return `${outcome.capabilityRef ?? "研究"}：${state}${outcome.modelVersion ? ` · ${outcome.modelVersion}` : ""}${resultText ? `\n${resultText}` : ""}`;
  }).concat("研究结果供复核，正式评分未变化。").join("\n");
}

function stopResearchPolling() {
  researchGeneration += 1;
}

function waitForResearchPoll(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function watchResearchDecision(requestId, decision) {
  if (!researchConsent || !provider.researchGranted || !el("ai-consent").checked || !provider.userId) return;
  const userId = provider.userId;
  const ownerGeneration = accountGeneration;
  const grantAt = provider.researchGrantAt;
  const authorized = () => ownerGeneration === accountGeneration && userId === provider.userId &&
    researchConsent && provider.researchGranted && el("ai-consent").checked && grantAt === provider.researchGrantAt;
  researchReceipt = { requestId, grantAt };
  saveWorkspaceDraft();
  presentResearchDecision(decision);
  if (!hasActiveResearch(decision)) return;
  stopResearchPolling();
  const generation = researchGeneration;
  const decisionId = decision.decisionId;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (generation !== researchGeneration || !authorized()) return;
    try {
      const value = await invoke("get_assistant_receipt", { requestId, consentUserId: userId });
      if (generation !== researchGeneration || !authorized() || value?.userId !== userId) return;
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

async function restoreResearchReceipt() {
  if (!researchReceipt || !researchConsent || !el("ai-consent").checked ||
      researchReceipt.grantAt !== provider.researchGrantAt) return;
  const saved = researchReceipt;
  const userId = provider.userId;
  const generation = accountGeneration;
  try {
    const receipt = await invoke("get_assistant_receipt", { requestId: saved.requestId, consentUserId: userId });
    if (generation !== accountGeneration || provider.userId !== userId || researchReceipt !== saved ||
        !researchConsent || saved.grantAt !== provider.researchGrantAt || receipt?.userId !== userId) return;
    if (receipt.decision) void watchResearchDecision(saved.requestId, receipt.decision);
  } catch { /* The stored owner receipt can be checked again after reconnecting. */ }
}

function nearLatestTurn() {
  const scroll = el("chat-scroll");
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 64;
}

function syncTurnNavigation() {
  el("latest-turn").hidden = conversation.length === 0 || nearLatestTurn();
}

function syncConsentSummary(aiConsent) {
  const controls = el("consent-controls");
  const required = el("consent-required");
  const toggle = el("ai-consent");
  const choice = el("ai-consent-choice");
  const target = aiConsent ? el("consent-choices") : required;
  const moveFocus = document.activeElement === toggle;
  controls.hidden = !provider.userId;
  required.hidden = !provider.configured || !provider.signedIn || provider.reauthorize || aiConsent;
  if (choice.parentNode !== target) {
    if (aiConsent) target.prepend(choice);
    else target.append(choice);
    if (moveFocus) {
      if (!aiConsent) controls.open = false;
      (aiConsent ? controls.querySelector("summary") : toggle).focus();
    }
  }
  if (controls.hidden) controls.open = false;
  const profileAvailable = aiConsent && el("personal-growth-consent").checked;
  el("profile-guidance").hidden = !profileAvailable;
  el("coaching-style").disabled = !localStateReady || providerBusy || workBusy;
  el("ask-growth-profile").disabled = el("coaching-style").disabled || Boolean(pendingRequest || dictation);
  el("encouragement-enabled").disabled = !localStateReady;
  el("conversation").dataset.encouragement = el("encouragement-enabled").checked ? "on" : "off";
  const onOff = (id) => el(id).checked ? "开" : "关";
  const summary = el("consent-summary");
  const text = aiConsent ? `AI 已授权 · 成长证据：${onOff("record-growth-evidence")} · 长期摘要：${onOff("personal-growth-consent")} · 研究：${onOff("research-consent")}` : "";
  if (summary.textContent !== text) summary.textContent = text;
}

function syncWorkspace() {
  const started = conversation.length > 0 || Boolean(generationRun);
  const aiConsent = el("ai-consent").checked === true;
  el("conversation").hidden = !started;
  el("welcome").hidden = started;
  el("new-problem").hidden = !started;
  el("new-problem").disabled = workBusy;
  el("question").disabled = workBusy || Boolean(pendingRequest);
  el("question").readOnly = Boolean(dictation);
  el("goal-context").hidden = !goalContext;
  el("goal-context-label").textContent = !goalContext ? "" : goalContext.id
    ? "当前目标 · " + goalContext.title : "和 AI 规划新目标";
  el("cancel-goal-context").textContent = goalContext?.id ? "取消关联" : "退出规划";
  el("cancel-goal-context").disabled = workBusy || Boolean(pendingRequest);
  el("habit-feedback-context").hidden = !habitFeedback;
  el("habit-feedback-label").textContent = habitFeedback ? "正在反馈：" + habitFeedback : "";
  el("cancel-habit-feedback").disabled = workBusy || Boolean(pendingRequest);
  el("habit-feedback-hint").hidden = el("record-growth-evidence").checked;
  el("dictation").disabled = !provider.userId || !invoke || workBusy || Boolean(pendingRequest) || dictation?.stopping === true;
  el("dictation").setAttribute("aria-pressed", String(Boolean(dictation)));
  el("dictation-label").textContent = dictation ? "停止" : "语音";
  const goalHint = goalContext?.id ? "说说进展、遇到的困难，或问问下一步怎么做…" : "想达成什么目标？可以直接说“帮我添加目标……”";
  el("question").placeholder = goalContext ? goalHint : started
    ? "补充事实、反馈结果，或让 AI 继续完善成果。"
    : starterPrompt || "输入目标、今天的行动或感受…";
  el("composer-prompt").textContent = started && !goalContext ? "继续这件事" : "和 AI 聊聊";
  el("send").textContent = workBusy ? "正在处理…" : pendingRequest ? "查看原请求" : "发送";
  el("send").disabled = !provider.userId || (!pendingRequest && (!provider.configured || !aiConsent)) || workBusy || providerBusy || Boolean(dictation);
  el("new-assistant-request").hidden = !pendingRequest;
  el("new-assistant-request").disabled = workBusy;
  el("stop-generation").hidden = !workBusy || !generationRun;
  el("stop-generation").disabled = generationRun?.stopped === true;
  for (const starter of starters) starter.disabled = workBusy;
  syncConsentSummary(aiConsent);
  syncTurnNavigation();
}

function stopDictation(discard = false) {
  if (!dictation || (dictation.stopping && !discard)) return;
  dictation.stopping = true;
  dictation.discard ||= discard;
  if (!discard) status("dictation-status", "正在整理最后一段…");
  void invoke("stop_dictation", { discard }).catch(() => status("dictation-status", "正在等待 Windows 结束语音识别。", true));
  syncWorkspace();
}

async function toggleDictation() {
  if (dictation) { stopDictation(); return; }
  if (!provider.userId || !invoke || workBusy || pendingRequest) return;
  const Channel = window.__TAURI__?.core?.Channel;
  if (!Channel) { status("dictation-status", "可在输入框中按 Win + H 听写。", true); return; }
  const input = el("question");
  if (input.value.length >= input.maxLength) {
    status("dictation-status", "输入已达到长度上限，请先缩短草稿。", true);
    return;
  }
  const run = { base: input.value, final: "", seen: false, discard: false, stopping: false };
  dictation = run;
  const events = new Channel();
  events.onmessage = ({ kind, text }) => {
    if (dictation !== run) return;
    if (run.discard) {
      if (kind === "ready") stopDictation(true);
      return;
    }
    if (kind === "ready") {
      if (!run.stopping) status("dictation-status", "正在听写，文字会实时显示。");
      else void invoke("stop_dictation", { discard: false }).catch(() => {});
      return;
    }
    const transcript = text.trim();
    run.seen ||= Boolean(transcript);
    if (kind === "final" && transcript) run.final = [run.final, transcript].filter(Boolean).join(" ");
    const recognized = kind === "interim" ? [run.final, transcript].filter(Boolean).join(" ") : run.final;
    const spacer = run.base && !/\s$/u.test(run.base) ? " " : "";
    const full = recognized ? run.base + spacer + recognized : run.base;
    input.value = full.slice(0, input.maxLength).replace(/[\uD800-\uDBFF]$/u, "");
    if (full.length >= input.maxLength) stopDictation();
  };
  status("dictation-status", "正在打开 Windows 麦克风…");
  syncWorkspace();
  try {
    await invoke("start_dictation", { events });
    if (!run.discard) status("dictation-status", run.seen ? "可检查或修改转写后发送。" : "暂未听到语音，可以再试一次。");
  } catch (error) {
    if (!run.discard) status("dictation-status", typeof error === "string" ? error : "语音不可用，可按 Win + H 听写。", true);
  } finally {
    if (dictation === run) {
      dictation = null;
      syncWorkspace();
    }
  }
}

function syncProvider() {
  const ready = provider.configured && provider.signedIn && !provider.reauthorize;
  el("connection-indicator").classList.toggle("ready", ready);
  el("connection-status").textContent = provider.readFailed ? "暂时无法确认 AI 连接"
    : !provider.signedIn
    ? "StepMark 账号未连接"
    : provider.reauthorize ? "需要重新授权桌面工作台" : provider.configured
      ? "StepMark AI 已配置"
      : "服务器未配置 AI";
  el("ai-unavailable").hidden = ready;
  el("ai-unavailable-copy").textContent = provider.readFailed
    ? "暂时无法确认服务器状态，请在连接设置中重试。"
    : provider.reauthorize
    ? "当前凭据只可读取习惯。请在连接设置中重新授权桌面工作台。"
    : provider.signedIn ? "当前服务器尚未配置 AI。请联系管理员完成配置。" : "连接 StepMark 账号即可开始 AI 对话。";
  el("provider-label").textContent = el("connection-status").textContent;
  el("retry-ai").disabled = providerBusy || !invoke;
  el("growth-practices").disabled = !invoke;
  el("open-authorizations").hidden = !provider.userId;
  const research = el("research-consent");
  research.checked = researchConsent && provider.researchGranted;
  research.disabled = !provider.signedIn || !provider.configured || researchBusy || !invoke;
  el("ai-consent").disabled = workBusy || providerBusy || !invoke;
  el("record-growth-evidence").disabled = workBusy || providerBusy || !provider.userId;
  el("personal-growth-consent").disabled = workBusy || providerBusy || !provider.userId || !el("ai-consent").checked;
  el("clear-practice").hidden = !selectedPractice;
  syncWorkspace();
}

async function readProvider() {
  if (providerBusy) return;
  providerBusy = true;
  const generation = accountGeneration;
  syncProvider();
  try {
    const result = await invoke("assistant_status");
    if (generation !== accountGeneration) return;
    const nextUser = typeof result.userId === "string" ? result.userId : null;
    // Checking the provider cannot switch the account that owns the open
    // workspace, its draft, or the conversation used for the next request.
    if ((workspaceUserId && nextUser && nextUser !== workspaceUserId) ||
        (provider.userId && provider.userId !== nextUser)) {
      resetWorkspaceAccount();
      status("work-status", "登录账户已变化。请在连接设置中刷新账号后继续对话。", true);
      return;
    }
    provider.readFailed = false;
    provider.configured = result.configured === true;
    provider.signedIn = result.signedIn === true;
    const changedAccount = nextUser !== provider.userId;
    if (changedAccount) {
      goalContext = null;
      selectedPractice = null;
      localStateReady = false;
      el("coaching-style").value = "";
      el("encouragement-enabled").checked = true;
      el("personal-growth-consent").checked = !!nextUser && result.personalGrowth === true;
    }
    provider.userId = nextUser;
    if (changedAccount && nextUser) void restoreWorkspace(nextUser, generation);
    provider.reauthorize = result.reauthorizationRequired === true;
    provider.researchGranted = result.researchGranted === true;
    provider.researchGrantAt = result.researchGrantAt ?? null;
    if (!provider.researchGranted || !provider.signedIn) {
      researchConsent = false;
      stopResearchPolling();
      presentResearchDecision(null);
    }
    status("key-status", "");
    el("provider-diagnostics").hidden = true;
    el("provider-diagnostics").open = false;
    el("provider-error-detail").textContent = "";
  } catch (error) {
    if (generation !== accountGeneration) return;
    provider.readFailed = true;
    provider.configured = false;
    provider.researchGranted = false;
    researchConsent = false;
    status("key-status", "暂时无法确认 AI 连接。检查账号连接后可重试。", true);
    el("provider-error-detail").textContent = String(error);
    el("provider-diagnostics").hidden = false;
  } finally {
    if (generation === accountGeneration) {
      providerBusy = false;
      syncProvider();
    }
  }
}

async function changeResearchConsent(granted) {
  if (researchBusy || !provider.userId) return;
  const generation = accountGeneration;
  if (!granted) {
    researchConsent = false;
    researchReceipt = null;
    saveWorkspaceDraft();
    if (pendingRequest?.request.consentToResearch) pendingRequest.receiptOnly = true;
    for (const node of document.querySelectorAll("[data-growth-context]")) node.hidden = true;
    for (const node of document.querySelectorAll("[data-goal-plan]")) node.remove();
    stopResearchPolling();
    presentResearchDecision(null);
    syncProvider();
  }
  researchBusy = true;
  syncProvider();
  try {
    const saved = await invoke("set_research_consent", { granted, consentUserId: provider.userId });
    if (generation !== accountGeneration) return;
    if (saved?.granted !== granted || (granted && typeof saved.grantedAt !== "string")) throw new Error("研究授权状态未确认");
    provider.researchGranted = granted;
    provider.researchGrantAt = granted ? saved.grantedAt : null;
    researchConsent = granted;
    if (granted) void restoreResearchReceipt();
  } catch (error) {
    if (generation !== accountGeneration) return;
    researchConsent = false;
    provider.researchGranted = granted ? false : provider.researchGranted;
    status("work-status", assistantErrorMessage(error), true);
  } finally {
    if (generation === accountGeneration) {
      researchBusy = false;
      syncProvider();
    }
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
  const previous = result.requestId ? [...el("conversation").children].find(item => item.dataset.requestId === result.requestId) : null;
  const turn = document.createElement("article");
  turn.className = "turn";
  if (result.requestId) turn.dataset.requestId = result.requestId;
  const reply = document.createElement("section");
  reply.className = "reply";
  const output = textElement("div", "", "assistant-answer");
  renderChatMarkdown(output,result.analysis);
  const heading = document.createElement("div");
  heading.className = "output-heading";
  const copy = textElement("button", "复制回复", "quiet");
  copy.type = "button";
  copy.addEventListener("click", () => void copyOutput(copy, output));
  heading.append(textElement("h3", "StepMark"), copy);
  reply.append(heading, output);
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
  if (previous) {
    previous.replaceChildren(...turn.children);
    return previous;
  }
  el("conversation").append(turn);
  return turn;
}

function saveWorkspaceDraft() {
  if (!invoke || !provider.userId || !localStateReady) return;
  void invoke("save_assistant_local_state", { userId: provider.userId,
    state: { draft: el("question").value, pendingAnalysis: [...pendingAnalysis], researchReceipt,
      coachingStyle: el("coaching-style").value || null,
      encouragementDisabled: !el("encouragement-enabled").checked } }).catch(() => {
      status("work-status", "本机草稿和偏好未能保存，请保留当前窗口。", true);
    });
}

async function restoreWorkspace(userId, generation) {
  const local = await invoke("load_assistant_local_state", { userId }).catch(() => null);
  if (generation !== accountGeneration || userId !== provider.userId) return;
  el("coaching-style").value = local?.coachingStyle ?? "";
  el("encouragement-enabled").checked = local?.encouragementDisabled !== true;
  localStateReady = true;
  syncWorkspace();
  if (!el("question").value && typeof local?.draft === "string") el("question").value = local.draft;
  for (const id of local?.pendingAnalysis ?? []) pendingAnalysis.add(id);
  researchReceipt = local?.researchReceipt ?? null;
  await restoreHistory();
  if (generation !== accountGeneration || userId !== provider.userId) return;
  for (const requestId of pendingAnalysis) void watchGrowthAnalysis(requestId);
  void restoreResearchReceipt();
}

async function restoreHistory(earlier = false) {
  if (!invoke || !provider.userId || workBusy) return;
  const userId = provider.userId;
  const generation = accountGeneration;
  const version = conversationVersion;
  el("restore-history").disabled = true;
  try {
    const history = await invoke("get_assistant_history", { consentUserId: userId, before: earlier ? historyCursor : null });
    if (generation !== accountGeneration || userId !== provider.userId || !Array.isArray(history?.messages)) return;
    for (const id of history.pendingAnalysisIds ?? []) pendingAnalysis.add(id);
    if (workBusy || conversationVersion !== version) return;
    const known = new Set(conversation.map(item => item.result.requestId));
    const anchor = el("conversation").firstChild;
    const loaded = [];
    for (let index = 0; index < history.messages.length - 1; index += 1) {
      const question = history.messages[index];
      const answer = history.messages[index + 1];
      if (question.role !== "user" || answer.role !== "assistant") continue;
      const result = { analysis: answer.text, deliverable: "", nextStep: "", requestId: answer.id.split(":")[0] };
      if (known.has(result.requestId)) continue;
      const completed = { question: question.text, result };
      const turn = addTurn(completed);
      if (anchor) el("conversation").insertBefore(turn, anchor);
      const shownHabit = answer.receipt && presentHabitReceipt(turn, { ...answer.receipt, habitChange: answer.receipt.change });
      if (answer.receipt) {
        presentPractice(turn, answer.receipt.practiceProposal);
        presentGoalPlan(turn, answer.receipt.goalPlanProposal);
      }
      const note = history.messages[index + 2];
      if (note?.id?.endsWith(":receipt")) {
        if (note.kind === "answer") {
          const answer = textElement("div", "", "receipt-query"); renderChatMarkdown(answer, note.text); turn.append(answer);
        } else presentAnalysisNotice(turn, note.text, shownHabit);
      }
      presentEncouragement(turn, answer.receipt?.encouragement);
      loaded.push(completed);
      index += 1;
    }
    conversation.unshift(...loaded);
    historyCursor = history.nextCursor ?? null;
    el("restore-history").textContent = historyCursor ? "加载更早对话" : "恢复历史";
    historyLoadedFor = userId;
    syncWorkspace();
    if (!earlier && conversation.length) window.requestAnimationFrame?.(() => {
      const scroll = el("chat-scroll");
      scroll.scrollTop = scroll.scrollHeight;
    });
  } catch {
    if (generation === accountGeneration) status("work-status", "暂时无法恢复历史，可点“恢复历史”重试。", true);
  } finally {
    if (generation === accountGeneration) el("restore-history").disabled = false;
  }
}

async function watchGrowthAnalysis(requestId, turn) {
  if (activeAnalysis.has(requestId)) return;
  activeAnalysis.add(requestId);
  pendingAnalysis.add(requestId);
  saveWorkspaceDraft();
  const generation = accountGeneration;
  const userId = provider.userId;
  const researchGranted = researchConsent && provider.researchGranted && el("ai-consent").checked;
  const researchGrantAt = provider.researchGrantAt;
  const line = turn ? textElement("p", "正在整理这次对话中的成长记录…", "receipt receipt-review") : null;
  if (line) turn.append(line);
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await waitForResearchPoll(Math.min(5000, 1200 + attempt * 250));
      if (generation !== accountGeneration || userId !== provider.userId) return;
      try {
        const value = await invoke("get_assistant_receipt", { requestId, consentUserId: userId });
        if (generation !== accountGeneration || userId !== provider.userId) return;
        if (["failed", "cancelled", "skipped"].includes(value?.receiptState)) {
          pendingAnalysis.delete(requestId);
          saveWorkspaceDraft();
          if (line) line.textContent = "成长记录暂未完成，可以继续对话后重试。";
          else status("work-status","上次后台分析未完成，对话已保留。可以继续交流后重试。",true);
          return;
        }
        const result = value?.workResult;
        if (!result) continue;
        if (!turn && result.conversationRequestId) turn = [...el("conversation").children]
          .find(item => item.dataset.requestId === result.conversationRequestId);
        pendingAnalysis.delete(requestId);
        saveWorkspaceDraft();
        if (line) line.remove();
        if (turn?.isConnected) {
          if (result.analysisReply) {
            const answer = textElement("div", "", "receipt-query"); renderChatMarkdown(answer, result.analysisReply); turn.append(answer);
          }
          const shownHabit = presentHabitReceipt(turn, result);
          if (result.analysisNotice) presentAnalysisNotice(turn, result.analysisNotice, shownHabit);
          else presentGrowthReceipt(turn, result);
          presentEncouragement(turn, result.encouragement);
          if (el("ai-consent").checked) {
            presentPractice(turn, result.practiceProposal);
            presentGoalPlan(turn, result.goalPlanProposal);
          }
        } else if (result.analysisNotice) status("work-status",result.analysisNotice);
        if (result.habitChanged) accountPanel.invalidateHabits();
        if (result.habitChanged || result.workEvidenceAdded > 0 || result.growthEvidence?.reviewPending) abilitySummary.invalidate();
        document.dispatchEvent(new CustomEvent("goals-changed"));
        const decision = value.decision ?? result.decision;
        if (researchGranted && researchConsent && researchGrantAt === provider.researchGrantAt && decision) {
          void watchResearchDecision(requestId, decision);
        }
        return;
      } catch { /* A later poll can recover a transient connection failure. */ }
    }
    if (line) line.textContent = "成长记录仍在后台整理，重新进入后会继续同步。";
  } finally { activeAnalysis.delete(requestId); }
}

function presentGoalPlan(turn, proposal) {
  if (!proposal?.goalId || !proposal.stages?.length) return;
  const { goalId, title, expectedRevision, reason, stages } = proposal;
  const card = document.createElement("section");
  card.className = "proposal";
  card.dataset.goalPlan = "";
  const items = document.createElement("ol");
  for (const stage of stages) {
    const item = textElement("li", stage.title);
    const fields = [stage.objective, stage.content, "完成标准 " + stage.completionCriterion,
      stage.dependsOn?.length ? "前置阶段 " + stage.dependsOn.map((key) => stages.find((other) => other.stageKey === key)?.title ?? key).join("、") : "",
      stage.estimatedMinutes == null ? "" : "预计 " + stage.estimatedMinutes + " 分钟",
      stage.weight == null ? "" : "阶段权重 " + stage.weight];
    for (const field of fields.filter(Boolean)) item.append(textElement("small", field));
    items.append(item);
  }
  const confirm = textElement("button", "确认新计划", "primary");
  const dismiss = textElement("button", "暂不调整", "quiet");
  const feedback = textElement("p", "", "status-line");
  feedback.setAttribute("role", "status");
  const generation = accountGeneration;
  confirm.addEventListener("click", async () => {
    if (confirm.disabled || generation !== accountGeneration || !provider.userId || !el("ai-consent").checked) return;
    confirm.disabled = dismiss.disabled = true;
    try {
      await invoke("confirm_goal_plan", { goalId, plan: { expectedRevision, reason, stages } });
      if (generation !== accountGeneration || !card.isConnected) return;
      card.replaceChildren(textElement("p", "新计划已保存。"));
      document.dispatchEvent(new Event("goals-changed"));
    } catch (error) {
      if (generation === accountGeneration) feedback.textContent = error?.code === "GOAL_PLAN_CHANGED"
        ? "目标已更改，请刷新后核对计划。" : "计划保存未确认，请查看目标后再试。";
    } finally {
      confirm.disabled = dismiss.disabled = false;
    }
  });
  dismiss.addEventListener("click", () => card.remove());
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(confirm, dismiss);
  card.append(textElement("h3", title + " · 调整草稿"), textElement("p", reason), items, actions, feedback);
  turn.append(card);
}

const contextLabels = {
  sleepHours: "睡眠时长（小时）", fatigue: "疲劳", stress: "压力", energy: "精力",
  exerciseMinutes: "运动（分钟）", localTimeMinutes: "本地时间（分钟）", timezoneOffsetMinutes: "时区偏移（分钟）"
};

function presentHabitReceipt(turn, result) {
  const change = result.habitChange;
  if (!change?.habitId || !change.habitTitle) return;
  const labels = { habit_created: "已建立习惯", opportunity_recorded: "已保存习惯记录", reflection_recorded: "已保存习惯反馈" };
  if (!Object.hasOwn(labels, change.kind)) return;
  const row = textElement("p", labels[change.kind] + "：「" + change.habitTitle + "」。", "receipt receipt-success");
  const view = textElement("button", change.kind === "habit_created" ? "查看习惯" : "查看记录", "text-button");
  view.type = "button";
  const generation = accountGeneration;
  view.addEventListener("click", () => {
    if (generation !== accountGeneration) return;
    el("sidebar-habits").click();
    void accountPanel.showHabitRecord(change);
  });
  row.append(view);
  turn.append(row);
  if (!result.workEvidenceAdded && !result.growthEvidence?.reviewPending && !result.growthEvidence?.reviewUnavailable) {
    turn.append(textElement("p", "这条习惯记录本身不更新能力评分。", "receipt"));
  }
  return change.habitTitle;
}

function presentEncouragement(turn, key) {
  const labels = { highFive: "击掌庆祝", starEyes: "星星眼", strength: "加油", trophy: "达成目标，送你一座奖杯" };
  if (typeof key !== "string" || !Object.hasOwn(labels, key) || turn.querySelector(".encouragement-sticker")) return;
  const image = document.createElement("img");
  image.className = "encouragement-sticker";
  image.alt = labels[key];
  image.src = "./stickers/" + key + ".webp";
  turn.append(image);
}

function presentAnalysisNotice(turn, notice, shownHabit) {
  // The linked habit row already conveys the first line of a combined receipt.
  const prefix = shownHabit && `已保存${shownHabit}的记录。`;
  const rest = prefix && (notice === prefix || notice.startsWith(prefix + "\n"))
    ? notice.slice(prefix.length).trimStart() : notice;
  if (rest) turn.append(textElement("p", rest, "receipt"));
}

function presentGrowthReceipt(turn, result) {
  if (result.workEvidenceAdded > 0) {
    turn.append(textElement("p", `已保存或更新 ${result.workEvidenceAdded} 条成长证据。`, "receipt receipt-success"));
  } else if (result.growthEvidence?.status === "duplicate") {
    turn.append(textElement("p", "成长证据已有记录，本次没有重复记录。", "receipt"));
  }
  if (result.growthEvidence?.status === "needs_confirmation") {
    turn.append(textElement("p", "部分信息待确认。可以补充发生日期或说明是哪一次行动。", "receipt receipt-review"));
  }
  if (result.growthEvidence?.reviewPending) {
    turn.append(textElement("p", "能力评价已排队。", "receipt receipt-review"));
  } else if (result.growthEvidence?.reviewUnavailable) {
    turn.append(textElement("p", "材料已保存，能力评价暂未完成。", "receipt receipt-review"));
  }
  if (!researchConsent) return;
  const generation = accountGeneration;
  for (const entry of result.growthEvidence?.entries ?? []) {
    const candidate = entry.contextCandidate;
    if (!candidate || !Number.isInteger(entry.revision)) continue;
    const details = document.createElement("div");
    details.className = "proposal";
    details.dataset.growthContext = "";
    const values = Object.entries(candidate.values ?? {}).filter(([key, value]) =>
      Object.hasOwn(contextLabels, key) && Number.isFinite(value)
    ).map(([key, value]) => `${contextLabels[key]} ${value}`).join("，");
    if (!values) continue;
    const feedback = textElement("p", `${values} · 待确认 · 暂不满足研究条件，正式评分未变化。`);
    details.append(feedback);
    if (candidate.status === "pending") {
      const button = textElement("button", "确认情境事实", "quiet");
      button.type = "button";
      button.addEventListener("click", async () => {
        if (generation !== accountGeneration || !researchConsent || button.disabled) return;
        button.disabled = true;
        try {
          const saved = await invoke("confirm_growth_context", {
            evidenceId: entry.id, expectedRevision: entry.revision, consentUserId: provider.userId
          });
          if (generation !== accountGeneration || !researchConsent) return;
          if (saved?.evidence?.contextCandidate?.status !== "confirmed") throw new Error("未收到确认回执");
          feedback.textContent = `${values} · 已确认 · 暂不满足研究条件，正式评分未变化。`;
          button.hidden = true;
        } catch (error) {
          if (generation === accountGeneration && researchConsent) {
            status("work-status", assistantErrorMessage(error), true);
            button.disabled = false;
          }
        }
      });
      details.append(button);
    } else feedback.textContent = `${values} · 已确认 · 暂不满足研究条件，正式评分未变化。`;
    turn.append(details);
  }
}

function presentPractice(turn, proposal) {
  if (!proposal?.id || !proposal.proof || !proposal.action || !el("ai-consent").checked) return;
  const generation = accountGeneration;
  const consentUserId = provider.userId;
  const action = proposal.action;
  const card = document.createElement("section");
  card.className = "proposal";
  card.dataset.practiceProposal = "";
  const primary = textElement("button", action.op === "suggest" ? (action.plan?.prediction ? "确认签发" : "接受实践") : "保存实践反馈", "primary");
  primary.type = "button";
  const isCurrent = () => generation === accountGeneration && consentUserId === provider.userId && el("ai-consent").checked && card.isConnected;
  let attempted = false;
  let complete = false;
  const done = textElement("button", "保存并完成", "quiet");
  done.type = "button";
  async function confirm(finish) {
    if (!isCurrent() || primary.disabled) return;
    primary.disabled = done.disabled = true;
    try {
      let result;
      if (attempted) {
        const receipt = await invoke("get_assistant_receipt", { requestId: proposal.id, consentUserId });
        result = receipt?.workResult;
      } else complete = finish;
      attempted = true;
      if (!isCurrent()) return;
      result ??= await invoke("confirm_assistant_practice", { requestId: proposal.id, proof: proposal.proof, consentUserId, complete });
      if (!isCurrent()) return;
      if (!result?.practice?.id) throw new Error("未确认实践保存结果。");
      selectedPractice = { id: result.practice.id, revision: result.practice.revision };
      card.replaceChildren(textElement("p", result.analysis));
      if (result.practice.workEvidenceChanged === true) abilitySummary.invalidate();
      syncProvider();
    } catch (error) {
      if (isCurrent()) {
        primary.textContent = "查看原回执";
        status("work-status", assistantErrorMessage(error), true);
      }
    } finally { if (isCurrent()) primary.disabled = false; }
  }
  card.append(textElement("h3", action.op === "suggest" ? action.plan?.title ?? "实践建议" : "实践反馈"));
  card.append(textElement("p", action.op === "suggest" ? `${action.plan?.nextAction ?? ""} ${action.plan?.successCriteria ?? ""}` : action.quote ?? ""));
  const prediction = action.plan?.prediction;
  if (prediction) card.append(textElement("p", `预测事件 ${prediction.event} · ${Math.round(prediction.probability * 100)}% · 到期 ${new Date(prediction.deadline).toLocaleString()} · 核对 ${prediction.check}`));
  const resolution = action.predictionResolution;
  if (resolution) card.append(textElement("p", `核对预测结果 · ${{
    occurred: "已发生", did_not_occur: "未发生", unknown: "无法确认"
  }[resolution.outcome] ?? "待确认"} · ${resolution.evidence}`));
  primary.addEventListener("click", () => void confirm(false));
  done.addEventListener("click", () => void confirm(true));
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(primary);
  if (action.op === "feedback" && !action.predictionResolution) actions.append(done);
  const dismiss = textElement("button", "暂不处理", "quiet");
  dismiss.type = "button";
  dismiss.addEventListener("click", () => card.remove());
  actions.append(dismiss);
  card.append(actions);
  turn.append(card);
}

async function sendQuestion(event) {
  event.preventDefault();
  if (workBusy || providerBusy || dictation || !provider.userId) return;
  const input = el("question");
  const draft = input.value.trim();
  const question = pendingRequest?.request.question ?? (habitFeedback ? "关于习惯「" + habitFeedback + "」的近况：\n" : "") + draft;
  if (!pendingRequest && !draft) {
    input.focus();
    return;
  }
  if (!pendingRequest && question.length > 16000) {
    status("work-status", "文字和习惯名称合计超过 16000 字符，请缩短后发送。", true);
    input.focus();
    return;
  }
  const preferences = {
    userId: provider.userId, ai: el("ai-consent").checked === true,
    research: researchConsent && provider.researchGranted,
    researchGrantAt: provider.researchGrantAt,
    recordGrowth: el("record-growth-evidence").checked === true,
    personalGrowth: el("personal-growth-consent").checked === true, selectedPractice,
    coachingStyle: el("coaching-style").value,
    selectedGoalId: goalContext?.id
  };
  const retry = Boolean(pendingRequest);
  if (!retry && (!preferences.ai || !provider.configured)) return;
  conversationVersion += 1;
  pendingRequest ??= { request: freezeAssistantRequest(question, conversation, preferences), receiptOnly: false };
  const pending = pendingRequest;
  const generation = accountGeneration;
  workBusy = true;
  stopResearchPolling();
  syncProvider();
  status("work-status", "StepMark AI 正在处理这件事…");
  let turn;
  let followReply = false;
  try {
    let result;
    if (retry) {
      const receipt = await invoke("get_assistant_receipt", {
        requestId: pending.request.requestId, consentUserId: pending.request.consentUserId
      });
      if (generation !== accountGeneration) return;
      result = receipt?.workResult;
      if (!result && !canRetryAssistantRequest(pending.request, receipt, { ...preferences, receiptOnly: pending.receiptOnly })) {
        pending.receiptOnly = true;
        status("work-status", "原请求的保存状态未确认。可以继续查询原回执，或明确发起新请求。");
        return;
      }
    }
    if (!result) {
      const run = {requestId:pending.request.requestId,text:"",stopped:false};
      generationRun = run;
      run.turn = addTurn({question,result:{analysis:"正在生成…",deliverable:"",nextStep:"",requestId:run.requestId}});
      run.output = run.turn.querySelector(".assistant-answer");
      syncWorkspace();
      const unlisten = await window.__TAURI__?.event?.listen("assistant-stream", event => {
        if (generation !== accountGeneration || generationRun !== run || run.stopped || event.payload?.requestId !== run.requestId) return;
        const follow = nearLatestTurn();
        run.text += event.payload.text ?? "";
        renderChatMarkdown(run.output,run.text);
        if (follow) { const scroll=el("chat-scroll");scroll.scrollTop=scroll.scrollHeight; }
      });
      try {
        if (run.stopped) throw {code:"ASSISTANT_REQUEST_CANCELLED",message:"已停止生成。"};
        result = await invoke("work_on_problem", { request: pending.request });
      }
      finally { unlisten?.(); }
      run.turn.remove();
      if (generationRun === run) generationRun = null;
    }
    if (generation !== accountGeneration) return;
    if (result.workEvidenceAdded > 0 || result.growthEvidence?.reviewPending || result.habitChanged) abilitySummary.invalidate();
    if (result.habitChanged) accountPanel.invalidateHabits();
    if (pending.request.consentToResearch && !researchConsent) {
      result = { ...result, analysis: "这条请求已处理。研究授权已变化。", decision: null, nextStep: "" };
    }
    result = { ...result, requestId: pending.request.requestId };
    const completed = { question, result };
    followReply = conversation.length === 0 || nearLatestTurn();
    turn = addTurn(completed);
    presentHabitReceipt(turn, result);
    presentGrowthReceipt(turn, result);
    presentEncouragement(turn, result.encouragement);
    if (!pending.request.consentToResearch || researchConsent) {
      presentPractice(turn, result.practiceProposal);
      presentGoalPlan(turn, result.goalPlanProposal);
    }
    const existingIndex = conversation.findIndex(item => item.result.requestId === result.requestId);
    if (existingIndex < 0) conversation.push(completed);
    else conversation[existingIndex] = completed;
    input.value = "";
    habitFeedback = null;
    goalContext = null;
    saveWorkspaceDraft();
    pendingRequest = null;
    status("work-status", "");
    if (researchConsent && result.requestId && result.decision) {
      void watchResearchDecision(result.requestId, result.decision);
    } else {
      presentResearchDecision(null);
    }
    if (result.analysisRequestId) void watchGrowthAnalysis(result.analysisRequestId, turn);
  } catch (error) {
    if (generation !== accountGeneration) return;
    const run = generationRun;
    if (run?.stopped || error?.code === "ASSISTANT_REQUEST_CANCELLED") {
      if (run?.text) {
        const result = {analysis:run.text,deliverable:"",nextStep:"",requestId:run.requestId};
        conversation.push({question,result});
        run.turn.append(textElement("p","已停止生成。","receipt"));
      } else run?.turn?.remove();
      generationRun = null;
      pendingRequest = null;
      input.value = "";
      habitFeedback = null;
      goalContext = null;
      saveWorkspaceDraft();
      status("work-status","已停止生成。");
      return;
    }
    run?.turn?.remove();
    generationRun = null;
    if (["ASSISTANT_REQUEST_ALREADY_ATTEMPTED", "ASSISTANT_REQUEST_ID_REUSED",
         "ASSISTANT_RECEIPT_RECOVERY_REQUIRED", "RESEARCH_CONSENT_REVOKED", "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED",
         "ASSISTANT_CONSENT_ACCOUNT_CHANGED", "UNAUTHENTICATED"].includes(error?.code)) pending.receiptOnly = true;
    status("work-status", assistantErrorMessage(error), true);
  } finally {
    if (generation === accountGeneration) {
      workBusy = false;
      syncProvider();
    }
  }
  if (!el("view-workspace").hidden && (!turn || followReply)) {
    input.focus({ preventScroll: true });
    turn?.scrollIntoView({ block: "start" });
  }
}

function resetWorkspaceAccount() {
  if (generationRun) void invoke?.("stop_assistant_generation",{requestId:generationRun.requestId});
  generationRun = null;
  clearTimeout(draftTimer);
  saveWorkspaceDraft();
  stopDictation(true);
  status("dictation-status", dictationHint);
  accountGeneration += 1;
  pendingRequest = null;
  habitFeedback = null;
  goalContext = null;
  selectedPractice = null;
  conversation.length = 0;
  historyLoadedFor = null;
  historyCursor = null;
  conversationVersion += 1;
  pendingAnalysis.clear();
  activeAnalysis.clear();
  starterPrompt = "";
  providerBusy = false;
  researchBusy = false;
  workBusy = false;
  Object.assign(provider, { userId: null, configured: false, signedIn: false, researchGranted: false, reauthorize: false, readFailed: false });
  provider.researchGrantAt = null;
  researchConsent = false;
  researchReceipt = null;
  el("ai-consent").checked = false;
  el("record-growth-evidence").checked = false;
  el("personal-growth-consent").checked = false;
  localStateReady = false;
  el("coaching-style").value = "";
  el("encouragement-enabled").checked = true;
  el("consent-controls").open = false;
  el("question").value = "";
  el("conversation").replaceChildren();
  status("key-status", "");
  el("provider-diagnostics").hidden = true;
  el("provider-error-detail").textContent = "";
  stopResearchPolling();
  presentResearchDecision(null);
  status("work-status", "");
  syncProvider();
}

// Enter and short taps can finish before the browser paints :active.
// This feedback never delays navigation or invokes the action itself.
function showPress(control) {
  if (!control?.animate || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) return;
  control.animate({ scale: [".97", "1"] }, { duration: 150, easing: "ease-out" });
}

function initialize() {
  document.addEventListener?.("click", (event) => {
    if (event.isTrusted) showPress(event.target.closest?.("button:enabled, summary.quiet"));
  }, true);
  for (const button of navigation)
    button.addEventListener("click", () => showView(button.dataset.view));
  el("open-connection").addEventListener("click", () => showView("connections", true));
  el("retry-ai").addEventListener("click", () => void readProvider());
  const controls = el("consent-controls");
  el("open-authorizations").addEventListener("click", () => {
    showView("workspace");
    controls.open = true;
    controls.querySelector("summary").focus();
  });
  controls.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !controls.open) return;
    event.preventDefault();
    controls.open = false;
    controls.querySelector("summary").focus();
  });
  document.addEventListener?.("pointerdown", (event) => {
    if (controls.open && !controls.contains(event.target)) controls.open = false;
  });
  const transcript = el("chat-scroll");
  transcript.addEventListener("scroll", syncTurnNavigation);
  el("latest-turn").addEventListener("click", () => {
    transcript.scrollTop = transcript.scrollHeight;
    transcript.focus({ preventScroll: true });
  });
  for (const starter of starters)
    starter.addEventListener("click", () => {
      starterPrompt = starter.dataset.starter;
      syncWorkspace();
      el("question").focus();
    });
  el("new-problem").addEventListener("click", () => {
    if (workBusy) return;
    stopDictation(true);
    status("dictation-status", dictationHint);
    conversation.length = 0;
    pendingRequest = null;
    habitFeedback = null;
    goalContext = null;
    starterPrompt = "";
    stopResearchPolling();
    presentResearchDecision(null);
    el("conversation").replaceChildren();
    el("question").value = "";
    saveWorkspaceDraft();
    status("work-status", "");
    syncWorkspace();
    el("question").focus();
  });
  el("composer").addEventListener("submit", sendQuestion);
  let composing = false;
  el("question").addEventListener("compositionstart", () => { composing = true; });
  el("question").addEventListener("compositionend", () => { composing = false; });
  el("question").addEventListener("blur", () => { composing = false; });
  el("question").addEventListener("beforeinput", (event) => {
    if (composing && event.inputType === "insertLineBreak") event.preventDefault();
  });
  el("restore-history").addEventListener("click", () => { void restoreHistory(Boolean(historyCursor)); });
  el("question").addEventListener("input", () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveWorkspaceDraft, 250);
  });
  el("question").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || composing || event.isComposing || event.keyCode === 229 || el("send").disabled) return;
    event.preventDefault();
    if (event.repeat) return;
    el("composer").requestSubmit();
    showPress(el("send"));
  });
  el("dictation").addEventListener("click", () => void toggleDictation());
  el("stop-generation").addEventListener("click", () => {
    if (!generationRun || generationRun.stopped) return;
    generationRun.stopped = true;
    syncWorkspace();
    void invoke("stop_assistant_generation",{requestId:generationRun.requestId});
  });
  status("dictation-status", dictationHint);
  window.addEventListener?.("pagehide", () => { saveWorkspaceDraft(); stopDictation(true); });
  el("growth-practices").addEventListener("click", () => {
    if (invoke) void invoke("open_growth_practices").catch((error) => status("work-status", assistantErrorMessage(error), true));
  });
  el("clear-practice").addEventListener("click", () => { selectedPractice = null; syncProvider(); });
  el("encouragement-enabled").addEventListener("change", () => {
    syncWorkspace();
    saveWorkspaceDraft();
  });
  el("coaching-style").addEventListener("change", () => {
    if (pendingRequest?.request.coachingStyle) pendingRequest.receiptOnly = true;
    saveWorkspaceDraft();
  });
  el("ask-growth-profile").addEventListener("click", () => {
    if (el("profile-guidance").hidden || el("ask-growth-profile").disabled) return;
    controls.open = false;
    const input = el("question");
    input.focus();
    if (input.value.trim() || goalContext || habitFeedback || selectedPractice) {
      status("work-status", "请先处理当前草稿或取消关联，再查看成长画像。");
      return;
    }
    input.value = "看看我的成长画像，结合当前目标、习惯和能力表现，建议今天最值得做的一小步。";
    saveWorkspaceDraft();
    status("work-status", "可以修改问题，发送后再查看成长画像。");
  });
  el("personal-growth-consent").addEventListener("change", () => {
    const checked = el("personal-growth-consent").checked;
    const userId = provider.userId;
    if (!checked) {
      if (pendingRequest?.request.personalGrowth) pendingRequest.receiptOnly = true;
      for (const node of document.querySelectorAll("[data-practice-proposal]")) node.remove();
      for (const node of document.querySelectorAll("[data-goal-plan]")) node.remove();
    }
    if (invoke && userId) void invoke("set_personal_growth_preference", { granted: checked, userId }).catch(() => {
      if (provider.userId !== userId) return;
      status("work-status", "仅在当前窗口应用这次设置，本机偏好未保存。", true);
    });
    syncWorkspace();
  });
  el("new-assistant-request").addEventListener("click", () => {
    if (workBusy) return;
    pendingRequest = null;
    goalContext = null;
    status("work-status", "下一次发送会创建新请求。");
    syncWorkspace();
  });
  el("ai-consent").addEventListener("change", () => {
    if (!el("ai-consent").checked && pendingRequest) pendingRequest.receiptOnly = true;
    if (!el("ai-consent").checked) for (const node of document.querySelectorAll("[data-practice-proposal]")) node.remove();
    if (!el("ai-consent").checked) for (const node of document.querySelectorAll("[data-goal-plan]")) node.remove();
    if (!el("ai-consent").checked) { stopResearchPolling(); presentResearchDecision(null); }
    else void restoreResearchReceipt();
    syncProvider();
  });
  el("record-growth-evidence").addEventListener("change", () => {
    if (!el("record-growth-evidence").checked && pendingRequest?.request.recordGrowthEvidence) pendingRequest.receiptOnly = true;
    syncWorkspace();
  });
  el("research-consent").addEventListener("change", () =>
    void changeResearchConsent(el("research-consent").checked));
  document.addEventListener?.("account-ready", (event) => {
    workspaceUserId = event.detail?.userId ?? null;
    if (event.detail?.sessionChanged) resetWorkspaceAccount();
    void readProvider();
  });
  document.addEventListener?.("account-signed-out", () => {
    workspaceUserId = null;
    resetWorkspaceAccount();
  });
  syncProvider();
  if (invoke) {
    void readProvider();
  } else {
    el("ai-unavailable-copy").textContent = "请在 StepMark Windows 软件中连接账号。";
  }
  el("cancel-habit-feedback").addEventListener("click", () => {
    if (workBusy || pendingRequest) return;
    habitFeedback = null;
    syncWorkspace();
    el("question").focus();
  });
  el("cancel-goal-context").addEventListener("click", () => {
    if (workBusy || pendingRequest) return;
    goalContext = null;
    syncWorkspace();
    el("question").focus();
  });
  accountPanel = initializeAccountPanel(invoke, {
    onHabitFeedback(title) {
      showView("workspace");
      if (workBusy || pendingRequest) {
        status("work-status", "先完成或处理原请求，再关联新的习惯反馈。");
        return;
      }
      goalContext = null;
      habitFeedback = title;
      syncWorkspace();
      el("question").focus();
    }
  });
  abilitySummary = initializeAbilitySummary(invoke, {
    stopDictation: () => stopDictation(true), recheckSession: accountPanel.recheckSession
  });
  if (invoke) initializeGoalsPanel(invoke, (goal) => {
    showView("workspace");
    if (workBusy || pendingRequest) {
      status("work-status", "先完成或处理原请求，再讨论目标。");
      return;
    }
    habitFeedback = null;
    selectedPractice = null;
    goalContext = goal;
    syncProvider();
    el("question").focus();
  });
}

initialize();
