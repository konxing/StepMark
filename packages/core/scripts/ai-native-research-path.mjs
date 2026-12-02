#!/usr/bin/env node
/**
 * Thin, cwd-independent path helper for the research scripts.
 * Only STEPMARK_RESEARCH_ENGINE may override the engine location.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const repoRoot = resolve(here, "..", "..", "..");
export const fixturesDir = join(repoRoot, "packages", "core", "src", "ai-native-research", "fixtures");
export const expectedDir = join(fixturesDir, "expected");
export const validationDir = join(repoRoot, "docs", "validation", "ai-native-v3");

export function enginePath() {
  const override = process.env.STEPMARK_RESEARCH_ENGINE;
  if (override) return resolve(isAbsolute(override) ? override : join(repoRoot, override));
  const suffix = process.platform === "win32" ? ".exe" : "";
  return join(
    repoRoot,
    "packages",
    "core",
    "native-research",
    "target",
    "release",
    `stepmark-research-engine${suffix}`
  );
}

export function engineIdentity() {
  const engine = enginePath();
  if (engine === repoRoot || engine.startsWith(`${repoRoot}${sep}`)) {
    return relative(repoRoot, engine).split(sep).join("/");
  }
  if (!existsSync(engine)) return "external:missing";
  return `external:sha256:${createHash("sha256").update(readFileSync(engine)).digest("hex")}`;
}

export function describePaths({ requireEngine = false } = {}) {
  const engine = enginePath();
  return {
    repoRoot,
    fixturesDir,
    expectedDir,
    engineIdentity: engineIdentity(),
    engineOverridden: Boolean(process.env.STEPMARK_RESEARCH_ENGINE),
    fixturesExist: existsSync(fixturesDir),
    expectedExist: existsSync(expectedDir),
    engineExists: existsSync(engine),
    ok: existsSync(fixturesDir) && existsSync(expectedDir) && (existsSync(engine) || !requireEngine)
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = describePaths({ requireEngine: process.argv.includes("--require-engine") });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}