import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import * as runtimePaths from "@stepmark/core/node/runtime-paths";
import {
  habitFitBinaryName,
  resolveHabitFitManifest,
  resolveManifestSibling,
  resolveResearchEngine,
  resolveRuntimePaths
} from "@stepmark/core/node/runtime-paths";
import { readHabitFitRuntime } from "../src/server/native/habit-fit-runtime";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";

const sha = "1".repeat(64);
const unavailable = /NATIVE_BINARY_UNAVAILABLE/u;
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

test("source layout uses workspace markers and root-relative overrides without Git or cwd", () => {
  const root = mkdtempSync(join(tmpdir(), "StepMark 源码 路径-"));
  try {
    for (const name of ["package.json", "apps/web/package.json", "packages/core/package.json"]) {
      writeJson(join(root, name), {});
    }
    const paths = resolveRuntimePaths(pathToFileURL(join(root, "apps/web/scripts/worker.mjs")));
    assert.equal(paths.repositoryRoot, root);
    assert.deepEqual(paths.envFiles, [join(root, "apps/web/.env"), join(root, ".env")]);
    assert.equal(resolveHabitFitManifest(paths, {}), join(root, "packages/core/native/bin", habitFitBinaryName + ".manifest.json"));
    assert.equal(resolveHabitFitManifest(paths, { HABIT_FIT_NATIVE_MANIFEST: "设置/引擎 清单.json" }), join(root, "设置/引擎 清单.json"));
    const external = join(dirname(root), "外部 引擎.exe");
    assert.equal(resolveResearchEngine(paths, { RESEARCH_NATIVE_BINARY: external, RESEARCH_NATIVE_SHA256: sha }).binaryPath, external);
    assert.equal(resolveResearchEngine(paths, {
      RESEARCH_NATIVE_BINARY: "引擎/研究.exe", RESEARCH_NATIVE_SHA256: sha
    }).binaryPath, join(root, "引擎/研究.exe"));
    assert.equal(dirname(dirname(resolveResearchEngine(paths, {
      CARGO_TARGET_DIR: "构建 输出", RESEARCH_NATIVE_SHA256: sha
    }).binaryPath)), join(root, "构建 输出"));
    assert.throws(() => resolveResearchEngine(paths, { RESEARCH_NATIVE_BINARY: external }), unavailable);
    assert.throws(() => resolveResearchEngine(paths, { RESEARCH_NATIVE_SHA256: "bad pin" }), unavailable);
    assert.throws(() => resolveHabitFitManifest(paths, { HABIT_FIT_NATIVE_MANIFEST: "N\0.json" }), unavailable);
    if (process.platform === "win32") {
      for (const path of ["C:relative.exe", "\\relative.exe", "\\\\?\\C:\\native.exe"]) {
        assert.throws(() => resolveResearchEngine(paths, { RESEARCH_NATIVE_BINARY: path, RESEARCH_NATIVE_SHA256: sha }), unavailable);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows resource host uses a root-anchored pinned executable", () => {
  const root = mkdtempSync(join(tmpdir(), "StepMark 资源宿主-"));
  try {
    for (const name of ["package.json", "apps/web/package.json", "packages/core/package.json"]) {
      writeJson(join(root, name), {});
    }
    const paths = resolveRuntimePaths(pathToFileURL(join(root, "apps/web/scripts/worker.mjs")));
    assert.equal(typeof runtimePaths.resolveWindowsResourceHost, "function");
    const binaryPath = join(
      root, "node_modules", ".cache", "stepmark-server-manager", "StepMark-Native-Resource-Host.exe"
    );
    mkdirSync(dirname(binaryPath), { recursive: true });
    writeFileSync(binaryPath, "test host");
    writeFileSync(binaryPath + ".sha256", sha + "\n");
    assert.deepEqual(runtimePaths.resolveWindowsResourceHost(paths, {}), {
      binaryPath, expectedSha256: sha
    });
    assert.throws(() => runtimePaths.resolveWindowsResourceHost(paths, {
      STEPMARK_NATIVE_RESOURCE_HOST: "override.exe"
    }), unavailable);
    assert.equal(runtimePaths.resolveWindowsResourceHost(paths, {
      STEPMARK_NATIVE_RESOURCE_HOST: "override.exe",
      STEPMARK_NATIVE_RESOURCE_HOST_SHA256: sha
    }).binaryPath, join(root, "override.exe"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("released layout overrides source markers and rejects invalid resource paths", () => {
  const root = mkdtempSync(join(tmpdir(), "StepMark 发布 路径-"));
  try {
    const marker = join(root, "stepmark-runtime.json");
    const habitFitManifest = "resources/引擎 清单.json";
    const research = {
      binary: "resources/研究.exe", binarySha256: sha, engineVersion: "0.2.0",
      protocolVersion: 1, schemaVersion: 2
    };
    const windowsResourceHost = { binary: "resources/Windows 宿主.exe", binarySha256: sha };
    for (const name of ["package.json", "apps/web/package.json", "packages/core/package.json"]) {
      writeJson(join(root, name), {});
    }
    writeJson(marker, { version: 1, habitFitManifest, research, windowsResourceHost });
    const anchor = pathToFileURL(join(root, "built/server/worker.mjs"));
    const paths = resolveRuntimePaths(anchor);
    assert.equal(paths.installRoot, root);
    assert.deepEqual(paths.envFiles, [join(root, "config/.env")]);
    assert.equal(resolveHabitFitManifest(paths, {}), join(root, habitFitManifest));
    assert.equal(resolveHabitFitManifest(paths, { HABIT_FIT_NATIVE_MANIFEST: "另选/manifest.json" }), join(root, "另选/manifest.json"));
    assert.deepEqual(resolveResearchEngine(paths, {}), {
      binaryPath: join(root, research.binary), expectedSha256: sha, expectedEngineVersion: "0.2.0"
    });
    writeJson(join(root, "stepmark-setup.json"), { version: 1 });
    const external = {
      HABIT_FIT_NATIVE_MANIFEST: "another.json", RESEARCH_NATIVE_BINARY: "another.exe", RESEARCH_NATIVE_SHA256: "2".repeat(64),
      STEPMARK_NATIVE_RESOURCE_HOST: "another-host.exe", STEPMARK_NATIVE_RESOURCE_HOST_SHA256: "2".repeat(64)
    };
    assert.equal(resolveHabitFitManifest(paths, external), join(root, habitFitManifest));
    assert.deepEqual(resolveResearchEngine(paths, external), resolveResearchEngine(paths, {}));
    assert.deepEqual(runtimePaths.resolveWindowsResourceHost(paths, external), {
      binaryPath: join(root, windowsResourceHost.binary), expectedSha256: sha
    });
    assert.throws(() => resolveManifestSibling(join(root, habitFitManifest), "../different.exe"), unavailable);
    assert.equal(resolveManifestSibling(join(root, habitFitManifest), "F:/old path/previous.exe"), join(root, "resources/previous.exe"));
    writeJson(marker, { version: 1, habitFitManifest: "../manifest.json", research: { ...research, schemaVersion: 3 } });
    const invalid = resolveRuntimePaths(anchor);
    assert.throws(() => resolveHabitFitManifest(invalid, {}), unavailable);
    assert.throws(() => resolveResearchEngine(invalid, {}), unavailable);
    writeJson(marker, { version: 2 });
    assert.throws(() => resolveRuntimePaths(anchor), unavailable);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const c17BuildManifest = process.env.STEPMARK_PHASE3_TEST_C17_MANIFEST;
const rustBuildBinary = process.env.STEPMARK_PHASE3_TEST_RUST_BINARY;
const rustBuildSha = process.env.STEPMARK_PHASE3_TEST_RUST_SHA256;

test("real C17 and Rust resolve and run in one relocated release layout", {
  skip: c17BuildManifest && rustBuildBinary && rustBuildSha
    ? false
    : "Relocation requires the approved C17 manifest, Rust executable and Rust SHA-256.",
  timeout: 30_000
}, async () => {
  assert.ok(c17BuildManifest && rustBuildBinary && rustBuildSha);
  const root = mkdtempSync(join(tmpdir(), "StepMark 合并 路径-"));
  const oldOverride = process.env.HABIT_FIT_NATIVE_MANIFEST;
  delete process.env.HABIT_FIT_NATIVE_MANIFEST;
  const config = { habitEngine: "c17", computeThreads: 1, fitTimeoutMs: 5000, memoryBudgetMb: 128 } as const;
  try {
    const manifest = JSON.parse(readFileSync(c17BuildManifest, "utf8"));
    assert.equal(manifest.binary, basename(manifest.binary));
    assert.equal(manifest.compileArgs.includes("<external-output>"), true);
    const habitFitManifest = "resources/计算引擎 清单.json";
    const rustPath = "resources/" + basename(rustBuildBinary);
    const manifestPath = join(root, habitFitManifest);
    writeJson(manifestPath, manifest);
    copyFileSync(resolveManifestSibling(c17BuildManifest, manifest.binary), resolveManifestSibling(manifestPath, manifest.binary));
    copyFileSync(rustBuildBinary, join(root, rustPath));
    writeJson(join(root, "stepmark-runtime.json"), {
      version: 1,
      habitFitManifest,
      research: { binary: rustPath, binarySha256: rustBuildSha, engineVersion: "0.1.0", protocolVersion: 1, schemaVersion: 2 }
    });
    const paths = resolveRuntimePaths(pathToFileURL(join(root, "runtime/scripts/worker.mjs")));
    assert.equal(paths.repositoryRoot, null);
    assert.notEqual(process.cwd(), root);
    const habit = readHabitFitRuntime(config, paths);
    assert.ok(habit);
    try {
      assert.ok(await habit.native.describe());
    } finally {
      await habit.native.close?.();
    }
    const rust = await new RustResearchAdapter(resolveResearchEngine(paths, {})).describe();
    assert.equal(rust.schemaVersion, 2);
    assert.equal(rust.protocolVersion, 1);
    assert.equal(rust.adoptionAllowed, false);
    assert.ok(rust.models.some((model) => model.modelCode === "habit-hier-map-v1"));
    writeJson(manifestPath, { ...manifest, binarySha256: "0".repeat(64) });
    const bad = readHabitFitRuntime(config, paths);
    assert.ok(bad);
    try {
      await assert.rejects(bad.native.describe(), /NATIVE_BINARY_HASH_MISMATCH/u);
    } finally {
      await bad.native.close?.();
    }
    const missing = new RustResearchAdapter(resolveResearchEngine(paths, {
      RESEARCH_NATIVE_BINARY: "resources/missing.exe"
    }));
    await assert.rejects(missing.describe(), unavailable);
    writeJson(manifestPath, { ...manifest, protocolVersion: 9 });
    assert.throws(() => readHabitFitRuntime(config, paths), unavailable);
    assert.equal(readHabitFitRuntime({ ...config, habitEngine: "ts" }, paths), undefined);
  } finally {
    if (oldOverride === undefined) delete process.env.HABIT_FIT_NATIVE_MANIFEST;
    else process.env.HABIT_FIT_NATIVE_MANIFEST = oldOverride;
    rmSync(root, { recursive: true, force: true });
  }
});
