import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("record times distinguish server creation from day or period occurrences", async () => {
  const { timestampLabel, eventOccurrenceLabel, reflectionOccurrenceLabel } = await import(new URL("ui/record-time.js", root));
  const event = { opportunityKey: "session:2026-12-08:morning", occurredAt: "2026-12-09T08:12:34Z", createdAt: "2026-12-09T08:12:34Z" };
  assert.equal(eventOccurrenceLabel(event), "发生于 2026-12-08 上午");
  assert.match(timestampLabel(event.createdAt), /^记录于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:34（本地时间）$/u);
  assert.equal(eventOccurrenceLabel({ opportunityKey: "daily:2026-12-08", occurredAt: event.occurredAt }), "发生于 2026-12-08");
  assert.equal(eventOccurrenceLabel({ opportunityKey: "session:2026-12-08:morning:二" }), "发生于 2026-12-08 上午 第二次");
  assert.equal(eventOccurrenceLabel({ occurredAt: event.occurredAt }), "发生时间未明确");
  assert.equal(reflectionOccurrenceLabel({ event, timePrecision: "unknown", createdAt: event.createdAt }), "发生于 2026-12-08 上午");
  assert.equal(reflectionOccurrenceLabel({ timePrecision: "day", observedAt: event.occurredAt, observedLocalDate: "2026-12-08" }), "发生于 2026-12-08");
  assert.equal(reflectionOccurrenceLabel({ timePrecision: "day", observedAt: event.occurredAt, createdAt: event.createdAt }), "发生时间未明确");
  assert.match(reflectionOccurrenceLabel({ timePrecision: "exact", observedAt: event.occurredAt }), /^发生于 .* \d{2}:\d{2}:34（本地时间）$/u);
  assert.equal(reflectionOccurrenceLabel({ timePrecision: "unknown", createdAt: event.createdAt }), "发生时间未明确");
  assert.equal(timestampLabel(null), "记录时间未提供");
});

test("habit records preserve progress on a legacy-token error and keep timestamp lists bounded", async () => {
  const times = await import(new URL("ui/record-time.js", root));
  class Element {
    children = []; dataset = {}; events = {}; open = false; textContent = "";
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, action) { this.events[name] = action; }
    setAttribute() {}
  }
  const textElement = (_tag, text) => Object.assign(new Element(), { textContent: text });
  const source = read("ui/account.js");
  const render = source.match(/function habitRecordDetails\(records\) \{[\s\S]*?\n\}/u)?.[0];
  const details = source.match(/function habitDetails\(invoke, habitId, expanded\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(render && details);
  const context = { ...times, document: { createElement: () => new Element() }, textElement, habitStages: {},
    localHabitClock: () => ({ timeZone: "Asia/Shanghai", timezoneOffsetMinutes: 480 }),
    invoke: async command => {
      if (command === "get_habit_progress") return { completedRepetitions: 3, eligibleOpportunities: 4 };
      if (command === "get_habit_training") return null;
      throw new Error("当前凭据只可读取习惯。请在连接设置中重新授权桌面工作台。");
    }
  };
  const node = runInNewContext(`${render}; ${details}; habitDetails(invoke, "habit", false)`, context);
  node.open = true;
  await node.events.toggle();
  const text = node => [node.textContent, ...node.children.map(text)].join("\n");
  assert.match(text(node), /累计完成 3 \/ 4 次/u);
  assert.match(text(node), /重新授权桌面工作台/u);
  assert.doesNotMatch(text(node), /暂无执行或感受记录/u);
  context.records = { events: Array.from({ length: 30 }, () => ({ opportunityKey: "daily:2026-12-08", eligible: true, completed: true, createdAt: "2026-12-09T08:12:34Z" })),
    reflections: Array.from({ length: 12 }, () => ({ note: "感受原文", timePrecision: "unknown", createdAt: "2026-12-09T08:12:34Z" })) };
  const list = runInNewContext(`${render}; habitRecordDetails(records)`, context);
  assert.equal((text(list).match(/记录于 /gu) ?? []).length, 19);
  assert.equal((text(list).match(/发生于 2026-12-08/gu) ?? []).length, 14);
  assert.equal((text(list).match(/发生时间未明确/gu) ?? []).length, 5);
});

test("habit filters preserve open cards, reveal a receipt target and reset with the account", async () => {
  const nodes = new Map();
  const node = (textContent = "") => ({
    textContent, value: "", hidden: false, events: {}, children: [], dataset: {},
    setAttribute(name, value) { this[name] = String(value); },
    addEventListener(name, handler) { this.events[name] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    focus() {}
  });
  const el = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const source = read("ui/account.js");
  const setup = source.slice(source.indexOf("export function initializeAccountPanel")).replace("export ", "");
  const shown = [];
  let owner = "first";
  const habits = [{ id: "h1", title: "写作", growth: { minimumAction: "记录 1 段", trigger: "晚饭后", needsFeedback: true } }];
  const invoke = async command => ({
    get_status: { signedIn: true }, get_me: { user: { id: owner } }, get_habits: { habits }
  })[command];
  const panel = runInNewContext(setup + "\ninitializeAccountPanel(invoke)", {
    invoke, el, document: { createElement: () => node() }, localHabitClock: () => ({}),
    textElement: (_, text) => node(text), status() {}, habitDetails: (_, id) => ({ showRecords: () => shown.push(id) })
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  assert.equal(el("habit-filters").hidden, true);
  habits.push({ id: "h2", title: "练习", action: "练习 Code", cue: "午饭后" });
  panel.invalidateHabits();
  await tick();
  assert.equal(el("habit-filters").hidden, false);
  const [first, second] = el("habit-list").children;
  const details = first.children.at(-1);
  details.open = true;
  const search = value => {
    el("habit-search").value = value;
    el("habit-search").events.input();
    return [first.hidden, second.hidden];
  };
  assert.deepEqual(search("记录 1"), [false, true]);
  assert.deepEqual(search("晚饭"), [false, true]);
  assert.deepEqual(search(" code "), [true, false]);
  el("habit-needs-feedback").events.click();
  assert.equal(second.hidden, true);
  assert.deepEqual(search(""), [false, true]);
  assert.equal(first.children.at(-1), details);
  assert.equal(details.open, true);
  await panel.showHabitRecord({ habitId: "h2", eventId: "event" });
  assert.deepEqual(shown, ["h2"]);
  assert.equal(second.hidden, false);
  search("午饭");
  el("habit-needs-feedback").events.click();
  owner = "second";
  el("refresh").events.click();
  await tick();
  assert.equal(el("habit-search").value, "");
  assert.equal(el("habit-needs-feedback")["aria-pressed"], "false");
  assert.ok(el("habit-list").children.every(card => !card.hidden));
});

test("a delayed desktop history read cannot replace a conversation started while it waited", async () => {
  const source = read("ui/app.js");
  const restore = source.match(/async function restoreHistory\(earlier = false\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(restore);
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const current = { question: "new turn", result: { requestId: "new" } };
  const button = { disabled: false };
  const context = {
    provider: { userId: "owner" }, accountGeneration: 1, conversationVersion: 0,
    workBusy: false, conversation: [current], pendingAnalysis: new Set(),
    invoke: async () => ready, el: () => button,
    historyLoadedFor: null, historyCursor: null, status() {}
  };
  const pending = runInNewContext(`${restore}; restoreHistory()`, context);
  context.conversationVersion += 1;
  release({ messages: [{ role: "user", id: "old:user", text: "old" }, { role: "assistant", id: "old:assistant", text: "answer" }] });
  await pending;
  assert.equal(context.conversation.length, 1);
  assert.equal(context.conversation[0], current);
  assert.equal(button.disabled, false);
});
test("restoring a habit receipt shows one save with a link and preserves other notices", async () => {
  const source = read("ui/app.js");
  const rows = [];
  const extract = name => source.match(new RegExp("(?:async )?function " + name + "\\([^]*?\\n\\}", "u"))?.[0] ?? "";
  const change = { kind: "opportunity_recorded", habitId: "habit", habitTitle: "练习" };
  const history = { messages: [{ role: "user", text: "练习做了" },
    { id: "abc:assistant", role: "assistant", text: "好", receipt: { change, encouragement: "highFive" } },
    { id: "xyz:receipt", role: "assistant", kind: "status", text: "已保存练习的记录。\n目标已更新。" }] };
  const context = {
    provider: { userId: "owner" }, accountGeneration: 1, conversationVersion: 0, workBusy: false,
    conversation: [], pendingAnalysis: new Set(), historyLoadedFor: null, historyCursor: null, window: {},
    invoke: async () => history, el: () => ({}), addTurn: () => ({ append: row => rows.push(row), querySelector: () => null }),
    document: { createElement: tag => ({ tag, text:"" }) },
    textElement: (tag, text) => ({ tag, text, addEventListener() {}, append(link) { this.link = link; } }),
    presentPractice() {}, presentGoalPlan() {}, syncWorkspace() {}, status() { assert.fail("restore failed"); }
  };
  await runInNewContext(["restoreHistory", "presentHabitReceipt", "presentAnalysisNotice", "presentEncouragement"]
    .map(extract).join("\n") + "\nrestoreHistory()", context);
  assert.equal(rows.filter(row => row.text.startsWith("已保存")).length, 1);
  assert.equal(rows[0].link.text, "查看记录");
  assert.ok(rows.some(row => row.text === "目标已更新。"));
  assert.deepEqual(rows.filter(row => row.tag === "img").map(row => row.src), ["./stickers/highFive.webp"]);
});

test("desktop style needs growth permission and a retry cannot reuse a withdrawn preference", async () => {
  const { freezeAssistantRequest, canRetryAssistantRequest } = await import(new URL("ui/assistant-state.js", root));
  const prefs = { userId:"owner", ai:true, coachingStyle:"steps", personalGrowth:false };
  assert.equal(freezeAssistantRequest("聊天", [], prefs).coachingStyle, undefined);
  prefs.personalGrowth = true;
  const prior = { question:"完成了", result:{ analysis:"欢迎回来", encouragement:"trophy" } };
  const request = freezeAssistantRequest("继续", [prior], prefs);
  assert.equal(request.coachingStyle, "steps");
  assert.equal(request.history[0].result.encouragement, undefined);
  const receipt = { receiptState:"not_found" };
  assert.ok(canRetryAssistantRequest(request, receipt, prefs));
  assert.ok(!canRetryAssistantRequest(request, receipt, { ...prefs, coachingStyle:"" }));
  assert.ok(!canRetryAssistantRequest(request, receipt, { ...prefs, personalGrowth:false }));
});

test("late analysis attaches one bundled sticker to its own turn and rejects arbitrary paths", async () => {
  const source = read("ui/app.js");
  const extract = name => source.match(new RegExp("(?:async )?function " + name + "\\([^]*?\\n\\}", "u"))?.[0] ?? "";
  const images = [];
  const makeTurn = id => ({ dataset: {requestId:id}, isConnected:true, append: img => images.push([id,img.src]),
    querySelector: () => images.some(row => row[0] === id) });
  const children = [makeTurn("old"),makeTurn("latest")];
  const context = {
    activeAnalysis:new Set(),pendingAnalysis:new Set(),accountGeneration:1,researchConsent:false,
    provider:{userId:"owner"},el:()=>({children,checked:false}),waitForResearchPoll:async()=>{},
    document:{createElement:()=>({}),dispatchEvent(){}},CustomEvent:class {},
    saveWorkspaceDraft(){},presentHabitReceipt(){},presentGrowthReceipt(){},
    async invoke(){return {workResult:{conversationRequestId:"old",encouragement:"trophy"}};}
  };
  await runInNewContext(["presentEncouragement","watchGrowthAnalysis"].map(extract).join("\n") + `
    (async()=>{
      await watchGrowthAnalysis("analysis-1");
      await watchGrowthAnalysis("analysis-1");
      presentEncouragement(el().children[1], "../outside");
      presentEncouragement(el().children[1], "constructor");
    })()`, context);
  assert.deepEqual(images, [["old","./stickers/trophy.webp"]]);
});

test("desktop uses bundled local assets with no remote scripts or network-capable webview", () => {
  const config = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.equal(config.build.frontendDist, "../ui");
  assert.equal(config.app.security.csp.includes("connect-src 'none'"), true);
  assert.equal(config.bundle.targets.includes("nsis"), true);
  const html = read("ui/index.html");
  assert.match(html, /<script type="module" src="\.\/app\.js"/);
  assert.match(html, /href="\.\/style\.css"/);
  assert.doesNotMatch(html, /https?:\/\/|<iframe|<webview/i);
  const js = readdirSync(new URL("ui/", root))
    .filter((name) => name.endsWith(".js"))
    .map((name) => read(`ui/${name}`))
    .join("\n");
  for (const banned of [
    /localStorage/,
    /sessionStorage/,
    /document\.cookie/,
    /innerHTML/,
    /\bfetch\s*\(/,
    /\beval\s*\(/,
    /Authorization\s*:/
  ]) {
    assert.doesNotMatch(js, banned);
  }
  const capability = JSON.parse(read("src-tauri/capabilities/default.json"));
  assert.deepEqual(capability.permissions, ["core:default"]);
});
test("native commands do not expose a session token to the webview", () => {
  const rust = read("src-tauri/src/lib.rs");
  assert.match(rust, /fn credential\(/);
  assert.match(rust, /set_password\(/);
  assert.match(rust, /fn get_habits\(/);
  assert.match(rust, /fn sign_out\(/);
  assert.match(rust, /async fn get_ability_summary\(\)/);
  assert.match(rust, /"\/api\/v1\/measurement-evidence\?view=summary"/);
  assert.match(rust, /\{origin\}\/\{name\}\/\{user_id\}/);
  assert.match(rust, /save_home_ability_preference\(user_id, "home-ability-visible"/);
  assert.match(rust, /save_home_ability_preference\(user_id, "home-ability-selection"/);
  assert.match(rust, /\{\}\/dashboard#assessment-records/);
  assert.doesNotMatch(rust, /tauri_plugin_shell|tauri_plugin_http|window\.eval/);
});

test("home treats zero as scored and identifies the displayed dimension of partial coverage", async () => {
  const { describeAbilityScore } = await import(new URL("ui/ability-summary.js", root));
  assert.equal(describeAbilityScore({ level: 4 }).scoreText, "未评估");
  assert.equal(describeAbilityScore({ scale: "0_100", overallScore: 0 }).scoreText, "0.0 / 100");
  const display = describeAbilityScore({
    scale: "0_100", overallScore: null, stale: true, updating: true,
    displayedTrack: { label: "准确性", score: 72.438 }, coverage: { observed: 1, required: 5 }
  });
  assert.equal(display.scoreText, "72.4 / 100");
  assert.equal(display.trackLabel, "准确性");
  assert.equal(display.statusText, "正在更新证据 · 需要近期材料 · 已覆盖 1/5 项");
});

test("research formatter shows native no_action without treating unavailable recommendations as advice", () => {
  const source = read("ui/app.js");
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

test("recovered native analysis accepts top-level research only for the current owner and grant", async () => {
  const source = read("ui/app.js");
  const watch = source.match(/async function watchGrowthAnalysis\(requestId, turn\) \{[\s\S]*?\n\}/u)?.[0];
  const research = source.match(/async function watchResearchDecision\(requestId, decision\) \{[\s\S]*?\n\}/u)?.[0];
  assert.ok(watch && research);
  const execute = async changedGrant => {
    const presented = [];
    const persisted = [];
    const queued = {decisionId:"decision-a",outcomes:[{status:"queued",jobStatus:"PENDING"}]};
    const done = {decisionId:"decision-a",outcomes:[{status:"completed",jobStatus:"DONE"}]};
    const context = { activeAnalysis:new Set(),pendingAnalysis:new Set(),accountGeneration:1,researchGeneration:0,
      researchConsent:true,researchReceipt:null,provider:{userId:"owner-a",researchGranted:true,researchGrantAt:"grant-a"},
      el:() => ({checked:true}),waitForResearchPoll:async()=>{},status(){},
      document:{dispatchEvent(){}},CustomEvent:class {},
      saveWorkspaceDraft() { if(context.researchReceipt) persisted.push({...context.researchReceipt}); },
      presentResearchDecision:value=>presented.push(value),
      hasActiveResearch:value=>value.outcomes.some(item=>item.jobStatus==="PENDING"),
      stopResearchPolling(){context.researchGeneration+=1;},
      async invoke() {
        if (changedGrant) context.provider.researchGrantAt="grant-b";
        return presented.length ? {userId:"owner-a",decision:done}
          : {userId:"owner-a",workResult:{},decision:queued};
      }
    };
    await runInNewContext(`${research}\n${watch}\nwatchGrowthAnalysis("analysis-a")`,context);
    await new Promise(resolve=>setImmediate(resolve));
    return {presented,persisted};
  };
  const accepted = await execute(false);
  assert.equal(accepted.presented.at(-1).outcomes[0].jobStatus,"DONE");
  assert.deepEqual(accepted.persisted.at(-1),{requestId:"analysis-a",grantAt:"grant-a"});
  assert.equal((await execute(true)).presented.length,0);
});

test("workbench starters guide the user's own task and preserve drafts and follow-up context", async (t) => {
  class Element {
    constructor() {
      this.children = [];
      this.dataset = {};
      this.events = {};
      this.value = "";
      this.textContent = "";
      this.classList = { toggle() {} };
    }
    set textContent(value) { this._text = value; this.children = []; }
    get textContent() { return this._text + this.children.map(child=>child.textContent ?? "").join(""); }
    addEventListener(name, handler) {
      this.events[name] = handler;
    }
    setAttribute(name, value) { this[name] = String(value); }
    removeAttribute(name) { delete this[name]; }
    focus() {}
    scrollIntoView() {}
    append(...children) {
      for (const child of children) child.parentNode = this;
      this.children.push(...children);
    }
    prepend(...children) {
      this.children.unshift(...children);
    }
    replaceChildren(...children) {
      this._text = "";
      for (const child of children) child.parentNode = this;
      this.children = children;
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child=>child !== this);
    }
    querySelector(selector) {
      for (const child of this.children) {
        if (selector.startsWith(".") && child.className?.split(" ").includes(selector.slice(1))) return child;
        const nested = child.querySelector?.(selector); if (nested) return nested;
      }
      return null;
    }
  }
  const html = read("ui/index.html");
  const nodes = new Map(
    [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => [match[1], new Element()])
  );
  const starters = [...html.matchAll(/\sdata-starter="([^"]+)"/g)].map(([, prompt]) => {
    const button = new Element();
    button.dataset.starter = prompt;
    return button;
  });
  const views = [...html.matchAll(/\sdata-view="([^"]+)"/g)].map(([, view]) => {
    const button = new Element();
    button.dataset.view = view;
    nodes.get(`view-${view}`).hidden = view !== "workspace";
    return button;
  });
  assert.equal(starters.length, 3);
  assert.doesNotMatch(html, /data-example|view-retest|等价无穷小|交换机管理口/);
  const calls = [];
  const result = {
    analysis: "One conditional finding",
    deliverable: "A reusable draft",
    nextStep: "Check the next observation",
    requestId: "11111111-1111-4111-8111-111111111111",
    decision: {
      decisionId: "decision-1",
      outcomes: [{ kind: "research", status: "queued", jobStatus: "PENDING", capabilityRef: "learning-dual-v1/learning", targetRef: "task-1" }]
    }
  };
  let shouldFail = true;
  let streamListener;
  let holdStream = false;
  let cancelStream;
  let speechChannel;
  let finishSpeech;
  let recoveredWork = null;
  let copied;
  let habitChange = null;
  let habitReads = 0;
  // Morning NO_CUE plus evening DONE are two source rows, but one completion.
  const habits = [{ id: "habit-1", title: "练习", _count: { events: 2 }, growth: {
    execution: { completed: 1, eligible: 1 }, naturalInitiation: { evidenceDays: 0, directRatingDays: 0, inferredDays: 0 },
    freshness: { status: "unknown" }
  } }];
  const consentWrites = [];
  const localWrites = [];
  const userId = "9f329603-d0b9-46b1-9a7f-d005e25db8a8";
  let assistantUser = userId;
  const goal = { id: "9f329603-d0b9-46b1-9a7f-d005e25db8a9", title: "独立分析", status: "ACTIVE" };
  const links = [];
  const grantedAt = "2026-12-03T00:00:00.000Z";
  const invoke = async (command, args) => {
    if (command === "load_assistant_local_state") return args.userId === userId
      ? { coachingStyle: "questions" } : { draft: "乙自己的草稿" };
    if (command === "save_assistant_local_state") { localWrites.push(structuredClone(args)); return; }
    if (command === "set_personal_growth_preference") return;
    if (command === "start_dictation") {
      speechChannel = args.events;
      speechChannel.onmessage({ kind: "ready" });
      return new Promise((resolve) => { finishSpeech = resolve; });
    }
    if (command === "stop_dictation") {
      if (!args.discard) speechChannel.onmessage({ kind: "final", text: "边说边转写。" });
      finishSpeech();
      return;
    }
    if (command === "assistant_status") return { configured: true, signedIn: true, researchGranted: false, userId: assistantUser };
    if (command === "get_status") return { signedIn: true, apiOrigin: "https://stepmark.xin" };
    if (command === "get_me") return { user: { email: "owner@example.test", id: userId }, desktopWorkspace: true };
    if (command === "get_goals") return { items: [goal], nextOffset: null };
    if (command === "open_goal_workspace") { links.push(args); return; }
    if (command === "get_ability_summary") return { abilities: [] };
    if (command === "get_habits") {
      habitReads++;
      return { habits: structuredClone(habits) };
    }
    if (command === "get_habit_progress") {
      const count = habits.find(({ id }) => id === args.habitId).growth?.execution.completed ?? 0;
      return { completedRepetitions: count, eligibleOpportunities: count, evidenceCount: 0 };
    }
    if (command === "get_habit_training") return {};
    if (command === "get_habit_records") return { events: [], reflections: [] };
    if (command === "set_research_consent") {
      consentWrites.push(args.granted);
      assert.equal(args.consentUserId, userId);
      return { granted: args.granted, grantedAt: args.granted ? grantedAt : null };
    }
    if (command === "get_assistant_receipt") {
      return {
        userId, receiptState: recoveredWork ? "committed" : "not_found", workResult: recoveredWork,
        decision: {
          decisionId: "decision-1",
          outcomes: [{
            kind: "research",
            status: "completed",
            jobStatus: "DONE",
            capabilityRef: "intervention-rule-v1/intervention",
            targetRef: "habit-1",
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
    if (command === "work_on_problem") {
      calls.push(structuredClone(args));
      if (holdStream) return new Promise((resolve,reject) => {cancelStream=()=>reject({code:"ASSISTANT_REQUEST_CANCELLED",message:"已停止生成。"});});
      if (shouldFail) throw "StepMark assistant connection failed";
      if (habitChange) {
        habitChange();
        habitChange = null;
        return { ...result, habitChanged: true };
      }
      return result;
    }
    if (command === "stop_assistant_generation") {cancelStream();return;}
    throw Error("Unexpected command: " + command);
  };
  const listeners = {};
  const document = {
    addEventListener(name, handler) { (listeners[name] ??= []).push(handler); },
    getElementById: (id) => nodes.get(id),
    querySelectorAll: (selector) => ({ "[data-starter]": starters, "[data-view]": views }[selector] ?? []),
    createElement: () => new Element(),
    createDocumentFragment: () => new Element(),
    createTextNode: text => {const node=new Element();node.textContent=text;return node;}
  };
  const navigator = {
    clipboard: {
      writeText: async (value) => {
        copied = value;
      }
    }
  };
  const globals = { document, navigator, window: { __TAURI__: { core: { invoke, Channel: class {} },
    event:{listen:async (name,listener)=>{streamListener=listener;return ()=>{streamListener=null;};}}
  } } };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  await import(new URL("ui/app.js", root));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.get("consent-required").hidden, false);
  nodes.get("ai-consent").checked = true;
  nodes.get("ai-consent").events.change();
  assert.equal(nodes.get("consent-required").hidden, true);
  assert.match(nodes.get("consent-summary").textContent, /AI 已授权.+成长证据：关.+长期摘要：关.+研究：关/);
  nodes.get("research-consent").checked = true;
  await nodes.get("research-consent").events.change();
  const input = nodes.get("question");
  const submit = () => nodes.get("composer").events.submit({ preventDefault() {} });
  const stickerToggle = nodes.get("encouragement-enabled");
  assert.equal(stickerToggle.checked, true);
  stickerToggle.checked = false;
  stickerToggle.events.change();
  assert.equal(localWrites.at(-1).userId, userId);
  assert.equal(localWrites.at(-1).state.encouragementDisabled, true);
  assert.equal(nodes.get("conversation").dataset.encouragement, "off");
  assert.equal(nodes.get("coaching-style").value, "questions");
  assert.equal(nodes.get("profile-guidance").hidden, true);
  const personalGrowth = nodes.get("personal-growth-consent");
  personalGrowth.checked = true;
  personalGrowth.events.change();
  assert.equal(nodes.get("profile-guidance").hidden, false);
  nodes.get("coaching-style").value = "steps";
  nodes.get("coaching-style").events.change();
  assert.equal(localWrites.at(-1).state.coachingStyle, "steps");
  input.value = "我的草稿";
  nodes.get("ask-growth-profile").events.click();
  assert.equal(input.value, "我的草稿");
  input.value = "";
  nodes.get("ask-growth-profile").events.click();
  assert.match(input.value, /看看我的成长画像/);
  assert.equal(calls.length, 0);
  personalGrowth.checked = false;
  personalGrowth.events.change();
  stickerToggle.checked = true;
  stickerToggle.events.change();
  let presses = 0, submissions = 0, reducedMotion = false;
  globals.window.matchMedia = query => ({ matches: query === "(prefers-reduced-motion: no-preference)" && !reducedMotion });
  nodes.get("send").animate = () => { presses++; };
  nodes.get("composer").requestSubmit = () => { submissions++; };
  const enter = options => input.events.keydown({ key: "Enter", preventDefault() {}, ...options });
  input.events.compositionstart();
  enter();
  input.events.compositionend();
  enter({ isComposing: true });
  enter({ keyCode: 229 });
  enter({ repeat: true });
  enter({ shiftKey: true });
  assert.deepEqual([submissions, presses], [0, 0]);
  enter();
  assert.deepEqual([submissions, presses], [1, 1]);
  reducedMotion = true;
  enter();
  assert.deepEqual([submissions, presses], [2, 1], "less motion leaves Enter active");
  input.maxLength = 600;
  input.value = "键入的草稿";
  nodes.get("dictation").events.click();
  speechChannel.onmessage({ kind: "interim", text: "边说" });
  assert.equal(input.value, "键入的草稿 边说");
  await submit();
  assert.equal(calls.length, 0, "speech segments do not send chat");
  nodes.get("dictation").events.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(input.value, "键入的草稿 边说边转写。");
  assert.equal(input.readOnly, false);
  let prevented = false;
  input.events.compositionstart();
  input.events.beforeinput({ inputType: "insertLineBreak", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  input.events.compositionend();
  input.events.beforeinput({ inputType: "insertLineBreak", preventDefault() { assert.fail("normal newlines must work"); } });
  input.value = "";
  starters[0].events.click();
  assert.equal(input.value, "");
  assert.equal(input.placeholder, starters[0].dataset.starter);
  await submit();
  assert.equal(calls.length, 0);
  input.value = "Investigate why the result changed";
  starters[2].events.click();
  assert.equal(input.placeholder, starters[2].dataset.starter);
  assert.equal(input.value, "Investigate why the result changed");
  await submit();
  assert.equal(calls[0].request.recordGrowthEvidence, false);
  assert.equal(calls[0].request.coachingStyle, undefined);
  assert.equal(input.value, "Investigate why the result changed");
  assert.equal(nodes.get("work-status").dataset.error, "true");
  shouldFail = false;
  await submit();
  assert.deepEqual(calls[0].request, calls[1].request, "retry keeps the date, permissions and original request");
  assert.equal(input.value, "");
  assert.equal(nodes.get("welcome").hidden, true);
  const turn = nodes.get("conversation").children[0];
  const output = turn.children[1].children[2];
  assert.equal(output.children[1].textContent, result.deliverable);
  output.children[0].children[1].events.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(copied, result.deliverable);
  input.value = "I tested it and got new evidence";
  nodes.get("record-growth-evidence").checked = true;
  await submit();
  assert.deepEqual(calls.at(-1).request.history, [
    { question: "Investigate why the result changed", result: { analysis: result.analysis, deliverable: "", nextStep: "",
      requestId: calls[0].request.requestId } }
  ]);
  assert.equal(calls.at(-1).request.consentToResearch, true);
  assert.equal(calls.at(-1).request.researchGrantAt, grantedAt);
  assert.equal(calls.at(-1).request.recordGrowthEvidence, true);
  assert.match(calls.at(-1).request.localDate, /^\d{4}-\d{2}-\d{2}$/);
  await new Promise((resolve) => setImmediate(resolve));
  const receiptText = nodes.get("research-receipt").textContent;
  assert.match(receiptText, /建议：task_decomposition/);
  assert.match(receiptText, /反馈 2 条，拒绝 1 次/);
  assert.match(receiptText, /不作因果结论/);
  assert.doesNotMatch(receiptText, /\[object Object\]/);
  nodes.get("research-consent").checked = false;
  await nodes.get("research-consent").events.change();
  assert.deepEqual(consentWrites, [true, false]);
  input.value = "I kept independent growth evidence";
  shouldFail = true;
  await submit();
  assert.equal(calls.at(-1).request.consentToResearch, false);
  assert.equal(calls.at(-1).request.recordGrowthEvidence, true);
  const writes = calls.length;
  recoveredWork = { ...result, decision: null, workEvidenceAdded: 0, encouragement:"starEyes" };
  await submit();
  assert.equal(calls.length, writes, "recovering a saved receipt never posts another attempt");
  assert.equal(nodes.get("conversation").children.at(-1).querySelector(".encouragement-sticker").src, "./stickers/starEyes.webp");
  assert.equal(nodes.get("conversation").children.at(-1).children[1].children[1].textContent, result.analysis);

  const goTo = (view) => views.find((button) => button.dataset.view === view).events.click();
  const firstCard = () => nodes.get("habit-list").children[0];
  const signals = (card = firstCard()) => card.children.find(child => child.className === "habit-signals").children;
  const firstDetails = () => firstCard().children.at(-1);
  goTo("habits");
  assert.equal(signals()[0].textContent, "完成 1 次 / 1 次已记录机会");
  assert.match(signals()[1].textContent, /自然启动未评估.*新鲜度未知/);
  firstDetails().open = true;
  await firstDetails().events.toggle();
  assert.match(firstDetails().children.at(-1).children[1].textContent, /累计完成 1 \/ 1 次/);
  const initialHabitReads = habitReads;
  input.value = "已有草稿不应消失";
  firstCard().children.at(-2).events.click();
  assert.equal(nodes.get("view-workspace").hidden, false);
  assert.equal(input.value, "已有草稿不应消失");
  assert.equal(nodes.get("habit-feedback-label").textContent, "正在反馈：练习");
  nodes.get("cancel-habit-feedback").events.click();
  assert.equal(nodes.get("habit-feedback-context").hidden, true);
  assert.equal(input.value, "已有草稿不应消失");


  goTo("workspace");
  shouldFail = false;
  habitChange = () => { habits[0]._count.events += 1; habits[0].growth.execution.completed += 1; habits[0].growth.execution.eligible += 1; };
  nodes.get("record-growth-evidence").checked = false;
  firstCard().children.at(-2).events.click();
  input.value = "执行了一次练习";
  await submit();
  assert.equal(calls.at(-1).request.question, "关于习惯「练习」的近况：\n执行了一次练习");
  assert.equal(calls.at(-1).request.recordGrowthEvidence, false);
  assert.doesNotMatch(nodes.get("conversation").children.at(-1).textContent, /已保存习惯记录/, "a bare progress marker is not a confirmed save");
  assert.equal(habitReads, initialHabitReads, "hidden habits wait until the view opens");
  goTo("habits");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(habitReads, initialHabitReads + 1);
  assert.equal(signals()[0].textContent, "完成 2 次 / 2 次已记录机会");
  assert.equal(firstDetails().open, true);
  assert.match(firstDetails().children.at(-1).children[1].textContent, /累计完成 2 \/ 2 次/);

  goTo("workspace");
  habitChange = () => habits.push({ id: "habit-2", title: "晨间阅读", _count: { events: 0 } });
  input.value = "创建晨间阅读习惯";
  await submit();
  goTo("habits");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.get("habit-list").children[1].children[0].textContent, "晨间阅读");
  const pendingSignals = signals(nodes.get("habit-list").children[1]);
  assert.equal(pendingSignals[0].textContent, "完成与机会证据待读取");
  assert.match(pendingSignals[1].textContent, /自然启动未评估.*新鲜度未知/);
  goTo("workspace");
  goTo("habits");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(habitReads, initialHabitReads + 2, "unchanged habits reuse the cached list");
  goTo("workspace");
  holdStream = true;
  input.value = "继续解释这个问题";
  const streaming = submit();
  await new Promise(resolve=>setImmediate(resolve));
  const streamingId = calls.at(-1).request.requestId;
  streamListener({payload:{requestId:"an-unrelated-request",text:"other account"}});
  streamListener({payload:{requestId:streamingId,text:"**正在逐步回答**\n```js\nconst 结果 = 1;\n```"}});
  const streamingTurn = nodes.get("conversation").children.at(-1);
  assert.match(streamingTurn.textContent,/正在逐步回答/);
  assert.doesNotMatch(streamingTurn.textContent,/other account/);
  assert.equal(nodes.get("stop-generation").hidden,false);
  nodes.get("stop-generation").events.click();
  await streaming;
  assert.match(streamingTurn.textContent,/已停止生成/);
  assert.equal(nodes.get("stop-generation").hidden,true);
  assert.equal(input.disabled,false,"stopping returns the composer to an editable state");

  holdStream = false;
  recoveredWork = null;
  const emitAccount = (name, detail = {}) => listeners[name].forEach(fn => fn({ detail: { userId, workspace: true, ...detail } }));
  emitAccount("account-ready");
  await new Promise(resolve => setImmediate(resolve));
  goTo("habits");
  nodes.get("show-goals").events.click();
  assert.equal(nodes.get("habits-title").textContent, "目标计划");
  assert.equal(nodes.get("sidebar-goals")["aria-current"], "page");
  assert.equal(nodes.get("sidebar-habits")["aria-current"], undefined);
  nodes.get("show-habits").events.click();
  assert.equal(nodes.get("habits-title").textContent, "习惯成长");
  assert.equal(nodes.get("sidebar-habits")["aria-current"], "page");
  assert.equal(nodes.get("sidebar-goals")["aria-current"], undefined);
  nodes.get("show-goals").events.click();
  const goalCard = nodes.get("goal-list").children[0];
  const action = goalCard.querySelector(".actions").children[0];
  const originalWrites = calls.length;
  input.value = "今天完成了两份分析。";
  action.events.click();
  assert.equal(nodes.get("view-workspace").hidden, false, "goal discussion stays in the desktop composer");
  assert.equal(nodes.get("sidebar-goals")["aria-current"], undefined);
  assert.deepEqual(links, []);
  assert.equal(calls.length, originalWrites, "opening a goal cannot authorize a write");
  assert.equal(input.value, "今天完成了两份分析。");
  assert.match(nodes.get("goal-context-label").textContent, /独立分析/);
  nodes.get("cancel-goal-context").events.click();
  assert.equal(nodes.get("goal-context").hidden, true);
  assert.equal(input.value, "今天完成了两份分析。");
  await submit();
  assert.equal(calls.at(-1).request.selectedGoalId, undefined);
  goalCard.querySelector(".goal-menu-items").children.at(-1).events.click();
  assert.deepEqual(links, [{ goalId: goal.id }], "the individual web link stays available as a secondary action");

  action.events.click();
  input.value = "今天又完成一份。";
  shouldFail = true;
  await submit();
  const original = calls.at(-1).request;
  assert.equal(original.selectedGoalId, goal.id);
  assert.equal(original.question, input.value);
  assert.equal(nodes.get("cancel-goal-context").disabled, true);
  nodes.get("plan-goal-in-chat").events.click();
  assert.equal(nodes.get("goal-context").hidden, false);
  shouldFail = false;
  await submit();
  assert.deepEqual(calls.at(-1).request, original);
  assert.equal(nodes.get("goal-context").hidden, true);

  action.events.click();
  nodes.get("new-problem").events.click();
  assert.equal(nodes.get("goal-context").hidden, true);
  nodes.get("plan-goal-in-chat").events.click();
  assert.match(input.placeholder, /目标/);
  assert.equal(input.value, "");
  input.value = "帮我添加一个阅读目标。";
  await submit();
  assert.equal(calls.at(-1).request.selectedGoalId, undefined);
  action.events.click();
  firstCard().children.at(-2).events.click();
  assert.equal(nodes.get("goal-context").hidden, true);
  assert.equal(nodes.get("habit-feedback-context").hidden, false);
  action.events.click();
  assert.equal(nodes.get("habit-feedback-context").hidden, true);
  input.value = "甲的未发草稿";
  assistantUser = "0f329603-d0b9-46b1-9a7f-d005e25db8a8";
  for (let i = 0; i < 2; i++) {
    nodes.get("retry-ai").events.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(input.value, "", "the new provider must not inherit the previous owner's draft");
    assert.equal(nodes.get("conversation").children.length, 0);
    assert.equal(nodes.get("ai-consent").checked, false);
    assert.equal(nodes.get("send").disabled, true);
    assert.match(nodes.get("work-status").textContent, /刷新账号/);
  }
  assert.equal(localWrites.at(-1).userId, userId);
  assert.equal(localWrites.at(-1).state.draft, "甲的未发草稿");
  emitAccount("account-ready", { userId: assistantUser, sessionChanged: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.value, "乙自己的草稿");
  assert.equal(nodes.get("ai-consent").checked, false);
  nodes.get("ai-consent").checked = true;
  nodes.get("ai-consent").events.change();
  await submit();
  assert.equal(calls.at(-1).request.consentUserId, assistantUser);
  assert.deepEqual(calls.at(-1).request.history, []);
  emitAccount("account-signed-out");
  assert.equal(nodes.get("coaching-style").value, "");
  assert.equal(nodes.get("goal-context").hidden, true);
  assert.equal(nodes.get("goal-context-label").textContent, "");
  action.events.click();
  assert.equal(nodes.get("goal-context").hidden, true, "detached cards cannot bind another account's goal");
});

test("desktop AI uses only the authenticated StepMark assistant and consent APIs", () => {
  const native = read("src-tauri/src/ai_workspace.rs");
  assert.doesNotMatch(native, /deepseek|DEEPSEEK|api\.deepseek\.com/i);
  assert.match(native, /\/api\/v1\/assistant/);
  assert.match(native, /\/api\/v1\/quant\/model-ai-consent/);
  assert.match(native, /saved_token\(\)/);
  assert.match(native, /consentToResearch/);
  const rust = read("src-tauri/src/lib.rs");
  assert.match(rust, /ai_workspace::assistant_status/);
  assert.match(rust, /ai_workspace::set_research_consent/);
  assert.doesNotMatch(rust, /save_deepseek_key|check_deepseek|deepseek_status/);
});

test("goal view uses the shared backend without any local progress calculation or token exposure", async () => {
  const rust = read("src-tauri/src/lib.rs");
  assert.match(rust, /async fn get_goals\(offset: Option<u32>\)/);
  assert.match(rust, /async fn get_goal_detail\(/);
  assert.match(rust, /async fn set_goal_status\(/);
  assert.match(rust, /expectedRevision/);
  const html = read("ui/index.html");
  assert.match(html, /id="goal-panel"/);
  assert.match(html, /id="goal-list-inactive"/);
  const goals = read("ui/goals.js");
  assert.match(goals, /derivedProgress/);
  assert.doesNotMatch(goals, /progressValue|quantityProgress|stageProgress/);
  assert.match(goals, /expectedRevision/);
  const { newGoalPages, acceptGoalPage } = await import(new URL("ui/goal-pages.js", root));
  const pages = newGoalPages();
  const source = Array.from({ length: 51 }, (_, i) => ({ id: `fixture-${i}`, revision: 0 }));
  assert.equal(acceptGoalPage(pages, 0, { items: source.slice(0, 50), nextOffset: 50 }).length, 50);
  assert.throws(() => acceptGoalPage(pages, 50, { items: [], nextOffset: 50 }), /分页响应无效/);
  assert.equal(pages.nextOffset, 50);
  assert.equal(acceptGoalPage(pages, 50, { items: source.slice(49), nextOffset: null }).length, 51);
  assert.equal(pages.nextOffset, null);
});

test("the Windows preview uses the local account server and keeps DeepSeek separate", () => {
  const workflow = read("../../.github/workflows/desktop-windows.yml");
  assert.match(workflow, /STEPMARK_API_ORIGIN: http:\/\/127\.0\.0\.1:8080/);
  assert.match(workflow, /Build unsigned Windows NSIS preview installer/);
  assert.match(workflow, /upload-artifact@v4/);
  assert.doesNotMatch(workflow, /inputs\.api_origin|stepmark\.xin/);
  const native = read("src-tauri/src/lib.rs");
  assert.match(native, /const LOCAL_ORIGIN: &str = "http:\/\/127\.0\.0\.1:8080"/);
  assert.match(native, /session-local-8080/);
  const probe = read("scripts/check-deployment.mjs");
  assert.match(probe, /const origin="https:\/\/stepmark\.xin"/);
  assert.match(probe, /UNAUTHENTICATED/);
  assert.doesNotMatch(probe, /authorization|cookie/i);
});
