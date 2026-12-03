import assert from "node:assert/strict";
import {
  habitFitEngineVersion,
  readRuntimeManifest,
  resolveHabitFitManifest,
  resolveManifestSibling,
  resolveResearchEngine,
  resolveRuntimePaths
} from "@stepmark/core/node/runtime-paths";

export function rustEngineFixture() {
  return resolveResearchEngine(resolveRuntimePaths(import.meta.url));
}

export function habitFitEngineFixture() {
  const manifestPath = resolveHabitFitManifest(resolveRuntimePaths(import.meta.url));
  const manifest = readRuntimeManifest(manifestPath);
  assert.equal(manifest.engineVersion, habitFitEngineVersion);
  assert.equal(manifest.protocolVersion, 1);
  assert.equal(typeof manifest.binary, "string");
  assert.match(manifest.binarySha256, /^[a-f0-9]{64}$/u);
  return { manifestPath, manifest, binaryPath: resolveManifestSibling(manifestPath, manifest.binary) };
}
