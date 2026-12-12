import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { NextRequest } from "next/server";
import { principalFromRequest } from "../src/server/security";
import { pageAccountHeaders } from "../src/lib/page-account";

// Run the actual dashboard handlers with controlled fetch completion order.
const source = ts.createSourceFile("dashboard.tsx", readFileSync(new URL("../src/app/dashboard/dashboard-client.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const handlers: string[] = [];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "load") handlers.push("const " + node.getText(source) + ";");
  if (ts.isFunctionDeclaration(node) && node.name && ["create", "recordOpportunity", "correctOpportunity", "refreshEvents",
    "showCorrectionHistory", "detail", "writeFailure", "logout"].includes(node.name.text)) handlers.push(node.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);
const script = ts.transpileModule(handlers.join("\n") + "\n;({ load, create, recordOpportunity, correctOpportunity, detail, showCorrectionHistory, logout })", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
const tick = () => new Promise(resolve => setImmediate(resolve));
function page(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  const state: Record<string, unknown> = {};
  const setters = Object.fromEntries([...script.matchAll(/\bset([A-Z]\w*)\(/g)].map(([, name]) =>
    ["set" + name, (value: unknown) => { state[name!] = typeof value === "function" ? value(state[name!]) : value; }]));
  const api = vm.runInNewContext(script, { ...setters, fetch, userId: "page-owner", pageAccountHeaders, withHabitCalendar: (url: string) => url,
    useCallback: (fn: unknown) => fn, loadRequest: { current: 0 }, detailRequest: { current: 0 },
    location: { hash: "", assign(url: string) { state.redirect = url; }, replace(url: string) { state.redirect = url; } },
    habitFiltersActive: false, clearHabitFilters() {}, title: "读书", action: "读两页", cue: "",
    busy: false, correcting: null, selected: "a", historyBusy: false, abilityEvidence: { refresh() {} },
    opportunityFlags: { done: { eligible: true, completed: true } }, sameOpportunityState: () => false
  }) as Record<"load" | "create" | "recordOpportunity" | "correctOpportunity" | "detail" | "showCorrectionHistory" | "logout",
    (...args: unknown[]) => Promise<unknown>>;
  return { ...api, state };
}
const reply = (id: string) => Response.json({ habits: [{ id }], items: [{ id }], due: [], totalDue: 0, events: [{ id }] });

test("a tab opened before an account switch cannot load another account's habit list or ability scores", async () => {
  const urls: string[] = [];
  const view = page(async (url, init) => {
    urls.push(url);
    assert.equal(new Headers(init?.headers).get("X-StepMark-Page-User"), "page-owner");
    return reply("a");
  });
  assert.equal(await view.load(), true);
  assert.ok(urls.some(url => url.startsWith("/api/v1/habits")));
  for (const path of ["/habits", "/measurement-evidence?view=summary", "/measurement-evidence"]) {
    const read = (account: string, pageOwner?: string) => principalFromRequest(
      new NextRequest("https://stepmark.test/api/v1" + path, {
        headers: pageOwner ? { "X-StepMark-Page-User": pageOwner } : {}
      }), async () => ({ userId: account, kind: "WEB", email: null }));
    assert.equal((await read("a", "a")).userId, "a");
    assert.equal((await read("b")).userId, "b");
    await assert.rejects(read("b", "a"), /PAGE_ACCOUNT_CHANGED/);
  }
});

test("logout only leaves the dashboard after a confirmed receipt, including retries", async () => {
  let attempt = 0;
  const view = page(async (url, init) => {
    assert.equal(url, "/api/v1/auth/logout");
    assert.equal(init?.method, "POST");
    attempt++;
    if (attempt === 1) return new Response(null, { status: 500 });
    if (attempt === 2) throw Error("offline");
    if (attempt === 3) return Response.json({ ok: false });
    return Response.json({ ok: true });
  });
  for (let i = 0; i < 3; i++) {
    await view.logout();
    assert.equal(view.state.redirect, undefined);
    assert.equal(view.state.LogoutState, "unconfirmed");
  }
  await view.logout();
  assert.equal(view.state.redirect, "/login");
});

test("an older list response cannot replace the newer snapshot", async () => {
  let finish!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { finish = resolve; });
  let first = true;
  const view = page(async () => first ? old.then(response => response.clone()) : reply("new"));
  const earlier = view.load();
  first = false;
  await view.load();
  finish(reply("old"));
  await earlier;
  await tick();
  assert.equal(JSON.stringify(view.state.Habits), '[{"id":"new"}]');
  assert.equal(JSON.stringify(view.state.Goals), '[{"id":"new"}]');
});

test("review and goal failures never hide an available habit list", async () => {
  const view = page(async url => { if (url !== "/api/v1/habits") throw Error("offline"); return reply("available"); });
  await view.load();
  await tick();
  assert.equal(view.state.HabitsLoaded, true);
  assert.equal(view.state.ReviewError, true);
  assert.equal(view.state.GoalError, true);
});

for (const action of ["create", "recordOpportunity", "correctOpportunity"] as const) {
  test(action + " keeps the successful receipt when follow-up GETs fail", async () => {
    const view = page(async (_url, init) => {
      if (init?.method) return Response.json({ event: { id: "event" }, habit: { id: "a" } });
      throw Error("cannot refresh");
    });
    if (action === "create") await view.create({ preventDefault() {} });
    else if (action === "recordOpportunity") await view.recordOpportunity("a", "done");
    else await view.correctOpportunity({ id: "event", revision: 1 }, "done");
    assert.match(String(view.state.Message), /已添加|已保存/);
    assert.match(String(view.state.Message), /更新|刷新/);
    assert.doesNotMatch(String(view.state.Message), /创建失败|记录失败|未确认/);
  });
}

test("a delayed correction cannot navigate back to the old habit or replace its successor's events", async () => {
  let finish!: (value: Response) => void;
  const saved = new Promise<Response>(resolve => { finish = resolve; });
  const view = page(async (url, init) => init?.method ? saved : reply(url.endsWith("=b") ? "b" : "a"));
  const correction = view.correctOpportunity({ id: "event", revision: 1 }, "done");
  await view.detail("b");
  finish(Response.json({ event: { id: "event" } }));
  await correction;
  assert.equal(view.state.Selected, "b");
  assert.equal(JSON.stringify(view.state.Events), '[{"id":"b"}]');
});

test("a late audit page cannot attach to the newly opened habit", async () => {
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>(resolve => { finish = resolve; });
  const view = page(async url => url.includes("?offset=") ? delayed : reply("b"));
  const earlier = view.showCorrectionHistory("event-a");
  await view.detail("b");
  finish(Response.json({ corrections: [{ revision: 1 }], nextOffset: null }));
  await earlier;
  assert.equal(view.state.CorrectionHistory, null);
});

test("a lost response and a definite rejection have distinct messages", async () => {
  const offline = page(async () => { throw Error("offline"); });
  const rejected = page(async () => new Response(null, { status: 400 }));
  await offline.create({ preventDefault() {} });
  await rejected.create({ preventDefault() {} });
  assert.match(String(offline.state.Message), /未确认/);
  assert.match(String(rejected.state.Message), /未保存/);
  assert.equal(offline.state.Title, undefined);
  assert.equal(rejected.state.Title, undefined);
});

test("an unchanged correction does not announce a new revision", async () => {
  const view = page(async (_url, init) => init?.method
    ? Response.json({ event: { id: "event" }, unchanged: true }) : reply("a"));
  await view.correctOpportunity({ id: "event", revision: 1 }, "done");
  assert.match(String(view.state.Message), /未新增更正/);
});
