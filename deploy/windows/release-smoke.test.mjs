import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const windowsOnly = { skip: process.platform !== "win32" ? "requires Windows" : false };

function run(phase, command, args, { timeout = 120_000, ...options } = {}) {
  const started = performance.now();
  const result = spawnSync(command, args, {
    encoding: "utf8", windowsHide: true, timeout, ...options
  });
  const elapsedMs = Math.round(performance.now() - started);
  assert.equal(
    result.status,
    0,
    `${phase} failed after ${elapsedMs} ms (timeout ${timeout} ms)\n` +
      `${result.error?.message ?? ""}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`
  );
  return result;
}

test("relocated production release runs the real HTTP AI journey without source metadata", { ...windowsOnly, timeout: 540_000 }, () => {
  const directory = mkdtempSync(join(tmpdir(), "StepMark 发布 验收-"));
  const output = join(directory, "安装 副本");
  try {
    run("Windows release assembly", process.execPath, [
      join(repositoryRoot, "deploy/windows/build-release.mjs"), `--output=${output}`
    ], {
      cwd: repositoryRoot, env: process.env
    });
    const manifest = JSON.parse(readFileSync(join(output, "stepmark-runtime.json"), "utf8"));
    assert.equal(manifest.version, 1);
    assert.match(manifest.research.binarySha256, /^[a-f0-9]{64}$/u);
    assert.match(manifest.windowsResourceHost.binarySha256, /^[a-f0-9]{64}$/u);
    for (const absent of [
      ".git", "apps/web/.env.local", "apps/web/test", "packages/core/native-research/target"
    ]) assert.equal(existsSync(join(output, absent)), false, absent);
    const bank = "apps/web/prisma/original-logic-bank-v1.json";
    assert.ok(readFileSync(join(output, bank)).equals(readFileSync(join(repositoryRoot, bank))),
      "the relocated seed must use the frozen published bank");
    const npmCli = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    run("Staged production dependency installation", process.execPath, [
      npmCli, "ci", "--omit=dev", "--offline", "--ignore-scripts"
    ], {
      cwd: output, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" }, timeout: 240_000
    });
    const relocatedEnvironment = { ...process.env, STEPMARK_LOCAL_SITE_ROOT: output };
    const proxyNames = Object.keys(relocatedEnvironment).filter((name) =>
      /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/iu.test(name));
    console.log("STEPMARK_RELEASE_HTTP_PROXY " + JSON.stringify({
      inherited: [...new Set(proxyNames.map((name) => name.toUpperCase()))].sort(),
      nodeOptionsUseProxy: /(?:^|\s)--use-env-proxy(?:\s|$)/u.test(relocatedEnvironment.NODE_OPTIONS ?? "")
    }));
    for (const name of proxyNames) delete relocatedEnvironment[name];
    relocatedEnvironment.NO_PROXY = "127.0.0.1,localhost";
    relocatedEnvironment.NODE_USE_ENV_PROXY = "0";
    for (const name of [
      "NODE_TEST_CONTEXT",
      "RESEARCH_NATIVE_BINARY", "RESEARCH_NATIVE_SHA256", "HABIT_FIT_NATIVE_MANIFEST",
      "STEPMARK_NATIVE_RESOURCE_HOST", "STEPMARK_NATIVE_RESOURCE_HOST_SHA256", "CARGO_TARGET_DIR"
    ]) delete relocatedEnvironment[name];
    const journey = run("Relocated HTTP journey", process.execPath, [
      "--test", "--test-reporter=spec", join(repositoryRoot, "deploy/windows/local-site.test.mjs")
    ], { cwd: directory, env: relocatedEnvironment });
    const markers = [];
    for (const line of `${journey.stdout}\n${journey.stderr}`.split(/\r?\n/u)) {
      const marker = line.indexOf("STEPMARK_LOCAL_");
      if (marker >= 0) markers.push(line.slice(marker));
    }
    for (const expected of [
      "STEPMARK_LOCAL_DESKTOP_WORKSPACE ", "STEPMARK_LOCAL_ASSISTANT ",
      "STEPMARK_LOCAL_RESTART ", "STEPMARK_LOCAL_RESOURCE_SAMPLE ", "STEPMARK_LOCAL_HTTP_READY "
    ]) assert.ok(
      markers.some((line) => line.startsWith(expected)),
      `missing ${expected.trim()}\n${journey.stdout.slice(-6000)}\n${journey.stderr.slice(-6000)}`
    );
    for (const line of markers) console.log(line);
    console.log("STEPMARK_RELEASE_SMOKE " + JSON.stringify({ relocated: true, productionDependencies: true, httpJourney: "PASS", restarted: true }));
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
