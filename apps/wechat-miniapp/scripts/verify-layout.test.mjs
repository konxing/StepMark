/**
 * Structural mini-program render contract tests. These are NOT a substitute for
 * WeChat Developer Tools or screenshots from actual mobile devices.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { withHabitCalendar } = createRequire(import.meta.url)("../lib/habit-calendar");
const wxml = readFileSync(resolve(root, "pages/index/index.wxml"), "utf8");
const wxss = readFileSync(resolve(root, "pages/index/index.wxss"), "utf8");
const pageDir = resolve(root, "pages/index");
const entry = resolve(pageDir, "index.js");
const logic = readdirSync(pageDir)
  .filter((name) => name.endsWith(".js"))
  .map((name) => readFileSync(resolve(pageDir, name), "utf8"))
  .join("\n");
let page;
runInNewContext(readFileSync(entry, "utf8"), {
  require: createRequire(entry),
  get wx() { return globalThis.wx; },
  Page(definition) {
    page = definition;
  }
});
const app = JSON.parse(readFileSync(resolve(root, "app.json"), "utf8"));

test("history receipt metadata restores as a turn status and query answer, not an object string", () => {
  const { restoreChatHistoryMessages } = createRequire(entry)(resolve(pageDir, "assistant.js"));
  const proposal = { id: "practice-1", proof: "owner-bound-proof" };
  const messages = restoreChatHistoryMessages([
    { id: "turn:user", turnId: "turn", role: "user", text: "现在怎么样？", kind: "message" },
    { id: "turn:assistant", turnId: "turn", role: "assistant", text: "我来核对。", kind: "message",
      receipt: { analysisNotice: "记录已核对", analysisReply: "当前有 2 次真实记录。", practiceProposal: proposal } },
    { id: "analysis:receipt", turnId: "turn", role: "assistant", text: "当前有 2 次真实记录。", kind: "answer" }
  ]);
  assert.equal(messages.length, 2, "legacy receipt compatibility must not duplicate the attached answer");
  const assistant = messages[1];
  assert.equal(assistant.receipt, "记录已核对");
  assert.equal(assistant.queryAnswer, "当前有 2 次真实记录。");
  assert.ok(assistant.queryBlocks.length);
  assert.deepEqual(assistant.analysisReceipt.practiceProposal, proposal);
  assert.equal(assistant.requestId, "turn");
  assert.equal(assistant.id, "chat-turn-assistant");
});

function structuralTags(src) {
  const stack = [],
    found = new Map();
  const voids = new Set(["input", "radio", "switch", "image", "icon", "checkbox", "progress"]);
  for (let i = 0; i < src.length; ) {
    const pos = src.indexOf("<", i);
    if (pos < 0) break;
    if (src.startsWith("<!--", pos)) {
      const finish = src.indexOf("-->", pos + 4);
      assert.ok(finish > pos, "unterminated WXML comment");
      i = finish + 3;
      continue;
    }
    let end = pos + 1,
      quote = null;
    for (; end < src.length; end++) {
      const char = src[end];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
    }
    assert.ok(end < src.length, "unterminated WXML tag");
    const body = src.slice(pos + 1, end).trim();
    i = end + 1;
    if (body.startsWith("!") || body.startsWith("?")) continue;
    const closing = body.startsWith("/");
    const match = body.match(/^\/?([a-z][a-z0-9-]*)\b/i);
    assert.ok(match, "malformed WXML tag " + body.slice(0, 28));
    const name = match[1];
    found.set(name, (found.get(name) || 0) + 1);
    if (voids.has(name) || body.endsWith("/")) continue;
    if (closing) assert.equal(stack.pop(), name, "mismatched WXML " + name);
    else stack.push(name);
  }
  assert.deepEqual(stack, [], "unclosed WXML tags");
  return found;
}
test("mobile WXML has balanced containers and a safe chat data contract", () => {
  const tags = structuralTags(wxml);
  assert.ok(tags.get("scroll-view") >= 1, "chat scroll needs a bounded view");
  for (const key of [
    "chatMessages",
    "chatInput",
    "chatConsent",
    "chatBusy",
    "chatBottomId",
    "modules",
    "dueReviews",
    "progress",
    "recentReflections",
    "showAdvanced"
  ]) {
    assert.ok(wxml.includes(key), "missing visible " + key);
    assert.ok(Object.hasOwn(page.data, key), "missing JS state " + key);
  }
  for (const [, handler] of wxml.matchAll(/\b(?:bind|catch)[a-z]+="([A-Za-z_]\w*)"/g)) {
    assert.equal(typeof page[handler], "function", "missing JS handler " + handler);
  }
  assert.match(wxml, /bindtap="sendChat"/);
  assert.match(wxml, /bindchange="onChatConsent"/);
  assert.match(wxml, /encouragementEnabled && item.role == 'assistant' && item.sticker/);
  assert.match(wxml, /src="{{item.sticker.src}}" webp="{{true}}"/);
  assert.match(wxml, /bindtap="prepareGrowthProfile"/);
  assert.match(wxml, /bindtap="chooseCoachingStyle"/);
  assert.match(wxml, /wx:if="{{showAdvanced}}"/);
  assert.match(logic, /\/api\/v1\/assistant/);
});
test("small-phone layout has width constraints and bottom safe-area protection", () => {
  assert.match(wxss, /safe-area-inset-bottom/);
  assert.match(wxss, /max-width:\s*100vw/);
  assert.match(wxss, /overflow-x:\s*hidden/);
  assert.match(wxss, /\.chat-feed\s*\{[^}]*height:/s);
  assert.match(wxss, /\.chat-textarea\s*\{[^}]*min-width:\s*0/s);
  assert.match(wxss, /\.chat-bubble\s*\{[^}]*overflow-wrap:/s);
  assert.ok(app.pages.includes("pages/index/index"));
});

test("only the latest habit refresh can publish habits, reminders or an expired session", async (t) => {
  const previous = globalThis.wx;
  t.after(() => { globalThis.wx = previous; });
  let token = "a";
  globalThis.wx = {
    getStorageSync: () => token,
    removeStorageSync: () => { token = null; }
  };
  const firstList = Promise.withResolvers();
  const firstReminders = Promise.withResolvers();
  const listReads = [firstList.promise, { habits: [{ id: "old" }] }, { habits: [{ id: "updated" }] }];
  const reminderReads = [firstReminders.promise, { due: [{ id: "new-reminder" }] }];
  const view = {
    ...page, data: { ...structuredClone(page.data), authenticated: true },
    setData(update) { Object.assign(this.data, update); },
    api(path) {
      return path.endsWith("/due") ? reminderReads.shift() : listReads.shift();
    },
    bootstrap() { this.reconnecting = true; }
  };
  const stale = view.loadHabits();
  const oldReminders = view.loadHabits();
  await Promise.resolve();
  await view.loadHabits();
  firstList.resolve({ habits: [{ id: "stale" }] });
  firstReminders.resolve({ due: [{ id: "old-reminder" }] });
  await Promise.all([stale, oldReminders]);
  assert.deepEqual(view.data.modules, [{ id: "updated" }]);
  assert.deepEqual(view.data.dueReviews, [{ id: "new-reminder" }]);

  view.api = async () => { throw new Error("登录信息已过期"); };
  const previousSession = view.loadHabits();
  token = "b";
  await previousSession;
  assert.equal(token, "b");
  assert.equal(view.data.authenticated, true);
  await view.loadHabits();
  assert.equal(token, null);
  assert.equal(view.data.authenticated, false);
  assert.equal(view.reconnecting, true);
  token = "c";
  view.reconnecting = false;
  Object.assign(view.data, { authenticated: true, loading: true });
  await view.loadHabits();
  assert.equal(view.reconnecting, false);
  assert.match(view.data.status, /请重新连接/);
});

test("habit details ignore late reads after selection changes and only correct the displayed habit", async (t) => {
  const original = { wx: globalThis.wx, getApp: globalThis.getApp };
  t.after(() => Object.assign(globalThis, original));
  globalThis.wx = { getStorageSync: (key) => key === "stepmark_mobile_access" ? "test-token" : Date.now() + 60_000 };
  globalThis.getApp = () => ({ globalData: { apiBase: "https://stepmark.xin" } });
  const reads = new Map();
  const corrections = [];
  const event = (id) => ({ id: `event-${id}`, revision: 1, eligible: true, completed: true });
  const details = (id) => ({
    [withHabitCalendar(`/api/v1/habits/${id}/progress`)]: { habitId: id },
    [`/api/v1/habits/${id}/training`]: { recentPractices: [{ action: id }] },
    [`/api/v1/habits/${id}/reflections`]: { reflections: [{ id: `reflection-${id}` }] },
    [`/api/v1/observations?habitId=${id}`]: { events: [event(id)] }
  });
  let delayReads = true;
  const view = {
    ...page,
    data: { ...structuredClone(page.data), authenticated: true },
    setData(update) { Object.assign(this.data, update); },
    async api(path, method, body) {
      if (method === "PUT") {
        corrections.push({ path, body });
        return {};
      }
      if (!delayReads) return details("B")[path];
      return new Promise((resolve, reject) => reads.set(path, { resolve, reject }));
    },
    async loadHabits() {},
    noteAbilityEvidenceChange() {}
  };
  const tap = (id, kind) => ({ currentTarget: { dataset: { id, kind } } });
  const releaseDetails = (id, failedProgress = false) => {
    for (const [path, response] of Object.entries(details(id))) {
      if (failedProgress && path.split("?")[0].endsWith("/progress")) reads.get(path).reject(new Error("late A failure"));
      else reads.get(path).resolve(response);
    }
  };

  const firstA = view.openProgress(tap("A"));
  releaseDetails("A");
  await firstA;
  const auditA = view.toggleAuditHistory(tap("event-A"));
  const lateA = view.openProgress(tap("A"));
  const currentB = view.openProgress(tap("B"));
  assert.equal(view.data.progress, null);
  assert.deepEqual(view.data.recentEvents, []);
  assert.deepEqual(view.data.recentReflections, []);
  releaseDetails("B");
  await currentB;
  const status = view.data.status;
  releaseDetails("A", true);
  reads.get("/api/v1/observations/event-A?offset=0").resolve({ corrections: [], nextOffset: 10 });
  await Promise.all([lateA, auditA]);
  assert.equal(view.data.selectedHabitId, "B");
  assert.equal(view.data.progress.habitId, "B");
  assert.equal(view.data.habitAbilityPractice.recent[0].action, "B");
  assert.equal(view.data.recentEvents[0].id, "event-B");
  assert.equal(view.data.recentReflections[0].id, "reflection-B");
  assert.equal(view.data.auditEventId, "");
  assert.equal(view.data.auditLoading, false);
  assert.equal(view.data.status, status);

  delayReads = false;
  await view.correctOpportunity(tap("event-A", "missed"));
  await view.correctOpportunity(tap("event-B", "missed"));
  assert.deepEqual(corrections, [{
    path: "/api/v1/observations/event-B",
    body: { expectedRevision: 1, eligible: true, completed: false }
  }]);
});

test("training shortcut scrolls after the closed section renders", (t) => {
  const previousWx = globalThis.wx;
  const scrolls = [];
  globalThis.wx = { pageScrollTo: ({ selector }) => scrolls.push(selector) };
  t.after(() => { globalThis.wx = previousWx; });
  let rendered;
  const client = {
    ...page,
    data: { ...page.data, showAdvanced: false },
    setData(change, callback) {
      Object.assign(this.data, change);
      rendered = callback;
    }
  };
  const tap = { currentTarget: { dataset: { section: "practice" } } };
  client.jumpToSection(tap);
  assert.equal(client.data.showAdvanced, true);
  assert.deepEqual(scrolls, []);
  rendered();
  client.jumpToSection(tap);
  assert.deepEqual(scrolls, ["#section-practice", "#section-practice"]);
});

test("section navigation and returning to chat honor the view's motion setting without delaying taps", (t) => {
  const previousWx = globalThis.wx;
  t.after(() => { globalThis.wx = previousWx; });
  const scrolls = [];
  const client = {
    ...page, data: { ...structuredClone(page.data), chatConsentUser: "owner" },
    setData(change) { Object.assign(this.data, change); }
  };
  const go = section => client.jumpToSection({ currentTarget: { dataset: { section } } });
  globalThis.wx = { pageScrollTo: ({selector, duration}) => scrolls.push([selector, duration]) };
  client.onReady();
  go("goals");
  go("other");
  let width = 1;
  wx.createSelectorQuery = () => ({
    select(selector) { assert.equal(selector, "#motion-setting"); return this; },
    boundingClientRect(callback) { this.callback = callback; return this; },
    exec() { this.callback({ width }); }
  });
  client.onShow();
  go("habits");
  client.discussGoal({ currentTarget: { dataset: { id: "goal", title: "阅读" } } });
  width = 0;
  client.onShow();
  go("goals");
  client.discussGoal({ currentTarget: { dataset: { id: "goal", title: "阅读" } } });
  assert.deepEqual(scrolls, [["#section-goals", 0], ["#section-habits", 180], ["#section-chat", 220],
    ["#section-goals", 0], ["#section-chat", 0]]);
  const appStyle = readFileSync(resolve(root, "app.wxss"), "utf8");
  assert.match(wxml, /id="motion-setting" aria-hidden="true"/);
  assert.match(wxss, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.motion-setting\s*\{\s*width:\s*1px/);
  assert.match(appStyle, /@media\s*\(prefers-reduced-motion:\s*no-preference\)[^@]*\.button-hover\s*\{[^}]*transform:/);
});

test("home and detail share ability values while visibility and reads follow the verified account", async (t) => {
  const original = { wx: globalThis.wx, getApp: globalThis.getApp };
  t.after(() => Object.assign(globalThis, original));
  const storage = new Map([
    ["stepmark_mobile_access", "account-a"],
    ["stepmark_mobile_expires", Date.now() + 120_000]
  ]);
  const apiBase = "https://stepmark.xin";
  globalThis.wx = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value)
  };
  globalThis.getApp = () => ({ globalData: { apiBase } });
  const ability = (abilityCode, extra = {}) => ({
    abilityCode, title: abilityCode, scale: "0_100", overallScore: null, displayedTrack: null,
    evidenceStatus: "insufficient", stale: false, updating: false,
    coverage: { observed: 0, required: 5, labels: [], missingLabels: [] },
    independentTaskCount: 0, observedDayCount: 0, lastPerformanceAt: null,
    delta: { comparable: false, value: null, window: "7d" },
    model: { code: "ability-growth-index-v1", version: "1", validationLevel: "engineering_prior", calibrated: false },
    scope: null, tracks: [], evidence: [], relatedHabits: [], note: "", ...extra
  });
  const summary = { abilities: [
    ability("thinking", { overallScore: 0, evidenceStatus: "forming" }),
    ability("expression", {
      evidenceStatus: "forming", stale: true, lastChangeReason: "source_correction", pendingPractice: 0.037,
      scoreBasis: { conditions: "AI 协作 · 3 个任务 · 2 天", breakdown: "任务表现 72.40 · 练习预测 +0.04（待验证）" },
      coverage: { observed: 1, required: 5, labels: ["准确性"], missingLabels: ["简洁性"] },
      displayedTrack: { label: "准确性", score: 72.438, pendingPractice: 0.037 },
      evidence: [{ id: "evidence", label: "准确性", observedOn: "2026-12-01", rubric: "natural", level: 3 }]
    }),
    ability("observation", { level: 4 }),
    ability("prediction", { coverage: { observed: 0, required: 5, labels: [], missingLabels: ["概率估计", "预测准确性", "校准程度"] },
      validation: { targetCount: 28, practicePairs: 10, decision: "candidate" } }),
    ability("creativity")
  ] };
  const calls = [];
  let release;
  let deferSummary = false;
  const makePage = (definition) => ({
    ...definition,
    homeAbilityPageVisible: true,
    data: { ...structuredClone(definition.data), authenticated: true },
    setData(update) { Object.assign(this.data, update); },
    async api(path) {
      calls.push(path);
      const id = storage.get("stepmark_mobile_access");
      if (path === "/api/v1/me") return { user: { id } };
      assert.match(path, /^\/api\/v1\/measurement-evidence(?:\?view=summary)?$/u);
      if (deferSummary) return new Promise((resolve) => { release = resolve; });
      return summary;
    }
  });
  const view = makePage(page);
  await view.readHomeAbilities();
  assert.deepEqual(view.data.homeAbilityRows[1].scoreBasis, summary.abilities[1].scoreBasis);
  assert.equal(view.data.homeAbilityRows[0].scoreBasis, null);
  const display = view.data.homeAbilityRows.map(({ scoreText, statusText, trackLabel }) => [scoreText, statusText, trackLabel]);
  assert.deepEqual(display.slice(0, 3), [
    ["0.0 / 100", "初步估计", ""],
    ["72.4 / 100", "需要近期材料 · 已覆盖 1/5 项", "准确性"],
    ["未评估", "证据不足", ""]
  ]);
  view.changeHomeAbilitySelection({ detail: { value: ["creativity", "thinking"] } });
  assert.deepEqual(view.data.homeAbilityRows.map((row) => row.abilityCode), ["thinking", "creativity"]);
  view.hideHomeAbilities();
  assert.equal(storage.get(`stepmark:home-ability-visible:v1:${apiBase}:account-a`), false);
  await view.noteAbilityEvidenceChange();
  const reopened = makePage(page);
  await reopened.readHomeAbilities();
  assert.equal(reopened.data.homeAbilityVisible, false);
  assert.equal(calls.filter((path) => path.includes("?view=summary")).length, 1);

  const detailEntry = resolve(root, "pages/abilities/index.js");
  let definition;
  runInNewContext(readFileSync(detailEntry, "utf8"), {
    require: createRequire(detailEntry),
    clearTimeout, setTimeout,
    Page(value) { definition = value; }
  });
  assert.ok(app.pages.includes("pages/abilities/index"));
  structuralTags(readFileSync(resolve(root, "pages/abilities/index.wxml"), "utf8"));
  const detail = makePage(definition);
  await detail.onShow();
  assert.deepEqual(detail.data.rows.slice(0, 3).map(({ scoreText, statusText, trackLabel }) => [scoreText, statusText, trackLabel]), display.slice(0, 3));
  assert.equal(detail.data.rows[1].detailScoreText, "72.44 / 100");
  assert.equal(detail.data.rows[1].pendingPractice, "0.04");
  assert.deepEqual(detail.data.rows[1].scoreBasis, summary.abilities[1].scoreBasis);
  assert.equal(detail.data.rows[1].lastChange, "源材料更正后重新估计");
  assert.equal(detail.data.rows[1].evidence[0].level, 3);
  assert.equal(detail.data.rows[3].unavailableForecast, "预测准确性、校准程度");
  assert.equal(detail.data.rows[3].uncovered, "概率估计");
  assert.match(detail.data.rows[3].validation, /候选参数，尚未用于正式评分/);
  detail.onHide();
  assert.equal(detail.data.rows, null);

  deferSummary = true;
  view.setHomeAbilityVisibility(true);
  assert.equal(typeof release, "function", "opening a dirty overview starts a refresh");
  deferSummary = false;
  storage.set("stepmark_mobile_access", "account-b");
  await view.readHomeAbilities();
  assert.equal(view.data.homeAbilityVisible, true);
  release({ abilities: [ability("thinking", { overallScore: 100 })] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.data.homeAbilityRows[0].scoreText, "0.0 / 100");
  assert.equal(view.data.homeAbilityRows.length, 4, "home ability selection is isolated by account");
});

test("WeChat shows the evolving speech draft, without sending or updating a switched account", (t) => {
  const manager = { start() {}, stop() {} };
  const previous = globalThis.requirePlugin;
  globalThis.requirePlugin = () => ({ getRecordRecognitionManager: () => manager });
  t.after(() => { if (previous) globalThis.requirePlugin = previous; else delete globalThis.requirePlugin; });
  const client = { ...page, data: { ...page.data, chatConsentUser: "owner", chatInput: "输入的草稿" },
    setData(update) { Object.assign(this.data, update); } };
  client.toggleDictation();
  manager.onRecognize({ result: "先说" });
  assert.equal(client.data.chatInput, "输入的草稿 先说");
  manager.onRecognize({ result: "先说，再接着讲" });
  assert.equal(client.data.chatInput, "输入的草稿 先说，再接着讲");
  assert.equal(client.data.voiceActive, true);
  client.resetAssistantSession();
  manager.onStop({ result: "晚到旧账户的转写" });
  assert.equal(client.data.chatInput, "");
  assert.equal(client.data.voiceActive, false);
});
test("mobile request methods are limited to methods supported by wx.request", () => {
  const literalMethods = [
    ...logic.matchAll(/this\.api\([^,]+,\s*"(GET|POST|PUT|DELETE|PATCH)"/g)
  ].map((x) => x[1]);
  assert.ok(literalMethods.length > 0);
  assert.ok(!literalMethods.includes("PATCH"));
  assert.match(logic, /chatBusy/);
  assert.match(logic, /chatConsent/);
});

test("practice confirmation recovers the frozen owner receipt without another POST", async () => {
  const originalWx = globalThis.wx;
  globalThis.wx = { getStorageSync: (key) => key === "stepmark_mobile_access" ? "controlled-token" : undefined };
  const proposal = { id: "750b92ba-4386-45c4-9962-cf1a88400348", proof: "controlled-proof", action: { op: "feedback" } };
  const reference = { id: "c99d5d0f-96cf-4158-b0b7-59e93fee59c3", revision: 2 };
  const requests = [];
  let evidenceRefreshes = 0;
  const client = {
    ...page,
    data: { ...structuredClone(page.data), authenticated: true, chatConsent: true, chatConsentUser: "owner",
      practiceProposal: proposal, practiceBusy: true },
    setData(update) { Object.assign(this.data, update); },
    noteAbilityEvidenceChange() { evidenceRefreshes++; },
    async api(path, method, body) {
      requests.push({ path, method, body });
      if (method === "POST") throw new Error("网络响应丢失");
      return { userId: "owner", receipt: { practice: { ...reference, workEvidenceChanged: true }, reply: "实践反馈已保存" } };
    }
  };
  try {
    await client.confirmPracticeProposal({ currentTarget: { dataset: { complete: "yes" } } });
    assert.equal(client.data.chatStatus, "网络响应丢失");
    assert.equal(requests[0].body.requestId, proposal.id);
    assert.equal(requests[0].body.complete, true);
    await client.confirmPracticeProposal({ currentTarget: { dataset: {} } });
    assert.deepEqual(requests.map(({ method }) => method), ["POST", "GET"]);
    assert.match(requests[1].path, new RegExp(proposal.id, "u"));
    assert.deepEqual(client.data.selectedPractice, reference);
    assert.equal(evidenceRefreshes, 1);
    assert.equal(client.data.practiceProposal, null);
    assert.equal(client.data.practiceBusy, true, "the independent training operation remains in progress");
  } finally {
    globalThis.wx = originalWx;
  }
});

test("goal view renders shared progress without inventing client-side percentages", () => {
  const goalLogic = readFileSync(resolve(pageDir, "goals.js"), "utf8");
  assert.match(wxml, /目标与计划/);
  assert.match(wxml, /goal-section/);
  assert.match(wxml, /goalDetailOpen/);
  assert.match(goalLogic, /derivedProgress/);
  assert.match(goalLogic, /changeGoalStatus/);
  assert.doesNotMatch(goalLogic, /Math\.random|quantityProgress|stageProgress/);
});

test("configured chat requires explicit consent and remembers preferences only for the same account", async () => {
  const key = "stepmark_mobile_access";
  const storage = new Map([[key, "mock-token"]]);
  const originalWx = globalThis.wx;
  const originalGetApp = globalThis.getApp;
  const requests = [];
  globalThis.wx = {
    getStorageSync(name) {
      return storage.get(name);
    },
    setStorageSync(name, value) {
      storage.set(name, value);
    }
  };
  globalThis.getApp = () => ({ globalData: { apiBase: "https://stepmark.xin" } });

  function openChat(userId, configured = true) {
    return {
      ...page,
      data: { ...structuredClone(page.data), authenticated: true, chatInput: "今天读完五页" },
      setData(update) {
        Object.assign(this.data, update);
      },
      async api(path, method, data) {
        assert.equal(path, "/api/v1/assistant");
        requests.push({ method, data });
        if (method === "GET") return { configured, userId };
        return { reply: "已收到。" };
      }
    };
  }

  try {
    const first = openChat("account-a");
    await first.loadChatAvailability();
    assert.equal(first.data.chatAvailability, "ready");
    assert.equal(first.data.chatConsent, false);
    await first.sendChat();
    assert.deepEqual(requests, [{ method: "GET", data: undefined }]);

    first.onChatConsent({ detail: { value: true } });
    first.onGrowthEvidenceConsent({ detail: { value: false } });
    assert.equal(first.data.encouragementEnabled, true);
    first.onEncouragementChange({ detail: { value: false } });
    first.onPersonalGrowthConsent({ detail: { value: true } });
    first.chooseCoachingStyle({ currentTarget: { dataset: { style: "questions" } } });
    first.prepareGrowthProfile();
    assert.equal(first.data.chatInput, "今天读完五页");
    assert.equal(requests.length, 1, "changing authorization must not send a draft");
    await first.sendChat();
    assert.equal(requests.at(-1).method, "POST");
    assert.equal(requests.at(-1).data.consentToAI, true);
    assert.equal(requests.at(-1).data.coachingStyle, "questions");
    assert.equal(requests.at(-1).data.encouragementEnabled, undefined);
    assert.deepEqual(requests.at(-1).data.history, []);
    assert.equal(requests.at(-1).data.includeGoalContext, true);
    first.data.chatInput = "现在做什么？";
    await first.sendChat();
    assert.deepEqual(
      requests.at(-1).data.history.map((turn) => Object.keys(turn).sort()),
      [
        ["role", "text"],
        ["role", "text"]
      ]
    );
    assert.equal(requests.at(-1).data.consentUserId, "account-a");
    assert.equal(requests.at(-1).data.recordGrowthEvidence, false);

    const reopened = openChat("account-a");
    await reopened.loadChatAvailability();
    assert.equal(reopened.data.chatConsent, true);
    assert.equal(reopened.data.recordGrowthEvidence, false);
    assert.equal(reopened.data.encouragementEnabled, false);
    assert.equal(reopened.data.coachingStyle, "questions");
    const differentAccount = openChat("account-b");
    await differentAccount.loadChatAvailability();
    assert.equal(differentAccount.data.chatConsent, false);
    assert.equal(differentAccount.data.recordGrowthEvidence, false);
    assert.equal(differentAccount.data.coachingStyle, "");
    assert.equal(differentAccount.data.encouragementEnabled, true);
    await differentAccount.sendChat();
    assert.equal(requests.at(-1).method, "GET");

    reopened.data.chatInput = "";
    reopened.prepareGrowthProfile();
    assert.equal(reopened.data.chatInput, "看看我的成长画像，结合当前目标、习惯和能力表现，建议今天最值得做的一小步。");
    assert.equal(reopened.data.chatFocus, true);
    reopened.pendingChat = { body: requests.filter(item => item.method === "POST").at(-1).data };
    reopened.data.chatStatus = "稍后查询回执";
    reopened.onEncouragementChange({ detail: { value: true } });
    assert.equal(reopened.data.chatStatus, "稍后查询回执");
    assert.ok(!reopened.pendingChat.receiptOnly, "a local presentation preference cannot withdraw a request");
    reopened.chooseCoachingStyle({ currentTarget: { dataset: { style: "" } } });
    assert.equal(reopened.data.coachingStyle, "");
    assert.equal(reopened.pendingChat.receiptOnly, true);

    const unconfigured = openChat("account-a", false);
    await unconfigured.loadChatAvailability();
    assert.equal(unconfigured.data.chatAvailability, "unconfigured");
    assert.equal(unconfigured.data.chatConsent, true);
    assert.equal(unconfigured.data.coachingStyle, "");
    await unconfigured.sendChat();
    assert.equal(requests.at(-1).method, "GET");
    unconfigured.onChatConsent({ detail: { value: false } });

    const revoked = openChat("account-a");
    await revoked.loadChatAvailability();
    assert.equal(revoked.data.chatConsent, false);
    assert.equal(revoked.data.recordGrowthEvidence, false);
    await revoked.sendChat();
    assert.equal(requests.filter(({ method }) => method === "POST").length, 2);
  } finally {
    globalThis.wx = originalWx;
    globalThis.getApp = originalGetApp;
  }
});

test("research consent is explicit, revocable, and never implied by chat consent", async () => {
  const originalWx = globalThis.wx;
  const originalGetApp = globalThis.getApp;
  const storage = new Map([["stepmark_mobile_access", "mock-token"]]);
  const requests = [];
  let granted = false;
  globalThis.wx = {
    getStorageSync(name) {
      return storage.get(name);
    },
    setStorageSync(name, value) {
      storage.set(name, value);
    }
  };
  globalThis.getApp = () => ({ globalData: { apiBase: "https://stepmark.xin" } });
  const chat = {
    ...page,
    data: { ...structuredClone(page.data), authenticated: true, chatInput: "分析我的学习习惯" },
    setData(update) {
      Object.assign(this.data, update);
    },
    async api(path, method, data) {
      requests.push({ path, method, data });
      if (path === "/api/v1/quant/model-ai-consent") {
        if (method === "PUT") granted = data.granted;
        return { granted, grantedAt: granted ? "2026-12-03T00:00:00.000Z" : null };
      }
      assert.equal(path, "/api/v1/assistant");
      if (method === "GET") return { configured: true, userId: "account-a" };
      return { reply: "已收到。" };
    }
  };

  try {
    await chat.loadChatAvailability();
    assert.equal(chat.data.researchConsent, false);
    chat.onChatConsent({ detail: { value: true } });
    await chat.sendChat();
    assert.notEqual(requests.at(-1).data.consentToResearch, true);

    await chat.onResearchConsent({ detail: { value: true } });
    assert.equal(granted, true);
    chat.data.chatInput = "只研究这个目标";
    await chat.sendChat();
    assert.equal(requests.at(-1).data.consentToResearch, true);
    assert.equal(requests.at(-1).data.researchGrantAt, "2026-12-03T00:00:00.000Z");

    await chat.onResearchConsent({ detail: { value: false } });
    assert.equal(granted, false);
    assert.equal(chat.data.researchConsent, false);
    chat.data.chatInput = "继续普通聊天";
    await chat.sendChat();
    assert.notEqual(requests.at(-1).data.consentToResearch, true);
  } finally {
    globalThis.wx = originalWx;
    globalThis.getApp = originalGetApp;
  }
});

test("research formatter shows native no_action without treating unavailable recommendations as advice", () => {
  const source = readFileSync(resolve(pageDir, "assistant.js"), "utf8");
  const formatter = source.match(/function researchResultText\(summary\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(formatter);
  const render = (decision) => runInNewContext(
    `${formatter}; researchResultText(${JSON.stringify({
      status: "OK",
      causalClaim: false,
      decision
    })})`
  );
  assert.equal(render({
    decision: "no_action",
    reasonCode: "goal_paused",
    selectedCandidateId: null,
    suggestion: null,
    available: false,
    availabilityReasons: ["goal_paused"]
  }), "建议：本次不采取行动 · 不作因果结论");
  assert.equal(render({ decision: "recommend", selectedCandidateId: "stale", available: false }), "");
});

test("goal discussion protects drafts, identifies the attached goal, and can be cancelled without losing edits", (t) => {
  const originalWx = globalThis.wx;
  globalThis.wx = { pageScrollTo() {}, setStorageSync() {} };
  t.after(() => { globalThis.wx = originalWx; });
  const client = {
    ...page, data: { ...structuredClone(page.data), chatConsentUser: "owner", chatInput: "这是尚未发出的原话" },
    setData(update) { Object.assign(this.data, update); }
  };
  const discuss = (id, title) => client.discussGoal({ currentTarget: { dataset: { id, title } } });
  discuss("a", "练琴");
  assert.equal(client.data.chatInput, "这是尚未发出的原话");
  assert.ok(!client.data.selectedGoalId);
  assert.match(client.data.goalStatus, /草稿/);
  client.onChatInput({ detail: { value: "" } });
  discuss("a", "练琴");
  assert.equal(client.data.selectedGoalId, "a");
  assert.equal(client.data.selectedGoalTitle, "练琴");
  assert.equal(client.data.chatConsent, false);
  assert.equal(client.data.recordGrowthEvidence, false);
  client.clearGoalSelection();
  assert.equal(client.data.chatInput, "");
  discuss("a", "练琴");
  client.onChatInput({ detail: { value: "今天练了半小时" } });
  discuss("b", "阅读");
  assert.equal(client.data.selectedGoalId, "a");
  client.data.chatPending = true;
  client.clearGoalSelection();
  assert.equal(client.data.selectedGoalId, "a");
  client.data.chatPending = false;
  client.clearGoalSelection();
  assert.equal(client.data.chatInput, "今天练了半小时");
  assert.equal(client.data.selectedGoalId, "");
  assert.equal(client.data.selectedGoalTitle, "");
  assert.match(wxml, /selectedGoalTitle/);
  assert.match(wxml, /bindtap="clearGoalSelection"/);
});

test("retries preserve the mini-program request and resolve a lost response by its original ID", async (t) => {
  const originalWx = globalThis.wx;
  let auth = "fixture-token";
  globalThis.wx = { getStorageSync: () => auth };
  t.after(() => { globalThis.wx = originalWx; });
  const posts = [];
  const reads = [];
  let committed = false;
  const user = {
    ...page,
    data: { ...structuredClone(page.data), authenticated: true, chatAvailability: "ready",
      chatConsentUser: "user-a", chatConsent: true, recordGrowthEvidence: true,
      chatInput: "我核对了两份报告", selectedGoalId: "goal-a", selectedGoalTitle: "报告核对" },
    setData(update) { Object.assign(this.data, update); },
    async api(path, method, payload) {
      if (method === "POST") {
        posts.push(structuredClone(payload));
        throw Object.assign(new Error("连接中断"), { code: "NETWORK_ERROR" });
      }
      reads.push(path);
      return committed
        ? { userId: "user-a", receiptState: "committed", receipt: { reply: "已处理", workEvidenceAdded: 0 } }
        : { userId: "user-a", receiptState: "not_found" };
    }
  };
  await user.sendChat();
  const original = posts[0];
  user.discussGoal({ currentTarget: { dataset: { id: "goal-b", title: "阅读" } } });
  user.clearGoalSelection();
  assert.equal(user.data.selectedGoalId, "goal-a");
  assert.equal(user.data.selectedGoalTitle, "报告核对");
  user.data.selectedGoalId = "goal-b";
  user.data.chatInput = "另一条消息";
  await user.sendChat();
  assert.deepEqual(posts, [original, original]);
  committed = true;
  await user.sendChat();
  assert.equal(posts.length, 2);
  assert.deepEqual(reads, Array(2).fill("/api/v1/assistant?requestId=" + original.requestId));
  assert.equal(user.data.chatMessages.at(-1).text, "已处理");
  assert.equal(user.data.selectedGoalId, "");
  assert.equal(user.data.selectedGoalTitle, "");

  user.data.chatInput = "我做了第二轮对照";
  await user.sendChat();
  assert.notEqual(posts.at(-1).requestId, original.requestId);
  auth = "fixture-other-token";
  user.data.chatConsentUser = "user-b";
  user.loadChatAvailability = async () => {};
  await user.sendChat();
  assert.equal(posts.length, 3);
  assert.equal(user.data.chatPending, false);
});

test("goal paging keeps the cursor on failure and fences late reads after refresh and account changes", async (t) => {
  const previousWx = globalThis.wx;
  let token = "a";
  globalThis.wx = { getStorageSync: () => token };
  t.after(() => { globalThis.wx = previousWx; });
  const source = Array.from({ length: 51 }, (_, i) => ({ id: `goal-${i}`, status: "ACTIVE", revision: 0 }));
  let failPage = true;
  let delayed = false;
  let release;
  let secondPageReads = 0;
  const view = {
    ...page,
    data: { ...structuredClone(page.data), authenticated: true },
    setData(update) { Object.assign(this.data, update); },
    async api(path, method) {
      if (method === "PUT") return { goal: source[0] };
      if (path.endsWith("offset=0")) return token === "a"
        ? { items: source.slice(0, 50), nextOffset: 50 }
        : { items: [{ id: "b-only", status: "ACTIVE" }], nextOffset: null };
      assert.match(path, /offset=50$/);
      secondPageReads++;
      if (failPage) throw new Error("page offline");
      if (delayed) return new Promise((resolve) => { release = resolve; });
      return { items: [source[49], source[50]], nextOffset: null };
    }
  };
  await view.loadGoals();
  assert.equal(view.data.goals.length, 50);
  await view.moreGoals();
  assert.equal(view.data.goalsNextOffset, 50);
  failPage = false;
  await Promise.all([view.moreGoals(), view.moreGoals()]);
  assert.equal(secondPageReads, 2);
  assert.equal(view.data.goals.length, 51);
  assert.equal(view.data.goalsNextOffset, null);
  await view.changeGoalStatus({ id: source[0].id, status: "PAUSED", revision: 0 });
  assert.equal(view.data.goalsNextOffset, 50);
  delayed = true;
  const previousPage = view.moreGoals();
  token = "b";
  await view.loadGoals();
  release({ items: [source[50]], nextOffset: null });
  await previousPage;
  assert.deepEqual(view.data.goals.map(({ id }) => id), ["b-only"]);
});

test("research receipt polling stops at a terminal job status", async () => {
  const originalWx = globalThis.wx;
  const originalGetApp = globalThis.getApp;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const requests = [];
  const queued = {
    kind: "request_research",
    status: "queued",
    capabilityRef: "stepmark.research.habit-dual-v1.dual",
    targetRef: "habit-1",
    jobId: "job-1",
    jobRevision: 1
  };
  globalThis.wx = {
    getStorageSync() {
      return "mock-token";
    },
    setStorageSync() {}
  };
  globalThis.getApp = () => ({ globalData: { apiBase: "https://stepmark.xin" } });
  globalThis.setTimeout = (callback) => {
    callback();
    return 1;
  };
  globalThis.clearTimeout = () => {};
  const chat = {
    ...page,
    data: {
      ...structuredClone(page.data),
      authenticated: true,
      chatInput: "研究这个习惯",
      chatAvailability: "ready",
      chatConsent: true,
      researchConsent: true,
      chatConsentUser: "account-a"
    },
    researchGrantAt: "2026-12-07T00:00:00.000Z",
    setData(update) {
      Object.assign(this.data, update);
    },
    async api(path, method, data) {
      requests.push({ path, method, data });
      if (method === "POST") {
        return { reply: "已排队。", decision: { decisionId: "decision-1", outcomes: [queued] } };
      }
      const sent = requests.find(({ method }) => method === "POST");
      assert.notEqual(sent.data.requestId, "decision-1");
      assert.equal(path, `/api/v1/assistant?requestId=${sent.data.requestId}`);
      return {
        userId: "account-a",
        decision: {
          decisionId: "decision-1",
          outcomes: [{
            ...queued,
            jobStatus: "DONE",
            resultSummary: {
              status: "OK",
              forecastAvailable: false,
              transfer: "not_applicable",
              causalClaim: false,
              decision: { decision: "recommend", selectedCandidateId: "task_decomposition", available: true },
              outcomeScore: { feedbackCount: 2, refusals: 1, meanProgress: 0.5, meanBurden: 0.25 }
            }
          }]
        }
      };
    }
  };

  try {
    await chat.sendChat();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(chat.data.researchDecision.outcomes[0].jobStatus, "DONE");
    assert.equal(
      chat.data.researchDecision.outcomes[0].resultText,
      "建议：task_decomposition · 反馈 2 条，拒绝 1 次 · 平均进展 0.500 · 平均负担 0.250 · 不作因果结论"
    );
    assert.equal(chat.finishResearchWait, null);
    assert.equal(chat.researchPollTask, null);
    assert.equal(requests.filter(({ method }) => method === "GET").length, 1);
  } finally {
    globalThis.wx = originalWx;
    globalThis.getApp = originalGetApp;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
