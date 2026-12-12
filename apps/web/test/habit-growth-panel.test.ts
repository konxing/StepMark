import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Exercise the real callbacks against isolated, delayed HTTP responses.
const source = ts.createSourceFile("growth.tsx", readFileSync(
  new URL("../src/app/dashboard/habit-growth-panel.tsx", import.meta.url), "utf8"
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functions: string[] = [];
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name && node.name.text !== "HabitGrowthPanel")
    functions.push(node.getText(source));
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "load")
    functions.push("const " + node.getText(source) + ";");
  ts.forEachChild(node, visit);
}
visit(source);
const script = ts.transpileModule(functions.join("\n") + "\n;({load, toggleReview, save, modifyReflection, addSelfRating})",
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function harness(readProgress: () => Promise<Response>, writeStatus = 200) {
  const entry = { id: "one", aiConsent: true, aiQuote: "开始得很自然", initiationLevel: null };
  const state = {
    result: { progress: 55, reviewEnabled: true }, history: [entry], message: "", readState: "",
    changes: 0, writes: 0, note: "开始得很自然"
  };
  const noop = () => {};
  const context = {
    ...state, busy: false, habitId: "habit", readVersion: { current: 0 },
    consent: true, linkedEventId: "event", level: "", executionLevel: "",
    setBusy: noop, setLevel: noop, setExecutionLevel: noop, setObservedNow: noop, setConsent: noop, setLinkedEventId: noop,
    setNote: (note: string) => { state.note = note; },
    setReadState: (value: string) => { state.readState = value; },
    setMessage: (text: string) => { state.message = text; },
    setResult: (next: any) => { state.result = typeof next === "function" ? next(state.result) : next; },
    setHistory: (next: any) => { state.history = typeof next === "function" ? next(state.history) : next; },
    onEvidenceChanged: () => { state.changes++; },
    useCallback: (fn: unknown) => fn, withHabitCalendar: (url: string) => url, confirm: () => true,
    fetch: async (url: string, options: RequestInit) => {
      if (options.method) {
        state.writes++;
        return Response.json({ reflection: { aiStatus: "PENDING" }, mayHaveBeenSentToProvider: false }, { status: writeStatus });
      }
      if (url.endsWith("/progress")) return readProgress();
      return Response.json(url.endsWith("/reflections") ? { reflections: [] } : {});
    }
  };
  const panel = vm.runInNewContext(script, context) as {
    load(): Promise<void>; toggleReview(): Promise<void>; save(): Promise<void>;
    modifyReflection(row: typeof entry, action: string): Promise<void>;
    addSelfRating(id: string, level: number): Promise<void>;
  };
  return { panel, state, entry };
}

test("confirmed review, note, rating and removal survive a failed refresh without repeating the write", async () => {
  let offline = true;
  const { panel, state, entry } = harness(async () => offline
    ? new Response(null, { status: 503 }) : Response.json({ progress: 60, reviewEnabled: false }));
  const settled = () => new Promise<void>(resolve => setImmediate(resolve));
  await panel.toggleReview();
  await settled();
  assert.equal(state.changes, 1);
  assert.equal(state.result.reviewEnabled, false);
  assert.match(state.message, /已关闭/u);
  await panel.save();
  await settled();
  assert.match(state.message, /感受已保存/u);
  assert.equal(state.note, "");
  await panel.addSelfRating(entry.id, 0);
  await settled();
  assert.equal(state.history[0]!.initiationLevel, 0);
  await panel.modifyReflection(entry, "revoke");
  await settled();
  assert.match(state.message, /已撤回/u);
  assert.equal(state.history[0]!.aiQuote, null);
  await panel.modifyReflection(entry, "delete");
  await settled();
  assert.match(state.message, /已删除/u);
  assert.equal(state.history.length, 0);
  assert.equal(state.readState, "failed");
  offline = false;
  await panel.load();
  assert.equal(state.readState, "ready");
  assert.equal(state.result.progress, 60);
  assert.equal(state.changes, 5);
  assert.equal(state.writes, 5);
});

test("failed save keeps the draft and never publishes a success", async () => {
  const { state, panel } = harness(async () => Response.json({}), 503);
  await panel.save();
  assert.equal(state.note, "开始得很自然");
  assert.equal(state.changes, 0);
  assert.doesNotMatch(state.message, /已保存/u);
});

test("neither stale data nor stale errors can replace a newer progress read", async () => {
  for (const earlier of [Response.json({ progress: 12 }), new Response(null, { status: 503 })]) {
    let finish!: (response: Response) => void;
    let first = true;
    const { state, panel } = harness(async () => {
      if (!first) return Response.json({ progress: 84 });
      first = false;
      return new Promise<Response>(resolve => { finish = resolve; });
    });
    const slow = panel.load();
    await panel.load();
    finish(earlier);
    await slow;
    assert.equal(state.result.progress, 84);
    assert.equal(state.readState, "ready");
  }
});
