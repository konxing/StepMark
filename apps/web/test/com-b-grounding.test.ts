import test from "node:test";
import assert from "node:assert/strict";
import { groundedComBHypotheses } from "../src/server/com-b-grounding";

test("only quotes that appear verbatim in the current message survive", () => {
  const grounded = groundedComBHypotheses(
    [
      { dimension: "opportunity", state: "hinders", quote: "加班到十点" },
      { dimension: "motivation", state: "supports", quote: "很有兴趣" },
      { dimension: "automaticity", state: "unknown", quote: "还是开始了" }
    ],
    "昨天加班到十点，还是开始了，但状态一般。"
  );
  assert.deepEqual(
    grounded.map((row) => [row.dimension, row.state, row.quote]),
    [
      ["opportunity", "hinders", "加班到十点"],
      ["automaticity", "unknown", "还是开始了"]
    ]
  );
  assert.ok(grounded.every((row) => row.source === "chat_coded"));
});

test("sensitive or explicit refusal messages yield no labels", () => {
  assert.deepEqual(
    groundedComBHypotheses(
      [{ dimension: "capability", state: "hinders", quote: "很难" }],
      "别记录了，今天很难"
    ),
    []
  );
  assert.deepEqual(
    groundedComBHypotheses(
      [{ dimension: "capability", state: "hinders", quote: "token" }],
      "token 过期了"
    ),
    []
  );
});

test("duplicates collapse and oversized payloads are refused", () => {
  const grounded = groundedComBHypotheses(
    [
      { dimension: "context", state: "hinders", quote: "太吵" },
      { dimension: "context", state: "hinders", quote: "太吵" }
    ],
    "环境太吵"
  );
  assert.equal(grounded.length, 1);
  assert.equal(
    groundedComBHypotheses(
      Array.from({ length: 7 }, () => ({
        dimension: "context",
        state: "unknown",
        quote: "环境"
      })),
      "环境"
    ).length,
    0
  );
});
