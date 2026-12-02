import { stat } from "node:fs/promises";
import type { DescribeResult } from "@stepmark/core/ai-native";
import { resolveResearchEngine, resolveRuntimePaths } from "@stepmark/core/node/runtime-paths";
import { RustResearchAdapter } from "./rust-research-adapter";

export function readPinnedResearchAdapter(paths = resolveRuntimePaths(import.meta.url)) {
  return new RustResearchAdapter(resolveResearchEngine(paths));
}

const SNAPSHOT_MS = 60_000;
let snapshot: { identity: string; expiresAt: number; described: Promise<DescribeResult | null> } | undefined;

/** Cache only validated runtime capability, with no owner data or authorization. */
export async function readTrustedResearchDescribe(): Promise<DescribeResult | null> {
  try {
    const engine = resolveResearchEngine(resolveRuntimePaths(import.meta.url));
    const file = await stat(engine.binaryPath);
    if (!file.isFile()) return null;
    const identity = JSON.stringify([engine, file.dev, file.ino, file.size, file.ctimeMs, file.mtimeMs]);
    if (snapshot?.identity === identity && snapshot.expiresAt > Date.now()) return snapshot.described;
    const described = new RustResearchAdapter(engine).describe().catch(() => null);
    snapshot = { identity, expiresAt: Date.now() + SNAPSHOT_MS, described };
    return described;
  } catch {
    return null;
  }
}
