import test from "node:test";
import assert from "node:assert/strict";
import {
  assertIsolatedChatBenchmarkDatabase,
  evaluateChatLoadGate
} from "./benchmark-chat-under-load.ts";

test("chat load gate passes at 20 percent and fails above it with sufficient samples", () => {
  assert.deepEqual(
    evaluateChatLoadGate({ idleP95Ms: 100, loadedP95Ms: 120, repeats: 100 }),
    { status: "PASS", increaseRatio: 0.2, increasePercent: 20, thresholdRatio: 0.2 }
  );
  assert.deepEqual(
    evaluateChatLoadGate({ idleP95Ms: 100, loadedP95Ms: 121, repeats: 100 }),
    { status: "FAIL", increaseRatio: 0.21, increasePercent: 21, thresholdRatio: 0.2 }
  );
});

test("chat load gate cannot pass with insufficient or invalid samples", () => {
  assert.equal(
    evaluateChatLoadGate({ idleP95Ms: 100, loadedP95Ms: 100, repeats: 99 }).status,
    "UNABLE_TO_VERIFY"
  );
  assert.equal(
    evaluateChatLoadGate({ idleP95Ms: 0, loadedP95Ms: 100, repeats: 100 }).status,
    "UNABLE_TO_VERIFY"
  );
});

test("chat benchmark accepts only a wrapper-marked loopback isolated database", () => {
  assert.equal(
    assertIsolatedChatBenchmarkDatabase({
      DATABASE_URL: "postgresql://stepmark@127.0.0.1:55432/postgres",
      DIRECT_URL: "postgresql://stepmark@127.0.0.1:55432/postgres",
      STEPMARK_ISOLATED_SCRATCH_ROOT: "C:\\Temp\\stepmark-v32-pg-test"
    }),
    true
  );
});

test("chat benchmark rejects unmarked, non-loopback, or mismatched database configuration", () => {
  assert.throws(
    () =>
      assertIsolatedChatBenchmarkDatabase({
        DATABASE_URL: "postgresql://stepmark@127.0.0.1:55432/postgres",
        DIRECT_URL: "postgresql://stepmark@127.0.0.1:55432/postgres"
      }),
    /isolated PostgreSQL wrapper/
  );
  assert.throws(
    () =>
      assertIsolatedChatBenchmarkDatabase({
        DATABASE_URL: "postgresql://stepmark@database.example:5432/postgres",
        DIRECT_URL: "postgresql://stepmark@database.example:5432/postgres",
        STEPMARK_ISOLATED_SCRATCH_ROOT: "C:\\Temp\\stepmark-v32-pg-test"
      }),
    /loopback/
  );
  assert.throws(
    () =>
      assertIsolatedChatBenchmarkDatabase({
        DATABASE_URL: "postgresql://stepmark@127.0.0.1:55432/postgres",
        DIRECT_URL: "postgresql://stepmark@127.0.0.1:55433/postgres",
        STEPMARK_ISOLATED_SCRATCH_ROOT: "C:\\Temp\\stepmark-v32-pg-test"
      }),
    /DIRECT_URL/
  );
});
