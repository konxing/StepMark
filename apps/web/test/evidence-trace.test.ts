import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJsonText, sha256Text } from "../src/server/evidence-trace";

test("canonical JSON hashes ignore object key order but preserve numeric values", () => {
  const first = canonicalJsonText({ b: [1, 2.5], a: { revision: 0, id: "证据" } });
  const second = canonicalJsonText({ a: { id: "证据", revision: 0 }, b: [1, 2.5] });
  assert.equal(first, second);
  assert.equal(sha256Text(first), sha256Text(second));
  assert.notEqual(sha256Text(first), sha256Text(canonicalJsonText({ a: { id: "证据", revision: 1 }, b: [1, 2.5] })));
});

test("canonical JSON rejects non-finite numbers, undefined and excessive depth", () => {
  assert.throws(() => canonicalJsonText({ value: Number.NaN }), /NON_FINITE_NUMBER/);
  assert.throws(() => canonicalJsonText({ value: undefined }), /UNSERIALIZABLE_VALUE/);
  let nested: unknown = 0;
  for (let index = 0; index < 70; index++) nested = [nested];
  assert.throws(() => canonicalJsonText(nested), /JSON_TOO_DEEP/);
});
