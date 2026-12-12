import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { authorizeGoalAction, clarifyGoalAction, type OwnedGoal } from "../src/server/assistant-goal-command";
import { createGoal, executeGoalAction } from "../src/server/goal-service";
import * as grounding from "../src/server/goals/grounding";
import { derivedProgress, makeMockTx } from "./fixtures/goal-transaction";

type Kind = "absolute" | "delta";
const latest = { id: randomUUID(), revision: 0, progressValue: 20, progressKind: "delta", reportedUnit: "页" };
const older = { ...latest, id: randomUUID(), progressValue: 12 };
const goal: OwnedGoal = { id: randomUUID(), title: "读完认知科学", status: "ACTIVE",
  quantityUnit: "页", recentAmounts: [latest, older] };

function report(text: string, quote: string, value: number, kind: Kind, item = goal,
  evidenceId?: string, day = "2026-12-12") {
  const { followUp: _, ...fields } = clarifyGoalAction(null);
  return authorizeGoalAction({ ...fields, op: "record_progress", goalId: item.id, confidence: 1, quote,
    progressValue: value, progressKind: kind, kind: evidenceId ? "correction" : "completed_content", evidenceId },
  text, [item], [], day, item.id);
}

test("an explicit short correction preserves the last observation's unit and amount kind", () => {
  for (const kind of ["absolute", "delta"] as const) {
    const item = { ...goal, quantityUnit: null, recentAmounts: [{ ...latest, progressKind: kind }, older] };
    const text = "更正上一条，其实是12页。";
    for (const quote of [text, "其实是12页", "12页"]) {
      const correction = report(text, quote, 12, kind, item, latest.id);
      assert.equal(correction.op, "record_progress", quote);
      assert.equal(correction.evidenceId, latest.id);
      assert.equal(correction.progressKind, kind);
    }
    assert.equal(report(text, text, 12, kind, item, older.id).op, "none");
    assert.equal(report(text, text, 12, kind === "absolute" ? "delta" : "absolute", item, latest.id).op, "none");
    for (const wrong of ["12章", "12", "12页或13页", "12页，还是20页", "12页码"]) {
      const bad = "更正上一条，其实是" + wrong;
      assert.equal(report(bad, bad, 12, kind, item, latest.id).op, "none");
    }
  }
  const correction = "更正上一条，其实是12页。";
  assert.equal(report(correction, correction, 12, "delta", { ...goal, quantityUnit: null,
    recentAmounts: [{ ...latest, reportedUnit: null }] }, latest.id).op, "none");
  assert.equal(report("12页", "12页", 12, "delta").op, "none");
});

test("the old and new quantities must be grounded on opposite sides of a correction", () => {
  const oldOnly = "上次说错了，不是又读了20页，其实是又读了12页。";
  assert.equal(report(oldOnly, "又读了20页", 20, "delta", goal, latest.id).op, "none");
  assert.equal(report(oldOnly, "又读了12页", 12, "delta", goal, latest.id).op, "record_progress");
  const text = "上次其实是又读了12页。";
  assert.equal(report(text, text, 12, "delta", goal, older.id).op, "none");
  assert.equal(report(text, text, 12, "delta", goal, latest.id).op, "record_progress");
  const wrongOld = "上次说错了，原来不是30页，实际是又读了12页。";
  assert.equal(report(wrongOld, wrongOld, 12, "delta", goal, latest.id).op, "none");
  const changed = "把上一条的20页改为12页。";
  assert.equal(report(changed, changed, 12, "delta", goal, latest.id).op, "record_progress");
  const conflict = "更正上一条，其实是读到第12页。";
  assert.equal(report(conflict, "12页", 12, "delta", goal, latest.id).op, "none");
});

test("the full clause prevents a truncated quote from inventing a new increment", () => {
  for (const text of ["累计读了20页", "总共读了20页", "一共读了20页"]) {
    assert.equal(report(text, text, 20, "delta").op, "none", text);
    assert.equal(report(text, "读了20页", 20, "delta").op, "none", text);
    assert.equal(report(text, text, 20, "absolute").op, "record_progress", text);
  }
  for (const text of ["我不是又读了20页", "我今天没有又读了20页", "我没有再读了20页"]) {
    for (const quote of [text, "读了20页"]) assert.equal(report(text, quote, 20, "delta").op, "none", quote);
  }
  const minutes = { ...goal, quantityUnit: "分" };
  assert.equal(report("今天练了20分钟", "练了20分", 20, "delta", minutes).op, "none");
  assert.equal(report("今天练了20分钟", "练了20分钟", 20, "delta", minutes).op, "none");
  assert.equal(report("今天练了20分钟", "练了20分钟", 20, "delta", { ...goal, quantityUnit: "分钟" }).op, "record_progress");
});

test("a reported unit must be attached to one matching value in its own source quote", () => {
  for (const [quote, expected] of [
    ["今天又读了20页。", "页"], ["读到第二十页了", "页"], ["我练了20 分钟", "分钟"],
    ["今天做了20分钟，读了20页。", null], ["读了10页，花了20", null], ["20页码", null], ["20分钟数", null],
    ["今天又读了120页", null], ["读了20.5页", null], ["今天又读了20", null]
  ] as const) assert.equal(grounding.reportedGoalUnit(quote, 20), expected, quote);
  assert.equal(grounding.reportedGoalUnit("更正上一条，其实是1页", 1), "页");
});

test("declining a correction, negating its quantity or changing the old unit cannot overwrite progress", () => {
  for (const [text, quote] of [
    ["不要更正上一条，其实是12页。", "12页"],
    ["上一条先别帮我改成12页。", "12页"],
    ["上次说错了，实际是我没有又读了12页。", "又读了12页"],
    ["更正上一条，我不是又读了12页。", "又读了12页"],
    ["更正上一条的20章，其实是12页。", "12页"],
    ["更正上一条，其实是我明天准备又读了12页。", "又读了12页"]
  ] as const) assert.equal(report(text, quote, 12, "delta", goal, latest.id).op, "none", text);
});

test("a detached relative day survives quote extraction, with duplicate checks scoped to the actual day", async () => {
  const tx = makeMockTx();
  const owner = randomUUID();
  const saved = await createGoal(tx, owner, { title: goal.title, goalType: "simple", progressMode: "quantity",
    quantityTotal: 200, quantityUnit: "页" }, "assistant");
  const item = { ...goal, id: saved.id };
  for (const day of ["2026-12-12", "2026-12-12", "2026-12-13"]) {
    const action = report("昨天，我又读了20页。", "又读了20页", 20, "delta", item, undefined, day);
    assert.equal(action.op, "record_progress");
    await executeGoalAction(tx, { userId: owner, requestId: randomUUID(), messageDigest: "d".repeat(64), model: "fixture", action });
  }
  assert.deepEqual(tx.state.evidence.map(row => row.occurredAt?.toISOString()),
    ["2026-12-11T12:00:00.000Z", "2026-12-12T12:00:00.000Z"]);
  assert.equal(derivedProgress(tx.state.goals[0]).completed, 40);
});

test("a correction keeps the original day, history and absolute-before-delta order on readback", async () => {
  const tx = makeMockTx();
  const owner = randomUUID();
  const saved = await createGoal(tx, owner, { title: goal.title, goalType: "simple", progressMode: "quantity",
    quantityTotal: 200, quantityUnit: "页" }, "assistant");
  const item = { ...goal, id: saved.id };
  async function send(text: string, quote: string, value: number, kind: Kind, evidenceId?: string) {
    const action = report(text, quote, value, kind, item, evidenceId);
    assert.equal(action.op, "record_progress", text);
    await executeGoalAction(tx, { userId: owner, requestId: randomUUID(), messageDigest: randomUUID(), model: "fixture", action });
  }
  await send("昨天读到第100页。", "读到第100页", 100, "absolute");
  await send("今天又读了20页。", "又读了20页", 20, "delta");
  const original = tx.state.evidence[0]!;
  const increment = tx.state.evidence[1]!;
  item.recentAmounts = [increment, original].map(row => ({ id: row.id, revision: row.revision,
    progressKind: row.progressKind!, progressValue: row.progressValue! }));
  await send("更正原来读到第100页的记录，实际是读到第80页。", "读到第80页", 80, "absolute", original.id);
  assert.equal(derivedProgress(tx.state.goals[0]).completed, 100);
  assert.equal(original.reviewStatus, "corrected");
  assert.equal(tx.state.evidence[2]?.supersedesId, original.id);
  assert.equal(tx.state.evidence[2]?.occurredAt?.toISOString(), "2026-12-11T12:00:00.000Z");
  assert.equal(tx.state.evidence[1]?.reviewStatus, "active");
  assert.equal(tx.state.evidence.length, 3);
});
