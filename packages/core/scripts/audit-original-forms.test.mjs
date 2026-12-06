import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  parseOriginalForms,
  auditOriginalForms,
  verifyFrozenSource,
  gitBlobSha1
} from "./audit-original-forms.mjs";
const fixture = await readFile(
  new URL("../../../apps/web/prisma/original-logic-bank-v1.json", import.meta.url),
  "utf8"
);
const lock = JSON.parse(
  await readFile(
    new URL("../../../docs/research/locks/original-logic-forms-v1.json", import.meta.url),
    "utf8"
  )
);
const clone = (items) => structuredClone(items);
test("existing original demo forms have complete and explicitly uncalibrated blueprint", () => {
  assert.ok(verifyFrozenSource(fixture, lock).sourceSha256.length === 64);
  const bank = JSON.parse(fixture);
  assert.equal(bank.construct.code, "reasoning.logic");
  assert.equal(bank.construct.version, "0.1.0");
  assert.equal(bank.tasks.filter((task) => task.version === "demo-1").length, 4);
  assert.equal(bank.tasks.length, 16);
  const x = auditOriginalForms(parseOriginalForms(fixture));
  assert.equal(x.status, "structural_integrity_only_not_calibrated");
  assert.equal(x.forms.length, 2);
  assert.ok(x.forms.every((f) => f.items === 6));
  assert.ok(
    x.forms.every((f) => f.warnings.includes("ANSWER_POSITION_CONCENTRATION_MAY_CUE_RESPONSES"))
  );
  assert.match(x.testSecurityWarning, /public repository/);
});
test("published source lock rejects accidental edits including silent answer changes", () => {
  assert.throws(
    () => verifyFrozenSource(fixture.replace("备份校验", "备份检查"), lock),
    /LOCK_DRIFT/
  );
  assert.throws(
    () => verifyFrozenSource(fixture, { ...lock, expectedGitBlobSha1: "bad" }),
    /BAD_LOCK/
  );
  const changed = fixture.replace("备份校验", "备份检查");
  assert.throws(
    () =>
      verifyFrozenSource(changed, {
        ...lock,
        expectedGitBlobSha1: gitBlobSha1(changed)
      }),
    /SHA256_DRIFT/
  );
  assert.throws(
    () => parseOriginalForms(fixture.replace('"tasks": [', '"tasks": build([')),
    /STATIC_JSON/
  );
  for (const changed of [fixture.replace("demo-1", "demo-2"), fixture.replace("2026-11-11T00:00:00Z", "2026-11-12T00:00:00Z")]) {
    assert.notEqual(changed, fixture);
    assert.throws(() => verifyFrozenSource(changed, lock), /LOCK_DRIFT/);
  }
});
test("detect duplicate item IDs, prompts, answer keys, options and original skill drift", () => {
  const original = parseOriginalForms(fixture);
  const cases = [
    [0, "id", original[1].id, /DUPLICATE_OR_INVALID/],
    [0, "prompt", original[1].prompt, /EXACT_DUPLICATE/],
    [0, "correctKey", "F", /INVALID_CORRECT_KEY/],
    [
      0,
      "options",
      original[0].options.map((v, i) => (i === 3 ? original[0].options[0] : v)),
      /DUPLICATE_OPTION/
    ],
    [0, "skillCode", "quantitative", /SKILL_BLUEPRINT/],
    [0, "formOrder", 2, /FORM_ITEM_ORDER/],
    [0, "explanation", "", /MISSING_PROMPT/]
  ];
  for (const [index, key, value, pattern] of cases) {
    const rows = clone(original);
    rows[index][key] = value;
    assert.throws(() => auditOriginalForms(rows), pattern);
  }
  assert.throws(() => auditOriginalForms(original.slice(0, 11)), /REQUIRES_12/);
});
test("line endings do not change the frozen source identity", () => {
  const lf = fixture.replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  const fromLf = verifyFrozenSource(lf, lock);
  const fromCrlf = verifyFrozenSource(crlf, lock);
  assert.equal(fromCrlf.bankGitBlobSha1, lock.expectedGitBlobSha1);
  assert.deepEqual(fromCrlf, fromLf, "one content pin must not depend on checkout line endings");
  assert.throws(() => verifyFrozenSource(lf.replace("备份校验", "备份检查"), lock), /LOCK_DRIFT/);
});
