import test from "node:test";
import assert from "node:assert/strict";
import { comBHypothesesSchema } from "@stepmark/contracts";

test("COM-B hypotheses allow coexisting sources and explicit unknown", () => {
  const parsed = comBHypothesesSchema.safeParse([
    { dimension: "opportunity", state: "hinders", source: "self_report" },
    { dimension: "opportunity", state: "unknown", source: "chat_coded" },
    { dimension: "automaticity", state: "supports", source: "chat_coded" }
  ]);
  assert.equal(parsed.success, true);
});

test("COM-B rejects invented dimensions, states, sources and empty evidence", () => {
  assert.equal(
    comBHypothesesSchema.safeParse([
      { dimension: "personality", state: "supports", source: "self_report" }
    ]).success,
    false
  );
  assert.equal(
    comBHypothesesSchema.safeParse([
      { dimension: "capability", state: "high", source: "self_report" }
    ]).success,
    false
  );
  assert.equal(
    comBHypothesesSchema.safeParse([
      { dimension: "capability", state: "supports", source: "vibes" }
    ]).success,
    false
  );
  assert.equal(comBHypothesesSchema.safeParse([]).success, false);
});
