import test from "node:test";
import assert from "node:assert/strict";
import { deriveComBFeatures, type ComBHypothesis } from "../src/com-b";

const hypo = (
  dimension: ComBHypothesis["dimension"],
  state: ComBHypothesis["state"],
  source: ComBHypothesis["source"] = "self_report"
): ComBHypothesis => ({ dimension, state, source });

test("agreeing sources produce a binary research feature, unknown sources do not vote", () => {
  const derived = deriveComBFeatures([
    hypo("opportunity", "hinders"),
    hypo("opportunity", "unknown", "chat_coded"),
    hypo("motivation", "supports", "chat_coded"),
    hypo("capability", "hinders")
  ]);
  assert.deepEqual(derived.features.opportunity, {
    value: 0,
    observed: true,
    conflict: false,
    hasUnknown: true
  });
  assert.deepEqual(derived.features.motivation, {
    value: 1,
    observed: true,
    conflict: false,
    hasUnknown: false
  });
  assert.deepEqual(derived.features.capability, {
    value: 0,
    observed: true,
    conflict: false,
    hasUnknown: false
  });
});

test("conflicting sources stay unknown instead of being averaged or scored", () => {
  const derived = deriveComBFeatures([
    hypo("automaticity", "supports"),
    hypo("automaticity", "hinders", "chat_coded")
  ]);
  assert.deepEqual(derived.features.automaticity, {
    value: null,
    observed: true,
    conflict: true,
    hasUnknown: false
  });
});

test("unknown-only or unlabeled dimensions are null and marked not observed", () => {
  const derived = deriveComBFeatures([hypo("context", "unknown", "chat_coded")]);
  assert.deepEqual(derived.features.context, {
    value: null,
    observed: true,
    conflict: false,
    hasUnknown: true
  });
  assert.deepEqual(derived.features.opportunity, {
    value: null,
    observed: false,
    conflict: false,
    hasUnknown: false
  });
});

test("the derivation exposes no composite score or ordinal scale", () => {
  const derived = deriveComBFeatures([hypo("motivation", "supports")]);
  assert.deepEqual(Object.keys(derived).sort(), ["features"]);
  assert.equal(Object.hasOwn(derived, "score"), false);
  assert.equal(Object.hasOwn(derived, "level"), false);
});
