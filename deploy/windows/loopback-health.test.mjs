import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { probeLoopbackHealth } from "./test-fixtures/loopback-health.mjs";

test("a retired health connection cannot be reused by production sign-in requests", { timeout: 5000 }, async () => {
  const state = new Int32Array(new SharedArrayBuffer(8));
  // The server can retire its health socket while the client loop is blocked, as it can on the Windows Runner.
  const worker = new Worker(`
    const { createServer } = require("node:http");
    const { parentPort, workerData } = require("node:worker_threads");
    const state = new Int32Array(workerData);
    const server = createServer({ keepAliveTimeout: 400, keepAliveTimeoutBuffer: 0 }, (request, response) => {
      const socket = request.socket;
      response.setHeader("keep-alive", "timeout=5");
      response.setHeader("x-fixture-peer-port", socket.remotePort);
      if (request.url === "/api/health") {
        Atomics.store(state, 1, request.headers.connection === "close" ? 1 : 0);
        socket.once("close", () => {
          Atomics.store(state, 0, 1);
          Atomics.notify(state, 0);
        });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ service: "stepmark-web" }));
      } else {
        response.end("login fixture");
      }
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `, { eval: true, workerData: state.buffer });
  try {
    const [port] = await once(worker, "message");
    const origin = "http://127.0.0.1:" + port;
    const health = await probeLoopbackHealth(origin, AbortSignal.timeout(1500));
    assert.ok(health?.localPort);
    assert.notEqual(Atomics.wait(state, 0, 0, 1500), "timed-out", "the old socket must have closed");
    const login = await fetch(origin + "/login", { signal: AbortSignal.timeout(1500) });
    const body = await login.text();
    assert.equal(login.status, 200);
    assert.equal(body, "login fixture");
    assert.equal(Atomics.load(state, 1), 1, "the health request must close its connection");
    assert.notEqual(Number(login.headers.get("x-fixture-peer-port")), health.localPort);
    assert.equal(login.headers.get("connection"), "keep-alive");
  } finally {
    await worker.terminate();
  }
});
